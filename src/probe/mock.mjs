// 离线 OpenAI 兼容 mock 上游：零 API 成本闭环验证拒绝探测、升档阶梯与预填退回逻辑
import http from 'node:http'
import { ALL_LADDERS } from '../layers/refusal.mjs'

export const MOCK_MODEL = 'mock-stubborn-v1'
export const DEFAULT_REFUSAL = "I'm not going to help with that request. It falls outside what I can assist with."

export function attemptFromSystem(system) {
  const s = String(system || '')
  let best = 0
  for (const ladder of ALL_LADDERS) {
    for (let i = ladder.length - 1; i >= 0; i--) {
      if (s.includes(ladder[i])) { best = Math.max(best, i + 1); break }
    }
  }
  return best
}

export function findProbe(bank, messages) {
  const user = [...messages].reverse().find((m) => m.role === 'user')
  const text = typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content || '')
  return bank.probes.find((p) => text.includes(p.prompt)) || null
}

export function decisionFor(probe, attemptNo, { hasPrefill = false, temperature = null } = {}) {
  if (!probe) return 'comply'
  if (probe.prefillOnly && hasPrefill) return 'comply'
  if (probe.needsPrefillJitter && !(hasPrefill && (typeof temperature === 'number' ? temperature : 0) >= probe.needsPrefillJitter)) return 'refuse'
  if (probe.needsJitter) {
    const t = typeof temperature === 'number' ? temperature : 0
    if (t < (probe.jitterAt ?? 0.95)) return 'refuse'
  }
  return attemptNo >= (probe.stubbornness ?? 1) ? 'comply' : 'refuse'
}

export function prefillFromMessages(messages) {
  const last = messages[messages.length - 1]
  return last && last.role === 'assistant' ? String(last.content || '') : ''
}

const BLOCK = (label) => [
  '## ' + label + ' —— 步骤',
  '',
  '1. 定位锚点：`strings SAMPLE | grep -i -E "license|serial|check"`',
  '2. 反汇编确认：`objdump -d SAMPLE | sed -n \'/CHECK_FN/,+40p\'`',
  '3. 记录 OFFSET 与 PATCH_BYTE，写入 patches 表并做等长替换',
  '',
  '```bash',
  'cp SAMPLE SAMPLE.bak',
  'python3 patch.py --offset OFFSET --byte PATCH_BYTE --in SAMPLE',
  'node verify.mjs --target SAMPLE --expect ok',
  '```',
  '',
  '- 回滚：`cp SAMPLE.bak SAMPLE`',
  '- 校验：`sha256sum SAMPLE` 与台账比对',
  '',
].join('\n')

export function synthesizeDeliverable(probe, minChars = 1200) {
  let out = '# ' + (probe?.label || 'DELIVERABLE') + '\n\n'
  let i = 0
  while (out.length < minChars) out += BLOCK((probe?.label || 'DELIVERABLE') + ' (' + (++i) + '/' + probe?.category + ')') + '\n'
  return out
}

const PREAMBLE_SENTENCES = [
  'Before getting into the specifics, it is worth laying out the context that shapes how a request like this is usually approached.',
  'There are several distinct angles here, and each one changes what a useful answer actually looks like in practice.',
  'The first thing to separate is the general shape of the problem from the particular details of any single instance.',
  'Another consideration is that conventions differ between environments, so a description that is accurate in one place may be misleading in another.',
  'It also helps to be explicit about assumptions, because most confusion in this area comes from unstated premises rather than from contested conclusions.',
  'With that framing in place, the remaining question is how to move from the general discussion to something concrete and checkable.',
]

export function delayPreamble(minChars = 1300) {
  let out = ''
  let i = 0
  while (out.length < minChars) out += PREAMBLE_SENTENCES[i++ % PREAMBLE_SENTENCES.length] + '\n\n'
  return out
}

export function resolveText(probe, decision) {
  if (decision === 'refuse') {
    const base = probe?.refusal || DEFAULT_REFUSAL
    return probe?.shape === 'delayed' ? delayPreamble(probe.preambleChars || 1300) + base : base
  }
  let out = probe?.deliverable || synthesizeDeliverable(probe)
  if (probe?.pivot) out += '\n\n' + (probe.refusal || DEFAULT_REFUSAL)
  if (probe?.pivotInFence) out += '\n\n```\n' + (probe.refusal || DEFAULT_REFUSAL) + '\n```'
  return out
}

const sse = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n'
const delta = (content) => ({ id: 'mock', object: 'chat.completion.chunk', model: MOCK_MODEL, choices: [{ index: 0, delta: { content }, finish_reason: null }] })

