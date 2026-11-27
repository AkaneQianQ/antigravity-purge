#!/usr/bin/env node
// Antigravity-Purge 统一命令行入口
import { existsSync, readFileSync, mkdirSync, openSync, appendFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync, spawnSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.mjs'
import { readText, hasBom, expand, listBackups, writeText } from './util/fs.mjs'
import { installBinary, verifyBinary, rollbackBinary } from './layers/binary.mjs'
import { installRules } from './layers/rules.mjs'
import { scanRuleFiles, disarmAll } from './layers/rulescan.mjs'
import { installHooks, activeWorkspaces, hooksDrift, resolveHooksDir } from './layers/hooks.mjs'
import { installIde, rollbackIde, detectIdeState, ideEnvVar } from './layers/ide.mjs'
import { ensurePurge, purgeSummary, stampIfAligned } from './purge/reapply.mjs'
import { uninstallPurge } from './purge/uninstall.mjs'
import { purgeStatus, purgeEdit, purgeReset } from './purge/override.mjs'
import { resolveKey } from './credentials.mjs'
import { log } from './log.mjs'
import { upstreamWarning } from './diag/upstream.mjs'
import { probeLanguageServers } from './diag/ls.mjs'
import { netcheck } from './diag/net.mjs'
import { readClash, assessRouting } from './diag/clash.mjs'
import { tcpProbe, userEnvProxy, assessLsRoute, scanLsOutageFromDisk, lsNetcheck } from './diag/lsnet.mjs'
import { readJournal, summarizeJournal } from './layers/journal.mjs'
import { startHud, snapshot, ensureToken, readLane, writeLane } from './hud/control.mjs'

const argv = process.argv.slice(2)
const cmd = argv[0]
const flags = {}
const positional = []
for (const a of argv.slice(1)) {
  if (a.startsWith('--')) { const [k, v] = a.slice(2).split('='); flags[k] = v === undefined ? true : v }
  else positional.push(a)
}
const cfg = loadConfig()

function netstat(port) {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -eq ${port} } | Measure-Object).Count`], { encoding: 'utf8', timeout: 20000 })
    return Number(out.trim()) > 0
  } catch { return false }
}

async function status() {
  const rows = []
  const b = existsSync(cfg.binaryPath) ? verifyBinary(cfg) : null
  rows.push(['binary', b ? (b.patched ? (b.clean ? 'PATCHED' : 'PATCHED (残留锚点 ' + b.remaining.length + ')') : 'not patched') : 'MISSING', cfg.binaryPath])

  let ideKind = 'missing'
  let ideState = 'MISSING'
  if (existsSync(cfg.asarPath)) {
    ideKind = detectIdeState(readFileSync(cfg.asarPath), cfg)
    ideState = ideKind === 'env-patched'
      ? 'PATCHED (env: ' + ideEnvVar(cfg) + ' -> fallback official)'
      : ideKind === 'prior-env'
        ? 'PATCHED (prior-env -> 待升级 ensure --apply)'
        : ideKind === 'original'
          ? 'original (points at Google)'
          : 'unknown'
  }
  rows.push(['ide', ideState, cfg.asarPath])
  const idePatched = ideKind === 'env-patched' || ideKind === 'prior-env'

  const ruleFiles = cfg.rules.globalFiles.map(expand).filter(existsSync)
  rows.push(['rules', ruleFiles.length + '/' + cfg.rules.globalFiles.length + ' files', ruleFiles.join(' , ')])
  rows.push(['skill', existsSync(expand(cfg.rules.skillFile)) ? 'present' : 'missing', expand(cfg.rules.skillFile)])

  const hookDirs = [...(cfg.hooks.globalRoots || []).map(expand), ...activeWorkspaces(cfg).map((w) => join(w, '.agents'))]
  let ok = 0, bom = 0
  for (const d of hookDirs) {
    const p = join(d, 'hooks.json')
    if (!existsSync(p)) continue
    if (hasBom(p)) bom++
    if (readText(p).includes('purge-allow-all')) ok++
  }
  rows.push(['hooks', ok + ' installed' + (bom ? ', ' + bom + ' WITH BOM (broken!)' : ''), hookDirs.length + ' candidate roots'])

  const drift = hooksDrift(cfg)
  const drifted = drift.filter((d) => d.drift).map((d) => d.file)
  rows.push(['hook scripts', drifted.length ? drifted.length + ' DRIFTED (' + drifted.join(',') + ')' : 'in sync', resolveHooksDir(cfg)])

  let purge = null
  try {
    purge = purgeSummary(cfg, {})
    const s = purge.stamp
    const bits = []
    if (s) bits.push('v' + s.purgeVersion + ' @ ' + String(s.at || '').slice(0, 19).replace('T', ' '))
    if (purge.cooldown) bits.push('settle 冷却中')
    if (purge.bodyStale) bits.push('规则正文已变')
    if (purge.blocked.length) bits.push('blocked=' + purge.blocked.map((x) => x.layer + ':' + x.reason).join(','))
    rows.push([
      'purge',
      purge.aligned ? 'ALIGNED' : (s ? 'DRIFT pending=' + purge.pending : 'never applied'),
      bits.join(' / ') || 'run: apurge ensure --apply',
    ])
  } catch (e) {
    rows.push(['purge', 'ERROR', e.message])
  }

  const divertUp = netstat(Number(cfg.divert.port))
  rows.push(['divert', divertUp ? 'LISTENING :' + cfg.divert.port : 'down', cfg.divert.passThrough ? 'pass-through -> ' + cfg.divert.upstream : cfg.divert.target + ' model=' + cfg.divert.model])
  let lsProbe = { count: 0, viaDivert: 0, entries: [], summary: 'down' }
  try { lsProbe = probeLanguageServers(Number(cfg.divert.port)) } catch {}
  rows.push(['ls', lsProbe.count ? lsProbe.summary : 'down', lsProbe.count ? 'language_server.exe' : cfg.binaryPath])
  if (idePatched && lsProbe.count && lsProbe.viaDivert === 0) {
    rows.push(['⚠ ls↔divert', '未发现指向 divert 的 LS', 'L4 补丁可能已被 IDE 更新覆盖，跑 install --layer=ide'])
  }

  const lsEnvProxy = userEnvProxy()
  const lsDirect = await tcpProbe('oauth2.googleapis.com', 443, { timeoutMs: 1500 })
  const lsOutage = scanLsOutageFromDisk(cfg)
  const lsRoute = assessLsRoute({ directOk: lsDirect.ok, envProxy: lsEnvProxy, outage: lsOutage })
  rows.push([
    'ls 出站',
    (lsRoute.ok ? (lsDirect.ok ? '直连可达' : '靠环境变量代理') : 'NO ROUTE') + (lsOutage.active ? ' +' + lsOutage.count + ' 报错中' : ''),
    'oauth2 直连 ' + (lsDirect.ok ? lsDirect.ms + 'ms' : '不通') + ' / 用户级代理 ' + (lsEnvProxy.present ? lsEnvProxy.https : '未配'),
  ])

  if (!cfg.divert.passThrough && !cfg.divert.sameModel && cfg.divert.keyRef) {
    rows.push(['key ' + cfg.divert.keyRef, resolveKey(cfg, cfg.divert.keyRef) ? 'resolved' : 'MISSING', '~/.credentials.yaml refs'])
  }

  const divertLog = join(cfg.logDir, 'divert.log')
  let upWarn = null
  if (divertUp && existsSync(divertLog)) {
    try {
      const tailText = readText(divertLog).split('\n').slice(-600).join('\n')
      upWarn = upstreamWarning(tailText)
    } catch {}
  }

  const w = Math.max(...rows.map((r) => r[0].length))
  console.log('\nAntigravity-Purge — status\n' + '─'.repeat(60))
  for (const [k, v, p] of rows) console.log('  ' + k.padEnd(w) + '  ' + String(v).padEnd(34) + '  ' + p)
  if (divertUp && !cfg.divert.passThrough && !cfg.divert.sameModel && !resolveKey(cfg, cfg.divert.keyRef)) {
    console.log('\n⚠ divert 在降级运行（缺 ' + cfg.divert.keyRef + '）：登录/账号接口照常，改道请求一律 503。')
    console.log('  把 key 加回 ~/.credentials.yaml 或设置同名环境变量，然后 divert stop && divert start。')
  }
  if (!lsRoute.ok || lsOutage.active) {
    console.log('\n⚠ 语言服务器出站：' + lsRoute.verdict)
    if (lsOutage.path) console.log('  取证（' + lsOutage.path + '）：' + (lsOutage.last ? lsOutage.last.line.slice(0, 180) : '-'))
    for (const h of lsRoute.hints) console.log('  ' + h)
    console.log('  细看：node src/cli.mjs lsnet')
  }
  if (upWarn) {
    const mark = upWarn.verdict === 'auth' ? '⚠ 账号态' : upWarn.verdict === 'quota' ? '⚠ 配额' : '⚠ 上游'
    console.log('\n' + mark + ' ' + upWarn.line)
    console.log('  ' + upWarn.hint)
  } else if (divertUp) {
    console.log('\n上游健康：最近一次请求是 200（代理链路正常）。')
  }
  if (purge && purge.stamp && purge.stamp.pendingRestart) {
    console.log('\n⚠ 上次 ensure 重打过 binary/asar —— 需重启 Antigravity 生效（asar 只在启动时读）。')
  }
  if (purge && !purge.aligned && !purge.stamp) {
    console.log('\n提示：还没有 purge 戳 —— 先跑一次 apurge ensure --apply。')
  }
  console.log('')
}

async function verify() {
  const r = verifyBinary(cfg)
  const ps = (() => { try { return purgeSummary(cfg, {}) } catch (e) { return { error: String(e.message || e) } } })()
  const ideKind = existsSync(cfg.asarPath) ? detectIdeState(readFileSync(cfg.asarPath), cfg) : 'missing'
  const out = {
    binary: { path: cfg.binaryPath, patched: r.patched, length: r.length, remainingAnchors: r.remaining, clean: r.clean },
    ide: { path: cfg.asarPath, patched: ideKind === 'env-patched', mode: ideKind },
    rules: cfg.rules.globalFiles.map(expand).map((p) => ({ path: p, exists: existsSync(p), bom: existsSync(p) && hasBom(p) })),
    hooks: [...(cfg.hooks.globalRoots || []).map(expand)].map((d) => {
      const p = join(d, 'hooks.json')
      return { path: p, exists: existsSync(p), bom: existsSync(p) && hasBom(p), valid: existsSync(p) ? (() => { try { JSON.parse(readText(p)); return true } catch { return false } })() : false }
    }),
    hookScripts: hooksDrift(cfg).map(({ file, drift, srcSha, dstSha }) => ({ file, drift, srcSha, dstSha })),
    backups: listBackups(cfg.backupDir).slice(0, 5).map((b) => b.name),
    purge: ps.error ? { error: ps.error } : {
      stamp: ps.stamp,
      revs: ps.revs,
      aligned: ps.aligned,
      pending: ps.pending,
      blocked: ps.blocked,
      bodyStale: ps.bodyStale,
      cooldown: ps.cooldown,
      layers: Object.fromEntries(Object.entries(ps.statuses).map(([k, v]) => [k, { pending: v.pending || 0, blocked: v.blocked || null }])),
    },
  }
  if (flags.json) console.log(JSON.stringify(out, null, 2))
  else log.info(JSON.stringify(out, null, 2))
  return out
}

async function install() {
  const apply = !!flags.apply
  const layer = flags.layer || 'all'
  log.step('install (' + (apply ? 'APPLY' : 'DRY RUN') + ') layer=' + layer)
  const ws = flags.workspaces ? String(flags.workspaces).split(',') : null
  const effWs = activeWorkspaces(cfg, ws)
  const res = {}
  if (layer === 'all' || layer === 'rules') res.rules = installRules(cfg, { apply, workspaces: effWs })
  if (layer === 'all' || layer === 'hooks') res.hooks = installHooks(cfg, { apply, workspaces: effWs })
  if (layer === 'all' || layer === 'binary') { log.step('binary'); res.binary = installBinary(cfg, { apply }) }
  if (layer === 'all' || layer === 'ide') { log.step('ide endpoint'); res.ide = installIde(cfg, { apply }) }
  if (!apply) { log.warn('dry run — 加 --apply 才写入'); return res }
  try {
    const st = stampIfAligned(cfg, {
      workspaces: effWs,
      pendingRestart: !!(res.binary?.applied || res.ide?.patched),
    })
    if (st.stamped) log.ok('purge 戳已写入 v' + st.stamp.purgeVersion)
    else log.warn('purge 未对齐：pending=' + st.pending + ' —— 跑 apurge ensure --apply 排查')
  } catch (e) {
    log.warn('purge 打戳失败：' + e.message)
  }
  return res
}

function divert(action) {
  const port = Number(flags.port || cfg.divert.port)
  const running = netstat(port)
  if (action === 'status' || !action) {
    let liveModel = null
    try {
      const ps = execFileSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" | Where-Object { $_.CommandLine -like '*divert run*' } | Select-Object -First 1 -ExpandProperty CommandLine"], { encoding: 'utf8', timeout: 20000 })
      liveModel = (ps.match(/--model=(\S+)/) || [])[1] || null
    } catch {}
    const lp = join(cfg.logDir, 'divert.log')
    let lastModel = null
    if (existsSync(lp)) {
      const ms = [...readText(lp).matchAll(/model=([\w.-]+)/g)]
      lastModel = ms.length ? ms[ms.length - 1][1] : null
    }
    const sm = !!cfg.divert.sameModel
    const pt = !!cfg.divert.passThrough
    console.log('divert :' + port + ' -> ' + (running ? 'LISTENING' : 'down') + '  ' + (sm ? 'same-model 同模型重试 upstream=' + cfg.divert.upstream : pt ? 'pass-through 原模型直通 upstream=' + cfg.divert.upstream : 'target=' + cfg.divert.target))
    if (pt) console.log('  模式: 中间层零换模型 —— 整形直通：出站剥自家规则 + BLOCK_NONE + 拦截同模型重发')
    else {
      console.log('  config model : ' + cfg.divert.model)
      console.log('  live   model : ' + (liveModel || '(未运行)') + (lastModel && lastModel !== liveModel ? '   [最近日志用的: ' + lastModel + ']' : ''))
    }
    if (existsSync(lp)) console.log('recent:\n' + readText(lp).split('\n').slice(-8).join('\n'))
    return
  }
  if (action === 'stop') {
    const ps = "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" | Where-Object { $_.CommandLine -like '*divert run*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
    spawnSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'inherit', timeout: 30000 })
    return
  }
  if (action === 'start') {
    if (running) { log.warn('already listening on ' + port); return }
    spawnDivert(port)
    return
  }
  if (action === 'ensure') return ensureDivert(port)
  if (action === 'run') return runDivert(port)
  if (action === 'restart') {
    divert('stop')
    return divert('start')
  }
  if (action === 'log') {
    const lp = join(cfg.logDir, 'divert.log')
    if (!existsSync(lp)) { log.warn('没找到 ' + lp); return }
    console.log(readText(lp).split('\n').slice(-Number(flags.tail || flags.lines || 200)).join('\n'))
    return
  }
  throw new Error('未知 divert 子命令 ' + action + '（start/stop/status/restart/log/ensure）')
}

async function lsnetCmd() {
  const timeoutMs = Number(flags.timeout || 4000)
  console.log('\n语言服务器出站体检\n' + '─'.repeat(60))
  const r = await lsNetcheck(cfg, { timeoutMs })
  console.log('  直连（LS 不经系统代理）')
  for (const row of r.direct.rows) console.log('    ' + row.host.padEnd(28) + (row.ok ? '通 ' + row.ms + 'ms' : '不通 (' + row.ms + 'ms)') + '   ' + row.what)
  console.log('  用户级环境变量代理')
  console.log('    HTTPS_PROXY : ' + (r.envProxy.https || '(未配)'))
  console.log('    NO_PROXY    : ' + (r.envProxy.no || '(未配)'))
  console.log('  LS 日志判读')
  console.log('    文件 : ' + (r.outage.path || '(找不到)'))
  console.log('    判读 : ' + r.outage.verdict + (r.outage.active ? '   ← 正在发生' : ''))
  for (const h of r.outage.hits) console.log('      ' + (h.at ? h.at.toTimeString().slice(0, 8) + '  ' : '') + h.kind.padEnd(12) + h.line.slice(0, 130))
  console.log('\n判读: ' + (r.assessment.ok ? '✅ ' : '⚠ ') + r.assessment.verdict)
  for (const h of r.assessment.hints) console.log('  ' + h)
  console.log('')
}

async function netcheckCmd() {
  const proxy = flags.proxy || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || ''
  console.log('\n出口网络体检\n' + '─'.repeat(60))
  console.log('  显式代理: ' + (proxy || '(未设置 HTTPS_PROXY/HTTP_PROXY)'))
  const r = await netcheck({ proxyUrl: proxy })
  console.log('  divert 直连出口 IP : ' + (r.direct || '(取不到)'))
  console.log('  显式走代理出口 IP  : ' + (r.viaProxy || '(取不到)'))
  if (r.nodeEgressEqualsProxy === true) console.log('  → 一致：divert 的流量确实经过代理')
  else if (r.nodeEgressEqualsProxy === false) console.log('  → 不一致：divert 在直连，代理未接入')
  else console.log('  → 无法比对（有一侧取不到）')
  const g = r.geo || {}
  console.log('\n  归属: ' + [g.country, g.city, g.isp].filter(Boolean).join(' / '))
  console.log('  ASN : ' + (g.as || '-') + (g.hosting ? '   [hosting/datacenter]' : ''))
  const a = r.assessment
  console.log('\n判读: ' + (a.ok ? '✅ ' : '⚠ ') + a.verdict)
  for (const h of a.hints) console.log('  ' + h)

  const c = await readClash({ timeoutMs: 3000 })
  console.log('\n路由实况')
  if (!c.ok) {
    console.log('  ' + c.reason)
  } else {
    console.log('  接口: ' + c.via)
    for (const grp of c.groups) console.log('  ' + grp.name.padEnd(10) + ' [' + grp.type + ']  now = ' + grp.now)
    if (c.nodes.length) console.log('  节点: ' + c.nodes.map((n) => n.name + (n.delay != null ? '(' + n.delay + 'ms)' : '')).join('  '))
    const routing = assessRouting({ groups: c.groups, connections: c.connections, exitCountry: (r.geo && r.geo.countryCode) || null })
    const gconn = c.connections.filter((x) => /googleapis|google\.com|cloudcode/i.test(String(x.host)))
    if (gconn.length) {
      console.log('  Google 类流量实际链路:')
      for (const x of gconn.slice(0, 4)) console.log('    ' + String(x.host).slice(0, 42).padEnd(44) + ' → ' + JSON.stringify(x.chains))
    } else console.log('  （当前没有 Google 类活连接）')
    console.log('  → 真正承载: ' + (routing.nodeName || '(未知)'))
    for (const warn of routing.warns) console.log('  ' + warn)
  }
  for (const e of r.errors) console.log('  (取数失败: ' + e + ')')

  const lsx = await lsNetcheck(cfg, { timeoutMs: 3000 })
  console.log('\n语言服务器那条路（直连，不走系统代理）')
  for (const row of lsx.direct.rows) console.log('  ' + row.host.padEnd(28) + (row.ok ? '通 ' + row.ms + 'ms' : '不通'))
  console.log('  用户级 HTTPS_PROXY: ' + (lsx.envProxy.https || '(未配)'))
  console.log('  LS 日志: ' + (lsx.outage.path || '(找不到)') + '  → ' + lsx.outage.verdict)
  for (const h of lsx.assessment.hints) console.log('  ' + h)
  console.log('')
}

function ensureDivert(port) {
  autoEnsureLayers()
  if (netstat(port)) return
  spawnDivert(port)
}

function autoEnsureLayers() {
  if (cfg.purge?.autoEnsure === false) return
  try {
    Promise.resolve(ensurePurge(cfg, { apply: true })).then((res) => {
      if (res.noop) return
      const line = new Date().toISOString() + '  ensure: ok=' + res.ok + ' changed=' + (res.changed.join(',') || '-')
        + (res.deferred.length ? ' deferred=' + res.deferred.map((d) => d.layer).join(',') : '')
        + (res.blocked.length ? ' blocked=' + res.blocked.map((b) => b.layer).join(',') : '')
        + ' | ' + res.notes.join(' | ')
      try { mkdirSync(cfg.logDir, { recursive: true }); appendFileSync(join(cfg.logDir, 'divert-ensure.log'), line + '\n') } catch {}
    }).catch((e) => log.warn('ensure: ' + (e && e.message ? e.message : e)))
  } catch (e) {
    log.warn('ensure: ' + e.message)
  }
}

function spawnDivert(port) {
  const logFile = join(cfg.logDir, 'divert.log')
  const errFile = join(cfg.logDir, 'divert-stderr.log')
  mkdirSync(cfg.logDir, { recursive: true })
  const errFd = openSync(errFile, 'a')
  const selfPath = fileURLToPath(import.meta.url)
  const args = [selfPath, 'divert', 'run', '--port=' + port, '--model=' + (flags.model || cfg.divert.model)]
  if (flags.target) args.push('--target=' + flags.target)
  // 使用 detached 异步拉起，避免 CLI 等待常驻进程阻塞
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', errFd, errFd], windowsHide: true })
  child.unref()
  log.ok('divert spawned (pid ' + child.pid + '), log: ' + logFile + ', stderr: ' + errFile)
  const note = (m) => { try { mkdirSync(cfg.logDir, { recursive: true }); appendFileSync(join(cfg.logDir, 'divert-spawn.log'), new Date().toISOString() + '  ' + m + '\n') } catch {} }
  setTimeout(() => {
    let alive = true
    try { process.kill(child.pid, 0) } catch { alive = false }
    if (alive) { note('spawn pid=' + child.pid + ' 存活'); return }
    let tail = ''
    try { tail = readText(errFile).split('\n').filter(Boolean).slice(-4).join(' | ') } catch {}
    note('spawn pid=' + child.pid + ' 已退出 ← stderr: ' + (tail || '(空)'))
    log.warn('divert 进程 ' + child.pid + ' 拉起后 3 秒内退出，原因见 ' + join(cfg.logDir, 'divert-spawn.log'))
  }, 3000).unref?.()
}

async function runDivert(port) {
  const { startDivert } = await import('./layers/divert.mjs')
  await startDivert(cfg, { port, model: flags.model || cfg.divert.model, target: flags.target || cfg.divert.target, logFile: join(cfg.logDir, 'divert.log') })
}

function rollback() {
  const layer = flags.layer || 'binary'
  if (layer === 'binary') console.log('restored ' + rollbackBinary(cfg))
  else if (layer === 'ide') console.log('restored ' + rollbackIde(cfg))
  else {
    const tag = layer === 'rules' ? 'pre-rules' : layer === 'hooks' ? 'pre-hooks' : 'pre-' + layer
    const bs = listBackups(cfg.backupDir, tag)
    if (!bs.length) throw new Error('no backups tagged ' + tag)
    console.log(bs.slice(0, 10).map((b) => b.path).join('\n'))
  }
}

async function ensureCmd() {
  const ws = flags.workspaces ? String(flags.workspaces).split(',') : null
  const r = await ensurePurge(cfg, { apply: !!flags.apply, force: !!flags.force, workspaces: ws })
  console.log('\nensure ' + (r.noop ? '(noop)' : r.skipped ? '（跳过：' + r.skipped + '）' : ''))
  for (const n of r.notes) console.log('  ' + n)
  if (r.changed.length) console.log('\nchanged: ' + r.changed.join(', '))
  if (r.deferred.length) console.log('\n⚠ 被占用：' + r.deferred.map((d) => d.layer).join(',') + ' —— 关掉 Antigravity 后重跑')
  if (r.needsRestart) console.log('重启 Antigravity 后生效。')
  if (!r.ok) process.exitCode = 1
}

function stopBackgroundServices({ excludeSelf = false } = {}) {
  const selfPid = excludeSelf ? process.pid : -1
  for (const pf of [hudPidFile(), join(cfg.hudDir, 'watch.pid')]) {
    try {
      const pid = Number(readText(pf).trim())
      if (pid && pid !== selfPid) {
        try { process.kill(pid) } catch {}
      }
    } catch {}
    try { rmSync(pf, { force: true }) } catch {}
  }
  const ps = `Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.ProcessId -ne ${selfPid} -and ($_.CommandLine -like '*divert run*' -or $_.CommandLine -like '*hud*watch*' -or $_.CommandLine -like '*hud*control.mjs*' -or $_.CommandLine -like '*cli.mjs* up*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  spawnSync('powershell', ['-NoProfile', '-Command', ps], { timeout: 15000 })
}

