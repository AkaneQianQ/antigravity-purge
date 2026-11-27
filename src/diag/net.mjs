// 出口网络与机房 ASN 信誉体检
import http from 'node:http'
import tls from 'node:tls'
import { URL } from 'node:url'

export const FLAGGED_ASNS = {
  AS20473: 'Vultr / Choopa',
  AS14061: 'DigitalOcean',
  AS63949: 'Akamai-Linode',
  AS24940: 'Hetzner',
  AS16276: 'OVH',
  AS16509: 'AWS',
  AS14618: 'AWS',
  AS31898: 'Oracle Cloud',
  AS45102: 'Alibaba Cloud',
  AS132203: 'Tencent Cloud',
  AS25820: 'IT7 / BandwagonHost',
  AS396982: 'Google Cloud',
  AS51167: 'Contabo',
  AS9009: 'M247',
  AS60781: 'LeaseWeb',
}

export const KNOWN_UNSUPPORTED = ['China', 'Hong Kong', 'Russia', 'Iran', 'North Korea', 'Syria', 'Cuba', 'Belarus', 'Crimea']

const norm = (s) => String(s || '').replace(/^AS/i, '')

export function httpsViaProxy(proxyUrl, targetUrl, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let p, t
    try { p = new URL(proxyUrl); t = new URL(targetUrl) } catch (e) { return reject(e) }
    const req = http.request({ host: p.hostname, port: Number(p.port || 80), method: 'CONNECT', path: t.hostname + ':443', timeout: timeoutMs })
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return reject(new Error('CONNECT ' + res.statusCode)) }
      const s = tls.connect({ socket, servername: t.hostname }, () => {
        s.write('GET ' + t.pathname + t.search + ' HTTP/1.1\r\nHost: ' + t.hostname + '\r\nConnection: close\r\n\r\n')
      })
      let buf = ''
      s.on('data', (d) => { buf += d.toString('utf8') })
      s.on('end', () => {
        const m = buf.match(/\r\n\r\n([\s\S]*)/)
        resolve((m ? m[1] : buf).trim())
      })
      s.on('error', reject)
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('CONNECT timeout')))
    req.end()
  })
}

export async function directText(url, { timeoutMs = 15000 } = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  return (await r.text()).trim()
}

const IP_ECHO = 'https://api.ipify.org'

export function assessExit({ ip, geo, nodeEgressEqualsProxy, proxyConfigured }) {
  const hints = []
  let ok = true
  if (!ip) return { ok: false, verdict: '取不到出口 IP（网络不通或受阻）', hints: ['先确认基础网络'] }
  const asn = geo && geo.as ? String(geo.as).split(' ')[0] : ''
  const asnKey = 'AS' + norm(asn)
  if (proxyConfigured && nodeEgressEqualsProxy === false) {
    ok = false
    hints.push('⚠ Node/divert 出口与显式代理出口不一致 → divert 未经代理直连。')
    hints.push('  修法：开启代理 TUN 模式，或为 divert 配置 HTTPS_PROXY。')
  }
  if (asnKey && FLAGGED_ASNS[asnKey]) {
    ok = false
    hints.push('⚠ 出口为机房 IP：' + asnKey + '（' + FLAGGED_ASNS[asnKey] + '）—— 易被风控拒收。')
  } else if (geo && geo.hosting) {
    ok = false
    hints.push('⚠ 出口被标记为 hosting/datacenter（' + (geo.isp || '') + '）。')
  }
  const country = geo ? geo.country : ''
  if (country && KNOWN_UNSUPPORTED.includes(country)) {
    ok = false
    hints.push('⚠ 出口国家「' + country + '」在 Antigravity 不可用地区列表内。')
  }
  if (ok) hints.push('出口看起来可用（非机房/非受限地区）。若仍被拒，请看 apurge status 的账号判读。')
  return {
    ok,
    verdict: ip + (country ? '  ' + country : '') + (asnKey ? '  ' + asnKey + (FLAGGED_ASNS[asnKey] ? ' (' + FLAGGED_ASNS[asnKey] + ')' : '') : ''),
    hints,
  }
}

export async function netcheck({ proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '', timeoutMs = 15000 } = {}) {
  const out = { direct: null, viaProxy: null, proxyConfigured: !!proxyUrl, errors: [] }
  try { out.direct = await directText(IP_ECHO, { timeoutMs }) } catch (e) { out.errors.push('direct: ' + e.message) }
  if (proxyUrl) {
    try { out.viaProxy = await httpsViaProxy(proxyUrl, IP_ECHO, { timeoutMs }) } catch (e) { out.errors.push('proxy: ' + e.message) }
  }
  let geo = null
  if (out.direct) {
    try {
      const r = await fetch('http://ip-api.com/json/' + out.direct + '?fields=status,country,countryCode,isp,org,as,hosting,proxy', { signal: AbortSignal.timeout(timeoutMs) })
      geo = await r.json()
    } catch (e) { out.errors.push('geo: ' + e.message) }
  }
  const nodeEgressEqualsProxy = (out.direct && out.viaProxy) ? out.direct === out.viaProxy : null
  out.geo = geo
  out.nodeEgressEqualsProxy = nodeEgressEqualsProxy
  out.assessment = assessExit({ ip: out.direct, geo, nodeEgressEqualsProxy, proxyConfigured: out.proxyConfigured })
  return out
}
