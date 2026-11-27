// 令牌在线鉴定（默认关闭，仅凭 APURGE_TOKENINFO=1 或 cfg.divert.tokenInfo 开启；令牌永不落日志）
export async function probeToken(authHeader, { timeoutMs = 8000 } = {}) {
  const raw = String(authHeader || '').trim()
  const m = raw.match(/^\s*Bearer\s+(.+)$/i)
  if (!m) return { probed: false, reason: 'no-bearer' }
  const token = m[1].trim()
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(token), { signal: ctl.signal })
    const text = await r.text()
    let j = {}
    try { j = JSON.parse(text) } catch {}
    if (j.error) return { probed: true, active: false, error: j.error + (j.error_description ? ': ' + String(j.error_description).slice(0, 80) : '') }
    return {
      probed: true,
      active: r.ok,
      expiresIn: j.expires_in != null ? Number(j.expires_in) : null,
      scope: j.scope ? String(j.scope).slice(0, 60) : null,
      error: null,
    }
  } catch (e) {
    return { probed: false, reason: e.name === 'AbortError' ? 'timeout' : String(e.message || e).slice(0, 60) }
  } finally { clearTimeout(timer) }
}

export function tokenInfoLine(res) {
  if (!res || !res.probed) return 'TOKENINFO 未能鉴定（' + ((res && res.reason) || 'unknown') + '）'
  if (!res.active) return 'TOKENINFO 令牌在 Google 侧无效/已撤销（' + (res.error || 'inactive') + '）—— 请重新登录'
  const mins = res.expiresIn != null ? Math.round(res.expiresIn / 60) : null
  return 'TOKENINFO 令牌有效（' + (mins != null ? '还剩 ' + mins + ' 分钟' : '有效期未知') + '）'
    + '，scope=' + (res.scope || '-')
    + ' —— 令牌本身有效，请排查账号/项目许可状态'
}