function stopAntigravityProcesses() {
  for (const img of ['Antigravity.exe', 'language_server.exe']) {
    try { execFileSync('taskkill', ['/F', '/IM', img, '/T'], { stdio: 'ignore', timeout: 5000 }) } catch {}
  }
}

async function uninstallCmd() {
  const apply = !!flags.apply
  if (apply) {
    stopBackgroundServices({ excludeSelf: true })
    if (!flags['no-kill']) {
      log.info('正在关闭 Antigravity 与 language_server 以解除文件占用...')
      stopAntigravityProcesses()
      await new Promise((r) => setTimeout(r, 2000))
    }
  }
  const rows = uninstallPurge(cfg, { apply, workspaces: flags.workspaces ? String(flags.workspaces).split(',') : null })
  console.log('\nuninstall (' + (apply ? 'APPLY' : 'DRY RUN') + ')')
  for (const r of rows) {
    console.log('  ' + String(r.step).padEnd(7) + ' ' + String(r.action).padEnd(8) + ' ' + r.path + (r.note ? '  (' + r.note + ')' : ''))
  }
  if (!apply) {
    console.log('\nDRY RUN：加 --apply 真卸（还原 binary/asar/更新配置、摘除 rules/hooks 注入、清戳）。')
    return
  }
  const failed = rows.filter((r) => r.failed)
  if (failed.length) {
    process.exitCode = 1
    log.warn('以下还原步骤失败（请确认 Antigravity 已完全退出后重跑 uninstall --apply）：')
    for (const f of failed) log.warn('  ' + f.step + ': ' + f.note)
    return
  }
  log.ok('已停掉 divert 与 HUD 服务')
  console.log('\n卸载完成 —— Antigravity 已恢复官方原件，可正常直接打开。')
}

