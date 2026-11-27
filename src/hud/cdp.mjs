// CDP 注入器：通过 Chromium 调试协议将 HUD 齿轮挂载到聊天页，不修改前端静态资源
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from '../config.mjs'

const arg = (k, d = null) => {
  const hit = process.argv.find((a) => a === `--${k}` || a.startsWith(`--${k}=`))
  if (!hit) return d
  const i = hit.indexOf('=')
  return i < 0 ? true : hit.slice(i + 1)
}

export async function listTargets(port = 9222) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`)
  if (!res.ok) throw new Error('CDP /json/list ' + res.status + '（应用是否带 --remote-debugging-port 启动？）')
  const arr = await res.json()
  return arr.filter((t) => t.type === 'page' && /^https?:/i.test(t.url || ''))
}

export function evaluate(wsUrl, expression, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let id = 1
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => { try { ws.close() } catch { /* 忽略 */ } reject(new Error('CDP evaluate 超时')) }, timeoutMs)
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
    })
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(String(ev.data)) } catch { return }
      if (msg.id !== id) return
      clearTimeout(timer)
      try { ws.close() } catch { /* 忽略 */ }
      if (msg.error) return reject(new Error('CDP error: ' + JSON.stringify(msg.error)))
      const r = msg.result && msg.result.result
      if (msg.result && msg.result.exceptionDetails) return reject(new Error('页面异常: ' + (msg.result.exceptionDetails.text || 'unknown')))
      resolve(r ? r.value : undefined)
    })
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('CDP 连接失败: ' + (e && e.message ? e.message : 'ws error'))) })
  })
}

export function buildInjectExpression(cfg, token) {
  const src = readFileSync(join(cfg.projectRoot, 'assets', 'purge-hud-inject.js'), 'utf8')
  const s = src.indexOf('const CSS = `')
  const e = src.indexOf('\n`', s)
  const css = src.slice(s + 'const CSS = `'.length, e)
  const fnStart = src.indexOf('function pageMain(')
  let i = src.indexOf('{', fnStart)
  let depth = 0
  let fnEnd = -1
  for (let j = i; j < src.length; j++) {
    const c = src[j]
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) { fnEnd = j + 1; break } }
  }
  const pageMain = src.slice(fnStart, fnEnd)
  return `(() => {
    const CSS = ${JSON.stringify(css)};
    if (document.getElementById('purge-gear-host') && typeof window.__purgeGearSync === 'function') {
      window.__purgeGearSync();
      return 'reuse:' + location.href;
    }
    document.querySelectorAll('#purge-gear-host, #purge-panel, #purge-gear-label').forEach((n) => n.remove());
    if (!document.getElementById('purge-gear-css')) {
      const st = document.createElement('style'); st.id = 'purge-gear-css'; st.textContent = CSS;
      (document.head || document.documentElement).appendChild(st);
    }
    window.__purgeGearInstalled = false;
    ${pageMain}
    pageMain({ base: ${JSON.stringify('http://127.0.0.1:' + (cfg.hud.port || 50101))}, token: ${JSON.stringify(token)} });
    const g = document.getElementById('purge-gear-host');
    return 'ok:' + location.href + ' gear=' + !!g;
  })()`
}

export async function attachAll(cfg, token, { port = 9222 } = {}) {
  const targets = await listTargets(port)
  const out = []
  for (const t of targets) {
    try {
      const v = await evaluate(t.webSocketDebuggerUrl, buildInjectExpression(cfg, token))
      out.push({ url: t.url, ok: true, value: v })
    } catch (e) {
      out.push({ url: t.url, ok: false, error: e.message })
    }
  }
  return out
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('src/hud/cdp.mjs')
if (invoked) {
  const cfg = loadConfig()
  const port = Number(arg('port') || 9222)
  const token = readFileSync(join(cfg.hudDir, 'token.txt'), 'utf8').trim()
  const rows = await attachAll(cfg, token, { port })
  for (const r of rows) console.log((r.ok ? 'ok   ' : 'fail ') + r.url + (r.ok ? '  -> ' + r.value : '  ' + r.error))
  if (!rows.length) console.log('没有可注入的 http(s) 页面 target')
}
