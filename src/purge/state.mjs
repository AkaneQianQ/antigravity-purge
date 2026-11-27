// purge 状态戳与守卫（applied.json / settle-restart.guard / version-history.json）
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { APURGE_VERSION } from '../version.mjs'

const STAMP_FILE = 'applied.json'
const GUARD_FILE = 'settle-restart.guard'
const HISTORY_FILE = 'version-history.json'

export function statePath(cfg, name) {
  return join(cfg.purgeDir, name)
}

function readJson(p, fallback = null) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return fallback }
}

function writeJson(p, value) {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

export function revOf(path) {
  try {
    if (!path || !existsSync(path)) return null
    return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)
  } catch { return null }
}

export function readAppliedStamp(cfg) {
  const raw = readJson(statePath(cfg, STAMP_FILE))
  const ver = raw && typeof raw === 'object' ? raw.purgeVersion : null
  if (!ver) return null
  return {
    purgeVersion: String(ver),
    at: String(raw.at || ''),
    revs: raw.revs && typeof raw.revs === 'object' ? raw.revs : {},
    layers: raw.layers && typeof raw.layers === 'object' ? raw.layers : {},
    workspaces: Array.isArray(raw.workspaces) ? raw.workspaces : [],
    pendingRestart: raw.pendingRestart === true,
  }
}

export function stampMatches(stamp, revs = {}) {
  if (!stamp || !stamp.purgeVersion) return false
  if (stamp.purgeVersion !== APURGE_VERSION) return false
  if (!stamp.revs || !stamp.revs.binary || !stamp.revs.ide) return false
  if (!revs.binary || !revs.ide) return false
  return stamp.revs.binary === revs.binary && stamp.revs.ide === revs.ide
}

function recordVersionHistory(cfg, entry) {
  const p = statePath(cfg, HISTORY_FILE)
  const hist = readJson(p, [])
  const list = Array.isArray(hist) ? hist : []
  list.push(entry)
  writeJson(p, list.slice(-50))
}

export function readVersionHistory(cfg) {
  const h = readJson(statePath(cfg, HISTORY_FILE), [])
  return Array.isArray(h) ? h : []
}

export function markPatchesApplied(cfg, { revs = {}, layers = {}, workspaces = [], pendingRestart = false } = {}) {
  const stamp = {
    purgeVersion: APURGE_VERSION,
    at: new Date().toISOString(),
    revs: { binary: revs.binary || null, ide: revs.ide || null },
    layers,
    workspaces,
    pendingRestart: pendingRestart === true,
  }
  writeJson(statePath(cfg, STAMP_FILE), stamp)
  recordVersionHistory(cfg, { purgeVersion: stamp.purgeVersion, at: stamp.at, revs: stamp.revs })
  return stamp
}

export function clearStamp(cfg) {
  for (const name of [STAMP_FILE, GUARD_FILE]) {
    try { rmSync(statePath(cfg, name), { force: true }) } catch {}
  }
}

/** settle 冷却：上轮刚重打/重启过就跳过本轮，避免重打死循环 */
export function shouldSkipSettle(cfg, windowMs = 180000) {
  const raw = readJson(statePath(cfg, GUARD_FILE))
  const ver = raw ? String(raw.purgeVersion || '') : ''
  if (!ver || ver !== APURGE_VERSION) return false
  const at = Date.parse(String(raw.at || '')) || 0
  const win = windowMs === null || windowMs === undefined ? 180000 : Number(windowMs)
  return at > 0 && Date.now() - at < win
}

export function markSettleRestart(cfg) {
  writeJson(statePath(cfg, GUARD_FILE), { purgeVersion: APURGE_VERSION, at: new Date().toISOString() })
}

export function stampSummary(stamp) {
  if (!stamp) return null
  return {
    version: stamp.purgeVersion,
    at: stamp.at,
    binary: stamp.revs && stamp.revs.binary ? String(stamp.revs.binary).slice(0, 8) : null,
    ide: stamp.revs && stamp.revs.ide ? String(stamp.revs.ide).slice(0, 8) : null,
    pendingRestart: !!stamp.pendingRestart,
  }
}