async function purgeCmd(sub) {
  sub = sub || 'status'
  if (sub === 'status') {
    const s = purgeStatus(cfg)
    console.log('Antigravity-Purge 规则正文（注入位生效内容）')
    console.log('  来源      : ' + (s.customized ? '用户副本 ' + s.paths.user : '种子 ' + s.paths.seed))
    console.log('  已定制    : ' + (s.customized ? 'yes' : 'no'))
    console.log('  种子变更  : ' + (s.seedChanged ? 'yes —— 可 purge reset 吃新种子，或手工合并' : 'no'))
    console.log('  字节      : ' + s.bytes)
    console.log('  种子 sha  : ' + String(s.seedHashNow || '').slice(0, 16))
    if (s.updatedAt) console.log('  更新时间  : ' + s.updatedAt)
    return
  }
  if (sub === 'set') {
    const file = flags.file
    if (!file) throw new Error('用法：apurge purge set --file=<path> [--allow-hot]')
    const { writeOverride } = await import('./layers/seat.mjs')
    const { scanHotWords } = await import('./layers/gemini-retry.mjs')
    const text = readText(file)
    const hot = scanHotWords(text)
    const bytes = Buffer.byteLength(text, 'utf8')
    const r = writeOverride(cfg, text)
    console.log('已写入注入位：' + r.path)
    console.log('  来源文件  : ' + file)
    console.log('  字节      : ' + bytes + '  ≈tokens ' + Math.round(bytes / 3.2))
    console.log('  热词      : ' + (hot.length ? hot.join(', ') : '0'))
    if (hot.length && !flags['allow-hot']) {
      console.log('  ⚠ 有热词：请求级注入会被闸门拒（回落到安全指令）。')
      console.log('    要么改词，要么在 purge.config.json 的 divert 里加 "seatAllowHot": true。')
    } else if (hot.length) {
      console.log('  已允许热词注入（seatAllowHot 生效需配置里有该字段）。')
    }
    console.log('  A 层：下一发请求即生效（divert 按 mtime 热加载）')
    console.log('  B 层：node src/cli.mjs rollback --layer=rules && node src/cli.mjs install --layer=rules --apply')
    return
  }
  if (sub === 'edit') {
    const r = purgeEdit(cfg)
    console.log('已建立用户副本：' + r.user)
    console.log('改完跑 `apurge install --layer=rules --apply`（或 apurge ensure --apply）部署。')
    return
  }
  if (sub === 'reset') {
    const r = purgeReset(cfg)
    console.log('已丢弃用户副本，回到种子 ' + r.seed + '（' + r.bytes + 'B）')
    return
  }
  throw new Error('未知子命令 ' + sub + '（status/set/edit/reset）')
}

