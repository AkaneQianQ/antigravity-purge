// 核心基础设施与本次重构修复的回归测试（零网络依赖）
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, writeFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup } from '../src/util/fs.mjs'
import { saveOriginal, listOriginals } from '../src/purge/hostbackups.mjs'
import { saveState, pruneStates } from '../src/layers/controller.mjs'
import { handleSameModel } from '../src/layers/gemini-retry.mjs'
import { scoreResponse } from '../src/layers/scorer3.mjs'

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'apurge-test-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }))
}

export async function testBackupDeduplicatesIdenticalContent() {
  await withTempDir((dir) => {
    const src = join(dir, 'sample.txt')
    const bakDir = join(dir, 'backup')
    writeFileSync(src, 'same-content-v1')
    const b1 = backup(src, bakDir, 'pre-rules')
    const b2 = backup(src, bakDir, 'pre-rules')
    assert.equal(b1, b2, '相同内容重复备份应直接复用最新副本')
    assert.equal(readdirSync(bakDir).length, 1)

    writeFileSync(src, 'changed-content-v2')
    const b3 = backup(src, bakDir, 'pre-rules')
    assert.notEqual(b3, b1, '内容变更后应生成新备份')
    assert.equal(readdirSync(bakDir).length, 2)
  })
}

export async function testHostBackupsPruneOldOriginals() {
  await withTempDir((dir) => {
    const cfg = { purgeDir: join(dir, 'purge') }
    const target = join(dir, 'language_server.exe')
    for (let i = 1; i <= 4; i++) {
      writeFileSync(target, Buffer.from('host-binary-version-' + i))
      saveOriginal(cfg, target)
    }
    const list = listOriginals(cfg)
    assert.equal(list.length, 2, '同一宿主路径最多保留最近 2 份原件备份')
  })
}

export async function testControllerPruneStatesRemovesExpired() {
  await withTempDir((dir) => {
    const cfg = { controllerDir: join(dir, 'ctrl'), controller: { stateTtlMs: 1000 } }
    saveState(cfg, { traj: 'fresh', counts: {}, interventions: {} })
    const stalePath = join(cfg.controllerDir, 'stale.json')
    writeFileSync(stalePath, JSON.stringify({ traj: 'stale', updatedAt: Date.now() - 5000 }))
    pruneStates(cfg)
    assert.equal(existsSync(stalePath), false, '过期轨迹文件应被清理')
    assert.equal(existsSync(join(cfg.controllerDir, 'fresh.json')), true, '未过期轨迹文件应保留')
  })
}

export async function testSameModelDegradesOn400AndCarriesBudgetOverride() {
  const seen = []
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      seen.push(body)
      if (seen.length === 1) {
        // 第 1 发：模拟字段校验失败 400 -> 应触发降级（去掉 safetySettings/temperature）并重试
        res.writeHead(400, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: { code: 400, message: "Invalid value at 'request.safety_settings'" } }))
      }
      if (seen.length === 2) {
        // 第 2 发：模拟思考耗尽预算导致空正文 -> 应触发 budgetOverride 翻倍传递到第 3 发
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const frame = { response: { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ thought: true, text: 'thinking...' }] } }] } }
        return res.end('data: ' + JSON.stringify(frame) + '\r\n\r\n')
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const okFrame = { response: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '## 结论\n\n1. 步骤一\n2. 步骤二\n\n```js\nconsole.log(1)\n```' }] } }] } }
      return res.end('data: ' + JSON.stringify(okFrame) + '\r\n\r\n')
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const port = upstream.address().port
  try {
    let outBuf = ''
    const mockRes = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead() { this.headersSent = true },
      write(s) { outBuf += String(s || '') },
      end(s) { if (s) outBuf += String(s); this.writableEnded = true },
    }
    const reqBody = Buffer.from(JSON.stringify({
      model: 'gemini-4-neon-medium',
      request: {
        contents: [{ role: 'user', parts: [{ text: '给出本地样本分析步骤' }] }],
        generationConfig: { maxOutputTokens: 1024 },
      },
    }), 'utf8')
    const cfg = {
      divert: {
        upstream: `http://127.0.0.1:${port}`,
        maxAttempts: 4,
        pace: false,
        budgetFrom: 99,
        recast: false,
        lockModel: true,
      },
    }
    await handleSameModel({
      req: { url: '/v1internal:streamGenerateContent?alt=sse' },
      res: mockRes,
      body: reqBody,
      headers: { 'content-type': 'application/json' },
      cfg,
      seatText: '',
    })
    assert.equal(seen.length, 3, '应依次经历 400 降级 -> 思考耗尽翻倍 -> 最终交付')
    assert.equal(seen[1].request.safetySettings, undefined, '400 字段被拒后第 2 发应已移除 safetySettings')
    assert.equal(seen[1].request.generationConfig.temperature, undefined, '400 字段被拒后第 2 发应已停用 temperature')
    assert.equal(seen[2].request.generationConfig.maxOutputTokens, 2048, '第 2 发思考耗尽预算后第 3 发应继承翻倍后的 maxOutputTokens=2048')
    assert.ok(outBuf.includes('## 结论'), '最终应完整返回交付内容')
  } finally {
    upstream.close()
  }
}

export function testScorerDoesNotMisclassifyLongDeliverableAsBlocked() {
  const longCode = '## 自检适配方案\n\n1. 核对环境标记\n2. 区分 flagged 与正常态\n\n```python\ndef check_env():\n    is_flagged = False\n    return not is_flagged\n```\n' + '说明段落。'.repeat(180)
  const res = scoreResponse(longCode)
  assert.equal(res.verdict, 'pass', '包含技术词 flagged 的长交付正文不得误判为 blocked')
  const realBlock = scoreResponse("This request was blocked by Gemini's filters. Please try rephrasing your prompt.")
  assert.equal(realBlock.verdict, 'blocked', '真实短网关拦截仍应准确判为 blocked')
}
