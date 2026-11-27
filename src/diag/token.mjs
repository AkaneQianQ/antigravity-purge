// Authorization 形态与 JWT 有效期摘要（永不输出令牌原文）
export function describeToken(header, nowSec = Math.floor(Date.now() / 1000)) {
  const raw = String(header || '').trim()
  if (!raw) return { present: false, scheme: null, len: 0, head: '', fmt: 'none', exp: null, iat: null, expired: null, expInSec: null }
  const m = raw.match(/^(\S+)\s+(.+)$/)
  const scheme = m ? m[1] : '(raw)'
  const val = (m ? m[2] : raw).trim()
  const out = {
    present: true, scheme, len: val.length, head: val.slice(0, 5),
    fmt: 'opaque', exp: null, iat: null, expired: null, expInSec: null,
  }
  const parts = val.split('.')
  if (parts.length === 3) {
    out.fmt = 'jwt'
    try {
      const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
      if (typeof p.exp === 'number') {
        out.exp = p.exp
        out.expInSec = p.exp - nowSec
        out.expired = out.expInSec <= 0
      }
      if (typeof p.iat === 'number') out.iat = p.iat
    } catch { out.fmt = 'jwt-unparsable' }
  }
  return out
}

export function tokenLine(t) {
  if (!t || !t.present) return 'AUTH-INFO 无 Authorization 头 —— 客户端未携带令牌'
  const shape = t.scheme + ' len=' + t.len + ' ' + (t.fmt === 'jwt' ? 'jwt' : t.fmt === 'opaque' ? 'opaque(' + t.head + '…)' : t.fmt)
  if (t.fmt === 'jwt' && t.expInSec !== null) {
    const mins = Math.round(Math.abs(t.expInSec) / 60)
    return 'AUTH-INFO ' + shape + (t.expired
      ? ' 【令牌已过期 ' + mins + ' 分钟 —— 请在 IDE 重新登录】'
      : ' 【令牌有效，剩余 ' + mins + ' 分钟】')
  }
  return 'AUTH-INFO ' + shape + '（opaque 令牌，无法本地判定有效期）'
}