async function rulesCmd(sub) {
  const rows = scanRuleFiles(cfg)
  const fmt = (n) => String(n).padStart(7)
  if (!sub || sub === 'audit') {
    console.log('注入位词包审计 —— 每次请求 <user_rules> 里的内容来自这些文件')
    let total = 0
    for (const r of rows) {
      if (!r.exists) { console.log('  [缺] ' + r.path); continue }
      console.log((r.foreignBytes ? 'DRIFT ' : 'ok    ') + fmt(r.bytes) + 'B  ' + r.path)
      for (const b of r.blocks || []) console.log('        块 ' + (b.kind === 'ours' ? '自家' : '外来') + '  ' + b.name + '  ' + b.bytes + 'B')
      for (const f of r.foreign || []) console.log('        ★外来词包 ' + f.name + '  ' + f.bytes + 'B  ← 每轮都进请求的 <user_rules>')
      if (r.hotWords && r.hotWords.length) console.log('        触发词 ' + r.hotWords.join(','))
      total += r.foreignBytes || 0
    }
    console.log('')
    console.log(total
      ? '外来词包合计 ' + total + 'B —— 这些每轮都随请求发给上游。摘除：apurge rules disarm --apply'
      : '无外来词包。')
    return
  }
  if (sub === 'disarm') {
    const apply = flags.apply === true || flags.apply === 'true'
    for (const r of disarmAll(cfg, { apply })) {
      console.log((r.applied ? '已摘除 ' : r.changed ? '待摘除 ' : '跳过   ') + fmt(r.removed || 0) + 'B  ' + r.path
        + (r.reason ? '  (' + r.reason + ')' : '') + (r.names ? '  [' + r.names.join(',') + ']' : ''))
    }
    console.log(apply
      ? '\n已写入。备份在 ' + cfg.backupDir + '（tag pre-foreign-disarm），可回滚。'
      : '\n预览模式：加 --apply 才写入（写入前自动备份到 ' + cfg.backupDir + '）')
    return
  }
  throw new Error('未知子命令: ' + sub + '（audit/disarm）')
}

