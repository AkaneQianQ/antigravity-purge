import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { loadConfig, patchTable } from '../src/config.mjs'
import { buildHostTable, writeHostTable } from './derive-patches.mjs'
import { log } from '../src/log.mjs'

const argv = process.argv.slice(2)
const flags = {}
for (const a of argv) {
  if (!a.startsWith('--')) continue
  const [k, v] = a.slice(2).split('=')
  flags[k] = v === undefined ? true : v
}

const cfg = loadConfig()
const buf = readFileSync(cfg.binaryPath)
const sha = createHash('sha256').update(buf).digest('hex').toUpperCase()

function tableVersions() {
  const dir = join(cfg.projectRoot, 'patches', 'hosts')
  if (!existsSync(dir)) return []
  const cmp = (a, b) => {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number)
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0)
    return 0
  }
  return readdirSync(dir).filter((v) => existsSync(join(dir, v, 'binary-patches.json'))).sort(cmp)
}

const versions = tableVersions()
const fromVersion = typeof flags.from === 'string'
  ? flags.from
  : (versions.find((v) => v !== cfg.hostVersion) || versions[0] || null)
if (!fromVersion) throw new Error('no existing patch table to carry over from')
const sourceFile = join(cfg.projectRoot, 'patches', 'hosts', fromVersion, 'binary-patches.json')
const source = JSON.parse(readFileSync(sourceFile, 'utf8'))

log.info('宿主版本 : ' + cfg.hostVersion)
log.info('宿主 binary: ' + cfg.binaryPath)
log.info('  bytes  : ' + buf.length)
log.info('  sha256 : ' + sha)
log.info('源补丁表 : ' + sourceFile + '（' + (source.note || fromVersion) + '）')

if (cfg.hostVersion === fromVersion) log.warn('宿主版本与源表版本相同 —— 这是同版本重抽，产物会覆盖 ' + sourceFile)

const built = buildHostTable(cfg, buf, source, { sourceVersion: fromVersion })
log.info('锚点命中 : block=' + (built.report.block ? `span=${built.report.block.span} fit=${built.report.block.fit}` : 'missing')
  + ' · sentences=' + built.sentences.length + '/' + built.detail.sentences.length
  + ' · fixed=' + built.fixed.length + '/' + built.detail.fixed.length
  + ' · lines=' + built.lines.length + '/' + built.detail.lines.length)
log.info('verifyProbes: ' + built.verifyProbes.length + '/' + (source.verifyProbes || []).length)
if (built.missing.length) log.warn('未命中锚点 ' + built.missing.length + ' 条（已在表内 missing 记录，需人工改写探测串）：')
for (const m of built.missing) console.log('    - ' + JSON.stringify(m).slice(0, 120))
if (built.unfit.length) log.warn('命中但等长不成立 ' + built.unfit.length + ' 条（需缩短 repl）：')
for (const m of built.unfit) console.log('    - ' + JSON.stringify(m).slice(0, 120))

if (built.anchors === 0) throw new Error('zero anchors — 源表与新宿主完全不匹配，需重新勘测探测串')
if (flags['dry-run']) {
  log.info('DRY RUN：不写入任何文件')
  process.exit(0)
}

const tableFile = writeHostTable(cfg, built)
log.ok('补丁表 -> ' + tableFile)

if (!flags['no-config']) {
  const cfgFile = join(cfg.projectRoot, 'purge.config.json')
  const conf = JSON.parse(readFileSync(cfgFile, 'utf8'))
  const before = { size: conf.binary.expectedSize, sha: conf.binary.expectedSha256 }
  conf.binary.expectedSize = buf.length
  conf.binary.expectedSha256 = sha
  writeFileSync(cfgFile, JSON.stringify(conf, null, 2) + '\n')
  log.ok('形状门 -> purge.config.json  size ' + before.size + ' -> ' + buf.length + '  sha ' + String(before.sha).slice(0, 12) + '… -> ' + sha.slice(0, 12) + '…')
}

const pkgFile = join(cfg.projectRoot, 'package.json')
const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
const descBefore = pkg.description
pkg.description = String(pkg.description).replace(/适配 Antigravity [\d.]+/, '适配 Antigravity ' + cfg.hostVersion)
if (typeof flags.bump === 'string') pkg.version = flags.bump
writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n')
if (pkg.description !== descBefore || typeof flags.bump === 'string') {
  log.ok('元信息 -> package.json  v' + pkg.version + '  ' + pkg.description)
}

console.log('')
log.info('后续：关闭 Antigravity → node src/cli.mjs ensure --apply → node src/cli.mjs verify')
