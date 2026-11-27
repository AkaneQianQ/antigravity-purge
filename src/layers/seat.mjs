// 请求级交付座位（按覆盖位 > 队列 > 车道种子优先级拼接到 systemInstruction 末位）
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { scanHotWords } from './gemini-retry.mjs'

export const SEAT_LANES = {
  neutral: 'seat-neutral.md',
  purge: 'purge.md',
}

let overrideCache = { path: '', mtime: 0, text: '' }

export function overridePath(cfg) { return join(cfg.purgeDir, 'purge-override.md') }
export function queuePath(cfg) { return join(cfg.hudDir, 'inject-queue.json') }

export function seatHash(text) {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16)
}

export function readOverride(cfg) {
  const p = overridePath(cfg)
  try {
    if (!existsSync(p)) { overrideCache = { path: '', mtime: 0, text: '' }; return '' }
    const m = statSync(p).mtimeMs
    if (p !== overrideCache.path || m !== overrideCache.mtime) {
      overrideCache = { path: p, mtime: m, text: readFileSync(p, 'utf8').trim() }
    }
    return overrideCache.text
  } catch { return '' }
}

export function writeOverride(cfg, text) {
  const p = overridePath(cfg)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, String(text ?? ''))
  overrideCache = { path: p, mtime: statSync(p).mtimeMs, text: String(text ?? '').trim() }
  return { path: p, hash: seatHash(text) }
}

export function clearOverride(cfg) {
  const p = overridePath(cfg)
  try { if (existsSync(p)) writeFileSync(p, '') } catch { /* 忽略 */ }
  overrideCache = { path: '', mtime: 0, text: '' }
}

export function readSeed(cfg, lane = 'neutral') {
  const f = SEAT_LANES[lane] || SEAT_LANES.neutral
  const p = join(cfg.assetsDir, f)
  try { return existsSync(p) ? readFileSync(p, 'utf8').trim() : '' } catch { return '' }
}

export function currentSeat(cfg, lane = 'neutral') {
  return readOverride(cfg) || readSeed(cfg, lane)
}

export function readQueue(cfg) {
  try {
    const p = queuePath(cfg)
    if (!existsSync(p)) return []
    const arr = JSON.parse(readFileSync(p, 'utf8'))
    return Array.isArray(arr) ? arr : []
  } catch { return [] }
}

export function writeQueue(cfg, list) {
  try {
    const p = queuePath(cfg)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, JSON.stringify(list, null, 2))
  } catch { /* 忽略 */ }
  return list
}

export function enqueue(cfg, { text, mode = 'once', ttlSec = 0, match = null }) {
  const list = readQueue(cfg).filter((x) => !isExpired(x))
  const item = {
    id: 'inj-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    text: String(text ?? ''),
    mode,
    match: match || null,
    expiresAt: ttlSec > 0 ? Date.now() + ttlSec * 1000 : null,
    createdAt: Date.now(),
  }
  list.push(item)
  writeQueue(cfg, list)
  return item
}

function isExpired(item) {
  return Boolean(item && item.expiresAt && Date.now() > item.expiresAt)
}

export function consumeQueue(cfg, info = {}) {
  const all = readQueue(cfg)
  if (!all.length) return { texts: [], rest: [] }
  const rest = []
  const texts = []
  for (const item of all) {
    if (isExpired(item)) continue
    if (!matches(item.match, info)) { rest.push(item); continue }
    texts.push(item.text)
    if (item.mode === 'ttl') rest.push(item)
  }
  writeQueue(cfg, rest)
  return { texts, rest }
}

function matches(match, info) {
  if (!match) return true
  if (match.workspace && String(info.workspace || '').toLowerCase().indexOf(String(match.workspace).toLowerCase()) < 0) return false
  if (match.traj && match.traj !== info.traj) return false
  if (match.keyword && String(info.text || '').indexOf(match.keyword) < 0) return false
  return true
}

export function appendSeat(parsed, text) {
  if (!text) return parsed
  const req = parsed?.request || parsed
  const sys = req.systemInstruction || req.system_instruction
  if (!sys) {
    req.systemInstruction = { parts: [{ text }] }
  } else if (Array.isArray(sys.parts)) {
    sys.parts.push({ text })
  } else if (typeof sys.text === 'string') {
    sys.parts = [{ text: sys.text }, { text }]
    delete sys.text
  } else {
    sys.parts = [{ text }]
  }
  return parsed
}

export function assertSeatSafe(text) {
  const hot = scanHotWords(text)
  return { ok: hot.length === 0, hot }
}

export function trajectoryOf(parsed, headers = {}) {
  const req = parsed?.request || parsed
  try {
    return req?.labels?.trajectory_id || parsed?.labels?.trajectory_id || req?.sessionId || parsed?.sessionId || headers['x-trajectory-id'] || null
  } catch { return null }
}