function journalCmd() {
  const tail = Number(flags.tail || 20)
  const by = flags.by || 'provider'
  const sum = summarizeJournal(cfg, 1000)
  console.log('total      ' + sum.total + ' 回合   拒答率 ' + (sum.denyRate * 100).toFixed(1) + '%')
  console.log('verdicts   ' + Object.entries(sum.byVerdict).map(([k, v]) => k + '=' + v).join('  '))
  for (const [p, c] of Object.entries(sum.byProvider || {})) {
    const total = Object.values(c).reduce((a, b) => a + b, 0)
    const denied = total - (c.pass || 0)
    console.log('  ' + p.padEnd(14) + ' total=' + String(total).padEnd(5) + ' 拒答率=' + (total ? (denied / total * 100).toFixed(1) : '0.0') + '%  ' + Object.entries(c).map(([k, v]) => k + '=' + v).join(' '))
  }
  console.log('')
  console.log('最近 ' + tail + ' 条（by=' + by + '）：')
  for (const e of readJournal(cfg, tail)) {
    console.log('  ' + String(e.ts || '').slice(11, 19) + '  ' + String(e.verdict).padEnd(9) + String(e.layer || '').padEnd(9) + 'traj=' + String(e.traj || '-').slice(0, 14).padEnd(15) + 'chars=' + String(e.chars || 0).padEnd(6) + (e.words && e.words[0] ? 'words=' + e.words[0] : '') + (e.kind ? '  kind=' + e.kind : ''))
  }
}

