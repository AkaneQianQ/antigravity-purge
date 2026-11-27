// 语言服务器直连出站体检（Go 二进制仅读取用户级 HTTPS_PROXY/NO_PROXY 环境变量，不读 Windows 系统代理）
import net from 'node:net'
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readText } from '../util/fs.mjs'

export const LS_DIRECT_HOSTS = [
  { host: 'oauth2.googleapis.com', port: 443, what: 'OAuth 换令牌' },
  { host: 'www.googleapis.com', port: 443, what: '用户信息 oauth2/v2/userinfo' },
  { host: 'play.googleapis.com', port: 443, what: '遥测上报' },
]

// 优先级顺序不可调换：proxyconnect 同含 127.0.0.1 与 connectex，须优先于 divert-down 匹配
export const LS_OUTAGE_PATTERNS = [
  { re: /proxyconnect|Proxy Authentication Required|HTTP 407/i, kind: 'proxy', why: 'HTTPS_PROXY 指向的代理无法连接或拒绝访问' },
  { re: /dial tcp 127\.0\.0\.1:\d+: connectex: No connection could be made/i, kind: 'divert-down', why: 'LS 连接本地 divert 失败' },
  { re: /Failed to get OAuth token/i, kind: 'oauth', why: '获取 OAuth 令牌失败' },
  { re: /connectex|i\/o timeout|TLS handshake timeout/i, kind: 'direct-dial', why: '直连超时（LS 缺乏可用出站路由）' },
]

export function parseLsStamp(line, now = Date.now()) {
  const m = String(line).match(/[IEWF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?/)
  if (!m) return null
  const base = new Date(now)
  // glog 小数位为微秒（6 位），截断为 3 位毫秒以免 Date 溢出偏移分钟数
  const ms = Number(String(m[6] || '0').padEnd(3, '0').slice(0, 3))
  const d = new Date(base.getFullYear(), Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), ms)
  if (d.getTime() - now > 24 * 3600 * 1000) d.setFullYear(d.getFullYear() - 1)
  return d
}

export function scanLsOutage(logText, { now = Date.now(), freshMin = 20, tailLines = 400 } = {}) {
  const lines = String(logText || '').split('\n')
  const scope = lines.slice(-tailLines)
  const hits = []
  for (const line of scope) {
    for (const p of LS_OUTAGE_PATTERNS) {
      if (!p.re.test(line)) continue
      hits.push({ kind: p.kind, why: p.why, at: parseLsStamp(line, now), line: line.trim().slice(0, 400) })
      break
    }
  }
  if (!hits.length) return { active: false, kind: null, count: 0, last: null, ageMs: null, hits: [], verdict: '日志尾部没有出站故障记录' }

  const last = hits[hits.length - 1]
  const ageMs = last.at ? Math.max(0, now - last.at.getTime()) : null
  const active = ageMs == null ? true : ageMs <= freshMin * 60 * 1000
  const kinds = new Set(hits.map((h) => h.kind))
  const kind = kinds.has('divert-down') ? 'divert-down' : kinds.has('oauth') ? 'oauth' : kinds.has('proxy') ? 'proxy' : 'direct-dial'
  const mint = (ms) => (ms == null ? '时间未知' : ms < 90_000 ? Math.round(ms / 1000) + ' 秒前' : Math.round(ms / 60000) + ' 分钟前')
  return {
    active, kind, count: hits.length, last, ageMs, kinds: [...kinds], hits: hits.slice(-4),
    verdict: '语言服务器出站故障 ×' + hits.length + '（最后一次 ' + mint(ageMs) + '，类型 ' + kind + '）',
  }
}

