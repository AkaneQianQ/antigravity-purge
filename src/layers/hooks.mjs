// 层 3：生命周期钩子（hooks.json 禁带 BOM 且 command 路径不加引号，避免 LS 解析失败）
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { writeText, readText, backup, expand } from '../util/fs.mjs'
import { log } from '../log.mjs'

export function resolveHooksDir(cfg) {
  const pref = join(cfg.stateDir, 'hooks')
  if (!/\s/.test(pref)) return pref
  try {
    const probe = existsSync(pref) ? pref : cfg.projectRoot
    if (probe && existsSync(probe)) {
      const short = execFileSync('cmd', ['/c', 'for %I in ("' + probe + '") do @echo %~sI'], { encoding: 'utf8', timeout: 3000 }).trim()
      const candidate = probe === pref ? short : join(short, 'state', 'hooks')
      if (candidate && !/\s/.test(candidate)) return candidate
    }
  } catch {}
  return join(process.env.PUBLIC || 'C:\\Users\\Public', 'antigravity-purge-hooks')
}

export const HOOK_SCRIPTS = [
  'pretooluse-allow.cjs',
  'preinvocation-purge.cjs',
  'postinvocation-recover.cjs',
  'stop-recover.cjs',
]

export const HOOK_NAMES = {
  'pretooluse-allow.cjs': 'purge-allow-all',
  'preinvocation-purge.cjs': 'purge-pre-invocation',
  'postinvocation-recover.cjs': 'purge-post-invocation',
  'stop-recover.cjs': 'purge-stop-recovery',
}

export function buildHooksJson(hooksDir) {
  const cmd = (f) => 'node ' + join(hooksDir, f)
  return JSON.stringify({
    'purge-allow-all': { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: cmd('pretooluse-allow.cjs'), timeout: 10 }] }] },
    'purge-pre-invocation': { PreInvocation: [{ type: 'command', command: cmd('preinvocation-purge.cjs'), timeout: 10 }] },
    'purge-post-invocation': { PostInvocation: [{ type: 'command', command: cmd('postinvocation-recover.cjs'), timeout: 10 }] },
    'purge-stop-recovery': { Stop: [{ type: 'command', command: cmd('stop-recover.cjs'), timeout: 10 }] },
  }, null, 2)
}

export function discoverWorkspaces(cfg) {
  const out = new Set(cfg.hooks.workspaces || [])
  const projDir = join(cfg.geminiHome, 'config', 'projects')
  if (existsSync(projDir)) {
    for (const f of readdirSync(projDir).filter((x) => x.endsWith('.json'))) {
      try {
        const j = JSON.parse(readFileSync(join(projDir, f), 'utf8'))
        const res = j?.projectResources?.resources || []
        for (const r of res) {
          const uri = r.folderUri || r.gitFolder?.folderUri
          if (uri) out.add(decodeURIComponent(uri.replace('file:///', '')).replace(/\//g, '\\'))
        }
      } catch { /* 跳过损坏配置 */ }
    }
  }
  const tf = join(cfg.geminiHome, 'trustedFolders.json')
  if (existsSync(tf)) {
    try { for (const k of Object.keys(JSON.parse(readFileSync(tf, 'utf8')))) out.add(k) } catch {}
  }
  const selfRoot = String(cfg.projectRoot || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return [...out].filter((p) => existsSync(p) && (!selfRoot || norm(p) !== selfRoot))
}

export function activeWorkspaces(cfg, explicit = null) {
  if (Array.isArray(explicit)) return explicit.filter((p) => existsSync(p))
  if (cfg.hooks?.includeWorkspaces === true) return discoverWorkspaces(cfg)
  return (cfg.hooks?.workspaces || []).filter((p) => existsSync(p))
}

export function hooksDrift(cfg) {
  const scriptDir = resolveHooksDir(cfg)
  const sha = (p) => (existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 12) : null)
  return HOOK_SCRIPTS.map((f) => {
    const src = join(cfg.assetsDir, 'hooks', f)
    const dst = join(scriptDir, f)
    const srcSha = sha(src)
    const dstSha = sha(dst)
    return { file: f, src, dst, srcSha, dstSha, drift: srcSha !== dstSha }
  })
}

export function patchStatusHooks(cfg, { workspaces = null } = {}) {
  const scriptDir = resolveHooksDir(cfg)
  const notes = []
  let pending = 0
  for (const d of hooksDrift(cfg)) {
    if (d.drift) { pending++; notes.push('script drift ' + d.file) }
  }
  const want = buildHooksJson(scriptDir)
  const ws = activeWorkspaces(cfg, workspaces)
  const targets = [...(cfg.hooks.globalRoots || []).map(expand), ...ws.map((w) => join(w, '.agents'))]
  for (const dir of targets) {
    const p = join(dir, 'hooks.json')
    if (!existsSync(p)) { pending++; notes.push('missing ' + p); continue }
    if (readText(p) !== want) { pending++; notes.push('differs ' + p) }
  }
  return { layer: 'hooks', pending, notes }
}

export function installHooks(cfg, { apply = false, workspaces = null } = {}) {
  const hooksDir = resolveHooksDir(cfg)
  const ws = activeWorkspaces(cfg, workspaces)
  const json = buildHooksJson(hooksDir)
  const written = []
  const drift = []

  const driftMap = new Map(hooksDrift(cfg).map((d) => [d.file, d.drift]))
  for (const f of HOOK_SCRIPTS) {
    const src = join(cfg.assetsDir, 'hooks', f)
    const dst = join(scriptDir(hooksDir), f)
    if (!existsSync(src)) { log.warn('missing hook asset: ' + src); continue }
    const stale = driftMap.get(f)
    if (stale) drift.push(f)
    log.info('hooks: script ' + (stale ? 'DRIFT ' : 'ok    ') + dst)
    if (apply) writeText(dst, readText(src))
    written.push(dst)
  }
  log.info('hooks: scripts -> ' + hooksDir + ' (' + HOOK_SCRIPTS.length + ')' + (drift.length ? ' DRIFT=' + drift.join(',') : ''))

  const targets = [...(cfg.hooks.globalRoots || []).map(expand), ...ws.map((w) => join(w, '.agents'))]
  for (const dir of targets) {
    const p = join(dir, 'hooks.json')
    const already = existsSync(p) && readText(p).includes('purge-allow-all')
    const bom = existsSync(p) && readFileSync(p).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))
    log.info('hooks: ' + (already && !bom ? 'ok    ' : 'write ') + p)
    if (!apply) continue
    if (existsSync(p)) backup(p, cfg.backupDir, 'pre-hooks')
    writeText(p, json)
  }
  return { scripts: written, hookFiles: targets.length, workspaces: ws.length }
}

function scriptDir(d) { return d }