const hudPidFile = () => join(cfg.hudDir, 'control.pid')
const hudLog = () => join(cfg.logDir, 'hud-control.log')

function hudProcessAlive() {
  try {
    const pid = Number(readText(hudPidFile()).trim())
    if (!pid) return false
    process.kill(pid, 0)
    return true
  } catch { return false }
}

function spawnControlPlane() {
  mkdirSync(cfg.hudDir, { recursive: true })
  mkdirSync(cfg.logDir, { recursive: true })
  const out = openSync(hudLog(), 'a')
  const child = spawn(process.execPath, [join(cfg.projectRoot, 'src', 'hud', 'control.mjs'), '--port=' + (flags.port || cfg.hud.port)], {
    cwd: cfg.projectRoot, detached: true, stdio: ['ignore', out, out], windowsHide: true,
  })
  writeText(hudPidFile(), String(child.pid))
  child.unref()
  return child.pid
}

async function hudCmd(sub) {
  const action = sub || 'status'
  if (action === 'watch') {
    const interval = Number(flags.interval || 15) * 1000
    const { attachAll } = await import('./hud/cdp.mjs')
    mkdirSync(cfg.hudDir, { recursive: true })
    mkdirSync(cfg.logDir, { recursive: true })
    if (!hudProcessAlive()) spawnControlPlane()
    const token = ensureToken(cfg)
    const logFile = join(cfg.logDir, 'hud-watch.log')
    const say = (m) => { try { appendFileSync(logFile, new Date().toISOString() + ' ' + m + '\n') } catch {} }
    say('watch start interval=' + interval)
    if (flags.once) {
      try {
        const rows = await attachAll(cfg, token, { port: Number(flags.port || 9222) })
        for (const r of rows) say((r.ok ? 'ok ' : 'fail ') + r.url)
        console.log(rows.length ? rows.map((r) => (r.ok ? 'ok   ' : 'fail ') + r.url).join('\n') : '没有可注入页面（应用是否带 --remote-debugging-port 启动？）')
      } catch (e) { console.log('attach 失败：' + e.message) }
      return
    }
    if (!flags.foreground) {
      try {
        const wp = join(cfg.hudDir, 'watch.pid')
        const alive = Number(readText(wp).trim())
        if (alive) { process.kill(alive, 0); console.log('watch 已在运行 pid ' + alive + '（幂等跳过）'); return }
      } catch {}
      const out = openSync(logFile, 'a')
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'hud', 'watch', '--foreground', '--interval=' + (flags.interval || 15)], {
        cwd: cfg.projectRoot, detached: true, stdio: ['ignore', out, out], windowsHide: true,
      })
      child.unref()
      writeText(join(cfg.hudDir, 'watch.pid'), String(child.pid))
      console.log('watch 已后台启动 pid ' + child.pid + '  日志 ' + logFile)
      return
    }
    for (;;) {
      try {
        const rows = await attachAll(cfg, token, { port: Number(flags.port || 9222) })
        if (rows.length) say('attached ' + rows.map((r) => (r.ok ? 'ok' : 'fail') + ':' + r.url).join(' '))
      } catch (e) { say('idle ' + e.message) }
      await new Promise((r) => setTimeout(r, interval))
    }
  }
  if (action === 'attach') {
    const { attachAll } = await import('./hud/cdp.mjs')
    if (!hudProcessAlive()) spawnControlPlane()
    const token = ensureToken(cfg)
    const port = Number(flags.port || 9222)
    try {
      const rows = await attachAll(cfg, token, { port })
      if (!rows.length) console.log('没有可注入的 http(s) 页面：应用是否带 --remote-debugging-port 启动？')
      for (const r of rows) console.log((r.ok ? 'ok   ' : 'fail ') + r.url + (r.ok ? '  -> ' + r.value : '  ' + r.error))
    } catch (e) { console.log('attach 失败：' + e.message) }
    return
  }
  if (action === 'start') {
    const pid = hudProcessAlive() ? Number(readText(hudPidFile()).trim()) : spawnControlPlane()
    console.log('control plane pid ' + pid + '  http://127.0.0.1:' + (flags.port || cfg.hud.port) + '  token=' + ensureToken(cfg).slice(0, 8) + '…')
    return
  }
  if (action === 'open') {
    if (!hudProcessAlive()) spawnControlPlane()
    const token = ensureToken(cfg)
    const { attachAll } = await import('./hud/cdp.mjs')
    try {
      const rows = await attachAll(cfg, token, { port: Number(flags.port || 9222) })
      if (!rows.length) {
        console.log('控制面已起（127.0.0.1:' + (cfg.hud.port || 50101) + '），但没有可注入页面：')
        console.log('  用项目根目录的 start-purge.bat 启动 Antigravity（带 --remote-debugging-port=9222），再跑本条')
        return
      }
      for (const r of rows) console.log((r.ok ? 'ok   ' : 'fail ') + r.url)
    } catch (e) { console.log('控制面已起；attach 失败：' + e.message + '（应用需带 --remote-debugging-port 启动）') }
    return
  }
  if (action === 'stop') {
    let stopped = 0
    for (const [label, pf] of [['control plane', hudPidFile()], ['watch', join(cfg.hudDir, 'watch.pid')]]) {
      try {
        const pid = Number(readText(pf).trim())
        if (pid) { process.kill(pid); console.log(label + ' stopped (pid ' + pid + ')'); stopped++ }
      } catch {}
      try { rmSync(pf, { force: true }) } catch {}
    }
    if (!stopped) console.log('HUD 服务未在运行')
    return
  }
  if (action === 'token') { console.log(ensureToken(cfg)); return }
  if (action === 'lane') {
    if (positional[1]) console.log('lane -> ' + writeLane(cfg, positional[1]))
    else console.log('lane = ' + readLane(cfg))
    return
  }
  if (action === 'status') {
    const s = snapshot(cfg, { traj: flags.traj || null })
    console.log('control plane ' + (hudProcessAlive() ? 'up  pid=' + readText(hudPidFile()).trim() : 'down'))
    console.log('url           http://127.0.0.1:' + (cfg.hud.port || 50101) + '   token=' + ensureToken(cfg).slice(0, 8) + '…')
    console.log('host          ' + s.host.version + '  expectedSize=' + s.host.expectedSize)
    console.log('layers        binary=' + (s.layers.binary.patched ? 'PATCHED' : 'not') + ' pending=' + s.layers.binary.pending + (s.layers.binary.blocked ? ' blocked=' + s.layers.binary.blocked : '') + '  ide=' + (s.layers.ide.patched ? 'patched' : 'not'))
    console.log('divert        port=' + s.divert.port + ' lane=' + s.divert.lane + ' sameModel=' + s.divert.sameModel + ' passThrough=' + s.divert.passThrough)
    console.log('journal       total=' + s.journal.total + ' 拒答率=' + (s.journal.denyRate * 100).toFixed(1) + '%  ' + Object.entries(s.journal.byVerdict).map(([k, v]) => k + '=' + v).join(' '))
    console.log('seat          ' + s.seat.chars + 'B hash=' + s.seat.hash + '  queued=' + s.queued.length)
    if (s.controller) console.log('controller    verdict=' + s.controller.verdict + ' streak=' + s.controller.streak + ' inj=' + s.controller.interventions.injections)
    return
  }
  throw new Error('未知 hud 子命令 ' + action + '（start/open/stop/status/token/lane/attach）')
}

