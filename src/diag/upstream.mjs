// 上游健康判读：按最后一次 200 之后的失败事件区分账号鉴权(401/403)、配额(429)与容量(503)
export function parseResponses(logText) {
  const out = []
  for (const line of String(logText || '').split('\n')) {
    const t = (line.match(/^\s*(\d\d:\d\d:\d\d)/) || [])[1]
    if (!t) continue
    const a = (line.match(/RELAY h2 -> (\d{3})/) || [])[1]
    const b = (line.match(/PASS-RELAY (\d{3})/) || [])[1]
    const c = a || b
    if (c) out.push({ at: t, code: Number(c), lane: a ? 'model' : 'account' })
  }
  return out
}

const HINTS = {
  auth: '账号登录态失效（令牌被上游拒）—— 在 Antigravity 里重新登录即可，代理链路本身正常。',
  quota: '账号额度用尽（429）—— 账号侧配额问题；等待配额恢复或切换模型。',
  capacity: '上游该模型暂无容量（503）—— 切换模型后重试。',
  error: '上游返回了非预期状态码 —— 请查看 divert 日志中的 PASS-UPSTREAM 原文。',
}

export function scanUpstream(logText) {
  const events = parseResponses(logText)
  const counts = {}
  for (const e of events) counts[e.code] = (counts[e.code] || 0) + 1
  if (!events.length) return { verdict: 'no-data', hint: '日志里还没有上游响应记录。', counts, last: null, last200At: null, tail: [] }

  let idx200 = -1
  for (let i = events.length - 1; i >= 0; i--) if (events[i].code === 200) { idx200 = i; break }
  const tail = events.slice(idx200 + 1)
  const last200At = idx200 >= 0 ? events[idx200].at : null
  if (!tail.length) return { verdict: 'ok', hint: '', counts, last: events[events.length - 1], last200At, tail }

  const code = tail[tail.length - 1].code
  const verdict = code === 401 || code === 403 ? 'auth'
    : code === 429 ? 'quota'
      : code === 503 ? 'capacity' : 'error'
  return { verdict, hint: HINTS[verdict], counts, last: tail[tail.length - 1], last200At, tail }
}

export function upstreamWarning(logText) {
  const r = scanUpstream(logText)
  if (r.verdict === 'ok' || r.verdict === 'no-data') return null
  const fails = r.tail.filter((e) => e.code !== 200)
  const codes = [...new Set(fails.map((e) => e.code))].join('/')
  const acct = fails.filter((e) => e.lane === 'account').length
  return {
    verdict: r.verdict,
    codes,
    line: '上游最近 ' + fails.length + ' 次请求失败（' + codes + '，最后一次 ' + r.last.at + '）'
      + (acct ? '，其中 ' + acct + ' 次是账号接口' : '')
      + (r.last200At ? '，在此之前 ' + r.last200At + ' 仍为 200' : ''),
    hint: r.hint,
  }
}
