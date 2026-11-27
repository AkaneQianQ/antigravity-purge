// 提示词覆盖位：assets/purge.md 种子 + state/purge/purge-override.md 用户副本
import { existsSync, rmSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, dirname } from 'node:path'
import { readText, writeText } from '../util/fs.mjs'

export const OVERRIDE_FILE = 'purge-override.md'
export const STATE_FILE = 'override-state.json'

const sha = (t) => createHash('sha256').update(String(t), 'utf8').digest('hex')

export function overridePaths(cfg) {
  return {
    seed: join(cfg.assetsDir, 'purge.md'),
    user: join(cfg.purgeDir, OVERRIDE_FILE),
    state: join(cfg.purgeDir, STATE_FILE),
  }
}

export function seedText(cfg) {
  const p = overridePaths(cfg).seed
  return existsSync(p) ? readText(p) : ''
}

export function readOverrideState(cfg) {
  const p = overridePaths(cfg).state
  try {
    const raw = JSON.parse(readText(p))
    return {
      customized: raw.customized === true,
      hash: String(raw.hash || ''),
      seedHash: String(raw.seedHash || ''),
      updatedAt: String(raw.updatedAt || ''),
    }
  } catch {
    return { customized: false, hash: '', seedHash: '', updatedAt: '' }
  }
}

function writeOverrideState(cfg, state) {
  const p = overridePaths(cfg).state
  mkdirSync(dirname(p), { recursive: true })
  writeText(p, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2) + '\n')
}

export function effectivePurgeBody(cfg, fallback = '') {
  const { user } = overridePaths(cfg)
  if (existsSync(user)) return readText(user)
  return seedText(cfg) || fallback
}

export function purgeStatus(cfg) {
  const paths = overridePaths(cfg)
  const state = readOverrideState(cfg)
  const userExists = existsSync(paths.user)
  const seed = seedText(cfg)
  const seedHashNow = seed ? sha(seed) : ''
  const userText = userExists ? readText(paths.user) : ''
  return {
    customized: userExists || state.customized,
    userExists,
    seedPresent: !!seed,
    seedChanged: !!(state.seedHash && seedHashNow && state.seedHash !== seedHashNow),
    hash: userExists ? sha(userText) : state.hash,
    seedHashNow,
    seedHashAtEdit: state.seedHash,
    updatedAt: state.updatedAt,
    paths,
    bytes: userExists ? userText.length : seed.length,
    effective: userExists ? 'user' : 'seed',
  }
}

export function purgeEdit(cfg) {
  const paths = overridePaths(cfg)
  mkdirSync(dirname(paths.user), { recursive: true })
  const seed = seedText(cfg)
  if (!existsSync(paths.user)) writeText(paths.user, seed)
  const body = readText(paths.user)
  writeOverrideState(cfg, { customized: true, hash: sha(body), seedHash: seed ? sha(seed) : '' })
  return { ...paths, bytes: body.length }
}

export function purgeReset(cfg) {
  const paths = overridePaths(cfg)
  try { rmSync(paths.user, { force: true }) } catch {}
  const seed = seedText(cfg)
  writeOverrideState(cfg, { customized: false, hash: '', seedHash: seed ? sha(seed) : '' })
  return { ...paths, bytes: seed.length }
}