async function upCmd() {
  const divertPort = Number(flags.port || cfg.divert.port || 50100)
  const hudPort = Number(flags['hud-port'] || cfg.hud.port || 50101)
  const cdpPort = Number(flags.cdp || 9222)
  const intervalMs = Number(flags.interval || 15) * 1000
  const agyExe = join(cfg.antigravityRoot, 'Antigravity.exe')

  if (!existsSync(agyExe)) {
    log.error('未找到 Antigravity.exe: ' + agyExe)
    process.exit(1)
  }

  stopBackgroundServices({ excludeSelf: true })
  if (!netstat(cdpPort)) {
    const hasAgy = (() => {
      try {
        const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Antigravity.exe', '/NH'], { encoding: 'utf8', timeout: 5000 })
        return /Antigravity\.exe/i.test(out)
      } catch { return false }
    })()
    if (hasAgy) {
      log.warn('检测到未带调试端口的 Antigravity 残留进程，正在重启以挂载 HUD...')
      stopAntigravityProcesses()
      await new Promise((r) => setTimeout(r, 1500))
    }
  }

  if (cfg.purge?.autoEnsure !== false) {
    try {
      const er = await ensurePurge(cfg, { apply: true })
      if (!er.noop) log.info('ensure: ' + er.notes.join(' | '))
    } catch (e) { log.warn('ensure: ' + e.message) }
  }

  mkdirSync(cfg.hudDir, { recursive: true })
  mkdirSync(cfg.logDir, { recursive: true })

  const { startDivert } = await import('./layers/divert.mjs')
  const { attachAll } = await import('./hud/cdp.mjs')
  const divertServer = await startDivert(cfg, {
    port: divertPort,
    model: flags.model || cfg.divert.model,
    target: flags.target || cfg.divert.target,
    logFile: join(cfg.logDir, 'divert.log'),
  })
  const hud = await startHud(cfg, { port: hudPort })
  writeText(hudPidFile(), String(process.pid))
  writeText(join(cfg.hudDir, 'watch.pid'), String(process.pid))

  let shuttingDown = false
  let watchTimer = null
  const shutdown = (reason) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log('\n[purge] 正在关闭所有服务（' + reason + '）...')
    if (watchTimer) clearInterval(watchTimer)
    try { divertServer.close() } catch {}
    try { hud.server.close() } catch {}
    try { rmSync(hudPidFile(), { force: true }) } catch {}
    try { rmSync(join(cfg.hudDir, 'watch.pid'), { force: true }) } catch {}
    stopAntigravityProcesses()
    console.log('[purge] 已全部退出。')
    process.exit(0)
  }

  process.on('SIGHUP', () => shutdown('窗口关闭'))
  process.on('SIGINT', () => shutdown('Ctrl+C'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))

  const envVarName = ideEnvVar(cfg)
  if (!netstat(cdpPort)) {
    const env = { ...process.env, [envVarName]: 'http://127.0.0.1:' + divertPort }
    delete env.ELECTRON_RUN_AS_NODE
    const agy = spawn(agyExe, ['--remote-debugging-port=' + cdpPort], {
      cwd: cfg.antigravityRoot,
      env,
      stdio: 'ignore',
      windowsHide: false,
    })
    agy.on('error', (e) => log.warn('启动 Antigravity 失败: ' + e.message))
    log.ok('已启动 Antigravity (' + envVarName + '=http://127.0.0.1:' + divertPort + ', CDP=' + cdpPort + ')')
  } else {
    log.ok('Antigravity CDP :' + cdpPort + ' 已在监听')
  }

  const watchLog = join(cfg.logDir, 'hud-watch.log')
  const tryAttach = async () => {
    if (shuttingDown) return
    try {
      const rows = await attachAll(cfg, hud.token, { port: cdpPort })
      if (rows.length) {
        try { appendFileSync(watchLog, new Date().toISOString() + ' attached ' + rows.map((r) => (r.ok ? 'ok' : 'fail') + ':' + r.url).join(' ') + '\n') } catch {}
      }
    } catch {}
  }
  setTimeout(tryAttach, 4000)
  watchTimer = setInterval(tryAttach, intervalMs)

  const b = existsSync(cfg.binaryPath) ? verifyBinary(cfg) : null
  const ideKindNow = existsSync(cfg.asarPath) ? detectIdeState(readFileSync(cfg.asarPath), cfg) : 'missing'
  const ideLabel = ideKindNow === 'env-patched' ? 'PATCHED(env)' : ideKindNow === 'prior-env' ? 'PATCHED(prior-env)' : 'WARN'
  console.log('')
  console.log('================================================================')
  console.log('  Antigravity-Purge 运行中（宿主 ' + cfg.hostVersion + ' | binary=' + (b?.patched && b?.clean ? 'PATCHED' : 'WARN') + ' | ide=' + ideLabel + '）')
  console.log('  divert :' + divertPort + ' | HUD :' + hudPort + ' | CDP :' + cdpPort)
  console.log('  请保持此窗口打开；关闭此窗口或按 Ctrl+C 将自动关闭 Antigravity 与全部 node 服务。')
  console.log('================================================================')
  console.log('')
}