export function assessLsRoute({ directOk, viaProxyOk = null, envProxy = null } = {}) {
  const hasEnv = !!(envProxy && (envProxy.https || envProxy.http))
  const hints = []
  const blocked = directOk === false

  if (blocked && !hasEnv) {
    hints.push('⚠ 直连 Google 不通，且 LS 不读取 Windows 注册表系统代理（仅读取环境变量）')
    hints.push('  方案① 开启代理 TUN 模式（内核透明接管，无需重启 Antigravity）')
    hints.push('  方案② 配置用户级环境变量 HTTPS_PROXY=http://127.0.0.1:' + (envProxy && envProxy.port ? envProxy.port : 7897) + ' 与 NO_PROXY=localhost,127.0.0.1 后重启 Antigravity')
    return { ok: false, verdict: '语言服务器无出站路径（直连不通 + 无环境变量代理）', hints, blocked, hasEnv }
  }
  if (blocked && hasEnv) {
    hints.push('直连不通，LS 通过环境变量代理（HTTPS_PROXY=' + (envProxy && envProxy.https) + '）出站。')
    if (viaProxyOk === false) hints.push('⚠ 显式代理同样不通，请检查本地代理服务。')
    return { ok: viaProxyOk !== false, verdict: '直连受阻，靠环境变量代理兜底', hints, blocked, hasEnv }
  }
  if (!blocked && !hasEnv) {
    hints.push('直连可达。')
    return { ok: true, verdict: '直连可达（LS 无需代理）', hints, blocked, hasEnv }
  }
  hints.push('直连可达且已配环境变量代理。')
  return { ok: true, verdict: '直连可达 + 环境变量代理已配', hints, blocked, hasEnv }
}

export function tcpProbe(host, port, { timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const s = net.connect({ host, port })
    const done = (ok) => { try { s.destroy() } catch {} ; resolve({ ok, ms: Date.now() - t0 }) }
    s.setTimeout(timeoutMs, () => done(false))
    s.on('connect', () => done(true))
    s.on('error', () => done(false))
  })
}

export async function probeLsDirect({ timeoutMs = 4000, hosts = LS_DIRECT_HOSTS } = {}) {
  const rows = await Promise.all(hosts.map(async (h) => ({ ...h, ...(await tcpProbe(h.host, h.port, { timeoutMs })) })))
  return { ok: rows.every((r) => r.ok), rows }
}

export function userEnvProxy() {
  let https = null; let http = null; let no = null
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Environment'], { encoding: 'utf8', timeout: 8000 })
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s*(HTTPS_PROXY|HTTP_PROXY|NO_PROXY|ALL_PROXY)\s+REG_\w+\s+(.*)$/i)
      if (!m) continue
      const k = m[1].toUpperCase(); const v = m[2].trim()
      if (k === 'HTTPS_PROXY') https = v
      else if (k === 'HTTP_PROXY') http = v
      else if (k === 'NO_PROXY') no = v
      else if (!http) http = v
    }
  } catch {}
  const port = Number((String(https || http || '').match(/:(\d+)/) || [])[1]) || null
  return { https, http, no, port, present: !!(https || http) }
}

export function lsLogCandidates(cfg) {
  const out = []
  const appdata = process.env.APPDATA
  if (appdata) {
    out.push(join(appdata, 'Antigravity', 'logs', 'language_server.log'))
    const base = join(appdata, 'Antigravity IDE', 'logs')
    try {
      const dirs = readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort().reverse()
      for (const d of dirs.slice(0, 3)) out.push(join(base, d, 'ls-main.log'))
    } catch {}
  }
  if (cfg && cfg.logDir) out.push(join(cfg.logDir, 'language_server.log'))
  return out
}

export function newestLsLog(cfg, { candidates = null } = {}) {
  let best = null
  for (const p of candidates || lsLogCandidates(cfg)) {
    try {
      const st = statSync(p)
      if (!st.size) continue
      if (!best || st.mtimeMs > best.mtimeMs) best = { path: p, mtimeMs: st.mtimeMs, size: st.size }
    } catch {}
  }
  return best
}

export function scanLsOutageFromDisk(cfg, opts = {}) {
  const f = newestLsLog(cfg)
  if (!f) return { active: false, kind: null, count: 0, path: null, verdict: '找不到 LS 日志', hits: [] }
  let text = ''
  try {
    text = readText(f.path)
    if (text.length > 512 * 1024) text = text.slice(-512 * 1024)
  } catch (e) {
    return { active: false, kind: null, count: 0, path: f.path, verdict: '读不到 LS 日志: ' + e.message, hits: [], error: String(e.message) }
  }
  return { ...scanLsOutage(text, opts), path: f.path, mtimeMs: f.mtimeMs }
}

export async function lsNetcheck(cfg, { timeoutMs = 4000, now = Date.now(), freshMin = 20 } = {}) {
  const direct = await probeLsDirect({ timeoutMs })
  const envProxy = userEnvProxy()
  const outage = scanLsOutageFromDisk(cfg, { now, freshMin })
  const assessment = assessLsRoute({ directOk: direct.ok, envProxy, outage })
  return { direct, envProxy, outage, assessment }
}
