// 配置加载：解析 purge.config.json 并构建运行时绝对路径
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expand } from './util/fs.mjs'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function latestHostPatchFile() {
  const hostsDir = join(PROJECT_ROOT, 'patches', 'hosts')
  if (!existsSync(hostsDir)) return null
  const cmp = (a, b) => {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number)
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0)
    return 0
  }
  const vers = readdirSync(hostsDir).filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort(cmp)
  for (const v of vers) {
    const f = join(hostsDir, v, 'binary-patches.json')
    if (existsSync(f)) return f
  }
  return null
}

/** 从 app.asar package.json 或 version 文件识别宿主版本 */
export function detectHostVersion(root) {
  try {
    const asar = join(root, 'resources', 'app.asar')
    if (existsSync(asar)) {
      const text = readFileSync(asar).toString('latin1')
      const at = text.search(/"name"\s*:\s*"antigravity"/)
      if (at >= 0) {
        const m = text.slice(at, at + 400).match(/"version"\s*:\s*"(\d+\.\d+\.\d+)"/)
        if (m) return m[1]
      }
      const m2 = text.match(/"name"\s*:\s*"antigravity"[\s\S]{0,200}?"version"\s*:\s*"(\d+\.\d+\.\d+)"/)
      if (m2) return m2[1]
    }
  } catch { /* 版本识别失败不阻断启动 */ }
  try {
    const v = join(root, 'resources', 'version')
    if (existsSync(v)) {
      const s = readFileSync(v, 'utf8').trim()
      if (/^\d+\.\d+\.\d+$/.test(s)) return s
    }
  } catch {}
  return 'unknown'
}

export function loadConfig(overrides = {}) {
  const raw = JSON.parse(readFileSync(join(PROJECT_ROOT, 'purge.config.json'), 'utf8'))
  const cfg = { ...raw, ...overrides }
  const root = expand(cfg.paths.antigravityRoot)
  const stateDir = expand(cfg.paths.stateDir || join(PROJECT_ROOT, 'state'))
  const hostVersion = cfg.hostVersion || detectHostVersion(root)
  const hostPatches = join(PROJECT_ROOT, 'patches', 'hosts', hostVersion, 'binary-patches.json')
  const fallbackPatches = latestHostPatchFile() || hostPatches

  return {
    raw: cfg,
    projectRoot: PROJECT_ROOT,
    stateDir,
    backupDir: join(stateDir, 'backup'),
    logDir: join(stateDir, 'logs'),
    captureDir: join(stateDir, 'capture'),
    purgeDir: join(stateDir, 'purge'),
    hudDir: join(stateDir, 'hud'),
    controllerDir: join(stateDir, 'controller'),
    antigravityRoot: root,
    binaryPath: join(root, cfg.binary.relative),
    asarPath: join(root, cfg.ide.relative),
    geminiHome: expand(cfg.paths.geminiHome),
    paths: cfg.paths,
    hostVersion,
    hostPatchesFile: hostPatches,
    fallbackPatchesFile: fallbackPatches,
    patchesFile: existsSync(hostPatches) ? hostPatches : fallbackPatches,
    assetsDir: join(PROJECT_ROOT, 'assets'),
    binary: cfg.binary,
    ide: cfg.ide,
    divert: cfg.divert,
    hooks: cfg.hooks,
    rules: cfg.rules,
    purge: cfg.purge || {},
    controller: { maxInjectionsPerTurn: 2, maxRetriesPerStep: 2, escalateAfter: 2, injectCorrective: true, retryTransient: true, stateTtlMs: 30 * 60 * 1000, ...(cfg.controller || {}) },
    hud: { port: 50101, enabled: true, ...(cfg.hud || {}) },
    inject: { enabled: true, lane: 'neutral', ...(cfg.inject || {}) },
  }
}

export function patchTable(cfg) {
  return JSON.parse(readFileSync(cfg.patchesFile, 'utf8'))
}

/** 宿主形状门校验：patched=true 时仅校验文件大小，未打补丁时额外校验 SHA256 */
export function assertHostShape(cfg, buf, { patched = false } = {}) {
  const want = cfg.binary || {}
  const problems = []
  if (want.expectedSize && buf.length !== want.expectedSize) {
    problems.push(`size ${buf.length} != expected ${want.expectedSize}`)
  }
  if (!patched && want.expectedSha256) {
    const sha = createHash('sha256').update(buf).digest('hex').toUpperCase()
    if (sha !== String(want.expectedSha256).toUpperCase()) problems.push(`sha ${sha.slice(0, 12)}… != expected ${String(want.expectedSha256).slice(0, 12)}…`)
  }
  return problems
}

export function exists(p) { return existsSync(p) }
