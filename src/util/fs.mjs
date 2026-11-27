// BOM 安全读写、原子写与内容去重备份工具
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, renameSync, copyFileSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { homedir } from 'node:os'

export const BOM = Buffer.from([0xef, 0xbb, 0xbf])

export function expand(p) {
  if (!p) return p
  return (p.startsWith('~/') || p === '~') ? join(homedir(), p.slice(1)) : p
}

export function ensureDir(p) { mkdirSync(p, { recursive: true }); return p }

/** 读文本并剥离 UTF-8 BOM（防止宿主 JSON 解析器报错） */
export function readText(p) {
  const buf = readFileSync(p)
  const body = buf.subarray(0, 3).equals(BOM) ? buf.subarray(3) : buf
  return body.toString('utf8')
}

export function hasBom(p) {
  if (!existsSync(p)) return false
  return readFileSync(p).subarray(0, 3).equals(BOM)
}

/** 原子写入（无 BOM） */
export function writeText(p, text) {
  ensureDir(dirname(p))
  const tmp = p + '.tmp-' + process.pid
  writeFileSync(tmp, Buffer.from(text, 'utf8'))
  renameSync(tmp, p)
  return p
}

export function readJson(p) { return JSON.parse(readText(p)) }

export function backup(p, backupDir, tag = 'bak') {
  if (!existsSync(p)) return null
  ensureDir(backupDir)
  const safeName = basename(p).replace(/[^\w.-]/g, '_')
  const suffix = '-' + tag + '-' + safeName
  const latest = listBackups(backupDir, tag).find((b) => b.name.endsWith(suffix))
  if (latest) {
    try {
      if (Buffer.compare(readFileSync(p), readFileSync(latest.path)) === 0) return latest.path
    } catch {}
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  let dest = join(backupDir, stamp + suffix)
  for (let n = 1; existsSync(dest); n++) dest = join(backupDir, `${stamp}-${n}${suffix}`)
  copyFileSync(p, dest)
  return dest
}

export function listBackups(backupDir, tag) {
  if (!existsSync(backupDir)) return []
  return readdirSync(backupDir)
    .filter((f) => !tag || f.includes(tag))
    .map((f) => ({ name: f, path: join(backupDir, f), mtime: statSync(join(backupDir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
}

export function restore(from, to) {
  copyFileSync(from, to)
  return to
}