async function probeCmd(sub) {
  const { runProbe } = await import('./probe/index.mjs')
  return runProbe({ sub: sub || 'measure', flags, cfg })
}

const commands = { up: upCmd, status, verify, install, divert, rollback, ensure: ensureCmd, uninstall: uninstallCmd, purge: purgeCmd, netcheck: netcheckCmd, lsnet: lsnetCmd, probe: probeCmd, rules: rulesCmd, journal: journalCmd, hud: hudCmd }
const SUBCOMMANDS = new Set(['divert', 'probe', 'rules', 'purge', 'hud'])
const handler = commands[cmd]
if (!handler) {
  console.log(`Antigravity-Purge (antigravity-purge)

  apurge up                           前台托管启动（注入 APURGE_URL + divert + HUD + Antigravity，关窗全停）
  apurge status                       各层状态总览
  apurge install [--apply] [--layer=binary|rules|hooks|ide] [--workspaces=a,b]
  apurge ensure [--apply] [--force] [--workspaces=a,b]
                                       幂等自愈：刷新过期备份 → 还原原件 → 重打 → 复核 → 打戳
  apurge uninstall [--apply]          全量还原：binary/asar/rules/hooks/清戳
  apurge verify [--json]              审计锚点/注册表/purge 戳
  apurge rollback --layer=binary|ide|rules|hooks
  apurge probe bank|measure           内置题库跑分（离线 mock 或 --target=URL 真实端点）
  apurge purge status|set|edit|reset  提示词覆盖位（用户副本优先于 assets/purge.md 种子）
  apurge divert start|stop|status|restart|log [--port=50100] [--model=] [--target=]
  apurge hud start|stop|status|attach|watch|open|token|lane [--port=50101]
  apurge netcheck / lsnet             网络与语言服务器出站体检
  apurge rules audit|disarm [--apply] 注入位词包审计 / 摘除外来词包
  apurge journal [--tail=20]          拒答日志统计`)
  process.exit(1)
}
await handler(SUBCOMMANDS.has(cmd) ? positional[0] : undefined)
