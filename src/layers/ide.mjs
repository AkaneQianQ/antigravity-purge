// 层 4：IDE 侧等长补丁 —— 将 LS_CLOUD_CODE_ENDPOINT 改为读取环境变量 APURGE_URL（未设则回落官方直连）
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { listBackups, restore } from '../util/fs.mjs'
import { countOccurrences } from '../util/bytes.mjs'
import { saveOriginal, originalFor, refreshStaleOriginal, restoreOriginal } from '../purge/hostbackups.mjs'
import { log } from '../log.mjs'

const BLOCK_START = "// Every LS's base flags. No Electron imports: pure modules use this file."
const BLOCK_END_PREFIX = "exports.LS_CLOUD_CODE_ENDPOINT = '"
const BLOCK_END_SUFFIX = "';"

export function ideEnvVar(cfg) {
  return String(cfg?.ide?.envVar || 'APURGE_URL')
}

export function buildReplacement(cfg) {
  return `process.env.${ideEnvVar(cfg)}||'${cfg.ide.endpointFind}'`
}

function locateBlock(buf, cfg) {
  const startBuf = Buffer.from(BLOCK_START, 'utf8')
  const s = buf.indexOf(startBuf)
  if (s >= 0) {
    const endStr = BLOCK_END_PREFIX + cfg.ide.endpointFind + BLOCK_END_SUFFIX
    const e0 = buf.indexOf(Buffer.from(endStr, 'utf8'), s)
    if (e0 >= s && e0 - s < 600) {
      return { kind: 'original', from: s, to: e0 + Buffer.byteLength(endStr, 'utf8') }
    }
  }
  const targetExpr = buildReplacement(cfg)
  const tailStr = "||'" + cfg.ide.endpointFind + "'"
  const tailAt = buf.indexOf(Buffer.from(tailStr, 'utf8'))
  if (tailAt >= 16) {
    const head = buf.subarray(tailAt - 48, tailAt).toString('utf8')
    const m = head.match(/process\.env\.([A-Z0-9_]+)$/)
    if (m) {
      const foundExpr = m[0] + tailStr
      if (foundExpr !== targetExpr && Buffer.byteLength(foundExpr, 'utf8') === Buffer.byteLength(targetExpr, 'utf8')) {
        const from = tailAt - Buffer.byteLength(m[0], 'utf8')
        return { kind: 'prior-env', from, to: tailAt + Buffer.byteLength(tailStr, 'utf8') }
      }
    }
  }
  return null
}

/** 构造严格等长的动态回落替换块（保持 app.asar 文件长度与偏移不变） */
export function buildEnvBlock(spanBytes, cfg) {
  const envName = ideEnvVar(cfg)
  const official = cfg.ide.endpointFind
  const core = [
    'Object.defineProperty(exports,"__esModule",{value:true});',
    'exports.LS_CLOUD_CODE_ENDPOINT=exports.LS_API_SERVER_URL=void 0;',
    'exports.baseLsArgs=baseLsArgs;',
    "exports.LS_API_SERVER_URL='https://generativelanguage.googleapis.com';",
    `exports.LS_CLOUD_CODE_ENDPOINT=process.env.${envName}||'${official}';`,
  ].join('\n')
  const coreLen = Buffer.byteLength(core, 'utf8')
  const remain = spanBytes - coreLen
  if (remain < 0) throw new Error(`dynamic IDE block too long (${coreLen} > ${spanBytes})`)
  if (remain === 0) return Buffer.from(core, 'utf8')
  const tail = remain >= 4 ? '\n//' + ' '.repeat(remain - 3) : ' '.repeat(remain)
  return Buffer.from(core + tail, 'utf8')
}

export function detectIdeState(buf, cfg) {
  const envMarker = buildReplacement(cfg)
  if (buf.includes(Buffer.from(envMarker, 'utf8'))) return 'env-patched'
  const tailStr = "||'" + cfg.ide.endpointFind + "'"
  if (buf.includes(Buffer.from('process.env.', 'utf8')) && buf.includes(Buffer.from(tailStr, 'utf8'))) return 'prior-env'
  if (buf.includes(Buffer.from(cfg.ide.endpointFind, 'utf8'))) return 'original'
  return 'unknown'
}

export function installIde(cfg, { apply = false } = {}) {
  const p = cfg.asarPath
  if (!existsSync(p)) throw new Error('app.asar not found: ' + p)
  const buf = readFileSync(p)
  const state = detectIdeState(buf, cfg)
  const blk = locateBlock(buf, cfg)

  log.info('ide: ' + p)
  log.info('  mode  : dynamic env fallback (' + ideEnvVar(cfg) + ' -> ' + cfg.ide.endpointFind + ')')
  log.info('  state : ' + state + (blk ? ` (block ${blk.to - blk.from}B)` : ''))

  if (!apply) return { dryRun: true, state, already: state === 'env-patched', hits: blk ? 1 : 0 }
  if (state === 'env-patched') return { already: true, mode: 'env' }
  if (!blk) throw new Error('LS_CLOUD_CODE_ENDPOINT block not found in app.asar (version drift?)')

  const replBuf = blk.kind === 'prior-env'
    ? Buffer.from(buildReplacement(cfg), 'utf8')
    : buildEnvBlock(blk.to - blk.from, cfg)
  if (replBuf.length !== blk.to - blk.from) throw new Error('internal length mismatch')

  const saved = state === 'original' ? saveOriginal(cfg, p, buf) : originalFor(cfg, p)
  const bak = saved?.bak || null
  const out = Buffer.from(buf)
  replBuf.copy(out, blk.from)
  writeFileSync(p, out)
  log.ok('patched dynamic env fallback (equal length ' + (out.length === buf.length) + ', ' + replBuf.length + 'B)')
  if (bak) log.ok('backup: ' + bak)
  return { patched: 1, mode: 'env', upgraded: blk.kind === 'prior-env', backup: bak, sameLength: out.length === buf.length }
}

export function rollbackIde(cfg) {
  const buf = existsSync(cfg.asarPath) ? readFileSync(cfg.asarPath) : null
  const state = buf ? detectIdeState(buf, cfg) : 'missing'
  if (state === 'original') refreshStaleOriginal(cfg, cfg.asarPath, buildReplacement(cfg))
  const hit = restoreOriginal(cfg, cfg.asarPath)
  if (hit) return hit.restored
  const b = listBackups(cfg.backupDir, 'pre-ide')[0]
  if (!b) throw new Error('no ide backup')
  restore(b.path, cfg.asarPath)
  return b.path
}

export function patchStatusIde(cfg, { path = null } = {}) {
  const p = path || cfg.asarPath
  if (!existsSync(p)) return { layer: 'ide', exists: false, patched: false, pending: 0, blocked: 'missing' }
  const buf = readFileSync(p)
  const state = detectIdeState(buf, cfg)
  if (state === 'env-patched') return { layer: 'ide', exists: true, patched: true, mode: 'env', pending: 0, blocked: null }
  const blk = locateBlock(buf, cfg)
  if (blk) {
    return {
      layer: 'ide', exists: true, patched: false, mode: state, pending: 1, blocked: null,
      notes: [state === 'prior-env' ? '旧环境变量补丁，待升级为 ' + ideEnvVar(cfg) : '官方原件，待打动态回落补丁'],
    }
  }
  const hits = countOccurrences(buf, cfg.ide.endpointFind)
  return { layer: 'ide', exists: true, patched: false, mode: state, pending: hits, blocked: 'anchor-missing' }
}
