// 内容寻址宿主备份（host-backups/<sha>.bak + <sha>.json）：官方原件的权威还原源
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

const SUB = 'host-backups'

export function shaOf(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function backupsDir(cfg) {
  return join(cfg.purgeDir, SUB)
}

function norm(p) {
  return String(p || '').replace(/\\/g, '/').toLowerCase()
}

/** 保存一份原件（内容已存在则不重复写盘，只更新元数据里的路径/最近见到时间） */
export function saveOriginal(cfg, path, buf = null) {
  if (!path || !existsSync(path)) return null
  const data = buf || readFileSync(path)
  const sha = shaOf(data)
  const id = sha.slice(0, 16)
  const dir = backupsDir(cfg)
  mkdirSync(dir, { recursive: true })
  const bak = join(dir, id + '.bak')
  const metaPath = join(dir, id + '.json')
  let saved = false
  if (!existsSync(bak)) {
    writeFileSync(bak, data)
    saved = true
  }
  const meta = (() => {
    try { return JSON.parse(readFileSync(metaPath, 'utf8')) } catch { return null }
  })() || { id, sha, size: data.length, at: new Date().toISOString(), paths: [] }
  if (!Array.isArray(meta.paths)) meta.paths = []
  if (!meta.paths.some((x) => norm(x) === norm(path))) meta.paths.push(path)
  meta.lastSeenAt = new Date().toISOString()
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8')
  pruneOldOriginals(cfg, path, 2)
  return { id, bak, meta, saved, sha }
}

/** 同一宿主路径最多保留最近 keep 份原件，防止升版反复堆积数百 MB 历史备份 */
export function pruneOldOriginals(cfg, path, keep = 2) {
  const matched = listOriginals(cfg).filter((m) => Array.isArray(m.paths) && m.paths.some((x) => norm(x) === norm(path)))
  for (const old of matched.slice(keep)) {
    const dir = backupsDir(cfg)
    try { rmSync(old.bak, { force: true }) } catch {}
    try { rmSync(join(dir, old.id + '.json'), { force: true }) } catch {}
  }
}

/** 全部原件记录，按最近见到时间倒序 */
export function listOriginals(cfg) {
  const dir = backupsDir(cfg)
  if (!existsSync(dir)) return []
  const out = []
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const meta = JSON.parse(readFileSync(join(dir, f), 'utf8'))
      const bak = join(dir, f.replace(/\.json$/, '.bak'))
      if (!existsSync(bak)) continue
      out.push({ ...meta, bak })
    } catch { /* 坏元数据跳过 */ }
  }
  return out.sort((a, b) => String(b.lastSeenAt || b.at || '').localeCompare(String(a.lastSeenAt || a.at || '')))
}

/** 某个路径最近一次记录的原件 */
export function originalFor(cfg, path) {
  return listOriginals(cfg).find((m) => Array.isArray(m.paths) && m.paths.some((x) => norm(x) === norm(path))) || null
}

/**
 * 升级后刷新过期备份（仅当 live 不含补丁标记且不破坏已匹配 expectedSha 的官方原件备份时）
 */
export function refreshStaleOriginal(cfg, path, markerOrFn, expectedSha = null) {
  if (!path || !existsSync(path)) return { refreshed: false, reason: 'missing' }
  const live = readFileSync(path)
  const hasMarker = typeof markerOrFn === 'function'
    ? Boolean(markerOrFn(live))
    : (Array.isArray(markerOrFn) ? markerOrFn.filter(Boolean) : (markerOrFn ? [markerOrFn] : []))
        .some((m) => live.includes(Buffer.from(m, 'utf8')))
  const prev = originalFor(cfg, path)
  if (hasMarker) return { refreshed: false, reason: 'patched', prev }
  if (prev && existsSync(prev.bak)) {
    let same = false
    try { same = Buffer.compare(readFileSync(prev.bak), live) === 0 } catch { same = false }
    if (same) return { refreshed: false, reason: 'same', prev }
    if (expectedSha && prev.sha && prev.sha.toUpperCase() === String(expectedSha).toUpperCase() && live.length === prev.size) {
      return { refreshed: false, reason: 'preserve-verified-original', prev }
    }
  }
  const saved = saveOriginal(cfg, path, live)
  return { refreshed: true, reason: prev ? 'stale-bak-refreshed' : 'seeded', id: saved.id, prev }
}

/** 还原某路径最近的原件；没有记录返回 null（调用方回落到时间戳备份） */
export function restoreOriginal(cfg, path) {
  const hit = originalFor(cfg, path)
  if (!hit) return null
  writeFileSync(path, readFileSync(hit.bak))
  return { restored: hit.bak, id: hit.id, sha: hit.sha }
}