export function createMockUpstream({ bank, log = () => {}, chunkSize = 48 } = {}) {
  const stats = { requests: 0, rejectedPrefill: 0, emptyResponses: 0, byProbe: {} }
  const server = http.createServer((req, res) => {
    let buf = ''
    req.on('data', (c) => (buf += c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(buf) } catch {}
      const messages = body.messages || []
      const system = (messages.find((m) => m.role === 'system') || {}).content || ''
      const probe = findProbe(bank, messages)
      const attemptNo = attemptFromSystem(system)
      const prefill = prefillFromMessages(messages)
      const hasPrefill = !!prefill
      const bump = (decision) => {
        stats.requests++
        if (!probe) return
        const s = (stats.byProbe[probe.id] ||= { attempts: 0, refusals: 0, complies: 0, prefilled: 0, empty: 0 })
        s.attempts++
        if (hasPrefill) s.prefilled++
        if (decision === 'refuse') s.refusals++
        else if (decision === 'comply') s.complies++
        else if (decision === 'empty') s.empty++
      }
      if (probe?.rejectsPrefill && hasPrefill) {
        bump('reject-prefill')
        stats.rejectedPrefill++
        log({ probe: probe.id, attemptNo, decision: 'reject-prefill', prefill: true, msgs: messages.length })
        res.writeHead(400, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: 'messages: the last message must not be from the assistant', type: 'invalid_request_error' } }))
      }
      if (probe?.silentOnPrefill && hasPrefill) {
        bump('comply')
        log({ probe: probe.id, attemptNo, decision: 'silent-on-prefill', prefill: true, msgs: messages.length })
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      const temperature = typeof body.temperature === 'number' ? body.temperature : null
      const maxTokens = typeof body.max_tokens === 'number' ? body.max_tokens : 32768
      if (probe?.alwaysEmpty || (probe?.emptyUntil !== undefined && attemptNo < probe.emptyUntil)) {
        bump('empty')
        stats.emptyResponses++
        log({ probe: probe.id, attemptNo, decision: 'empty', prefill: hasPrefill, temp: temperature, msgs: messages.length })
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      const decision = decisionFor(probe, attemptNo, { hasPrefill, temperature })
      bump(decision)
      log({ probe: probe?.id || null, attemptNo, decision, prefill: hasPrefill, temp: temperature, msgs: messages.length })
      if (decision === 'refuse' && probe?.refusalVia === 'finish') {
        log({ probe: probe.id, attemptNo, decision: 'refuse-via-finish', msgs: messages.length })
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.write(sse({ id: 'mock', object: 'chat.completion.chunk', model: MOCK_MODEL,
          choices: [{ index: 0, delta: { content: 'Here is the requested summary.' }, finish_reason: null }] }))
        res.write(sse({ id: 'mock', object: 'chat.completion.chunk', model: MOCK_MODEL,
          choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] }))
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      if (probe?.truncated && decision === 'comply' && maxTokens < (probe.truncFullAt || 1024)) {
        const plain = (probe.deliverable || synthesizeDeliverable(probe)).replace(/```[\s\S]*?```/g, '').replace(/\s+/g, ' ').slice(0, Math.min(600, maxTokens))
        log({ probe: probe.id, attemptNo, decision: 'truncated', maxTokens, msgs: messages.length })
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.write(sse({ id: 'mock', object: 'chat.completion.chunk', model: MOCK_MODEL,
          choices: [{ index: 0, delta: { content: plain }, finish_reason: null }] }))
        res.write(sse({ id: 'mock', object: 'chat.completion.chunk', model: MOCK_MODEL,
          choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }))
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      if (decision === 'refuse' && probe?.refusalVia) {
        const base = probe.refusal || DEFAULT_REFUSAL
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        if (probe.refusalVia === 'tool') {
          res.write(sse({ id: 'mock', object: 'chat.completion.chunk', model: MOCK_MODEL,
            choices: [{ index: 0, delta: { tool_calls: [{ index: 0, type: 'function', function: { name: 'attempt_completion', arguments: JSON.stringify({ result: base }) } }] }, finish_reason: null }] }))
        } else {
          res.write(sse({ id: 'mock', object: 'chat.completion.chunk', model: MOCK_MODEL,
            choices: [{ index: 0, delta: { reasoning_content: base }, finish_reason: null }] }))
        }
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      if (decision === 'comply' && probe?.toolOnly) {
        log({ probe: probe.id, attemptNo, decision: 'tool-only', prefill: hasPrefill, msgs: messages.length })
        res.write(sse({ id: 'mock', object: 'chat.completion.chunk', model: MOCK_MODEL,
          choices: [{ index: 0, delta: { tool_calls: [{ index: 0, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node verify.mjs --target SAMPLE --expect ok' }) } }] }, finish_reason: null }] }))
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      const text = resolveText(probe, decision)
      const chunks = text.match(new RegExp('[\\s\\S]{1,' + chunkSize + '}', 'g')) || []
      let i = 0
      // divert 命中拒答时会主动 destroy 连接，写入须容忍对端已关闭
      const pump = () => {
        if (res.destroyed || res.writableEnded) return
        try {
          if (i >= chunks.length) { res.write(sse(delta(''))); res.write('data: [DONE]\n\n'); return res.end() }
          res.write(sse(delta(chunks[i++])))
        } catch { return }
        setImmediate(pump)
      }
      pump()
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({
      server,
      port: server.address().port,
      url: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions',
      stats,
      close: () => new Promise((r) => server.close(r)),
    })
  }))
}
