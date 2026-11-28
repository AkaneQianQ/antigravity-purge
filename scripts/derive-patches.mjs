// 补丁表漂移勘测器：定位新宿主上的锚点命中率，--emit 生成新宿主 binary-patches.json
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { loadConfig, patchTable } from '../src/config.mjs'
import { equalLength, lineBounds, applyEdits } from '../src/util/bytes.mjs'
import { log } from '../src/log.mjs'

export function collectSentences(buf, table) {
  const edits = []
  for (const p of table.sentencePatches || []) {
    const probe = Buffer.from(p.probe, 'utf8')
    if (!equalLength(p.probe, p.repl)) continue
    let i = 0
    while (true) {
      const k = buf.indexOf(probe, i)
      if (k < 0) break
      edits.push({ from: k, to: k + probe.length, repl: p.repl })
      i = k + 1
    }
  }
  return edits
}

export function collectFixed(buf, table) {
  const edits = []
  let skipped = 0
  for (const p of table.fixedPatches || []) {
    const probe = Buffer.from(p.probe, 'utf8')
    const rl = Buffer.byteLength(p.repl, 'utf8')
    let i = 0
    while (true) {
      const k = buf.indexOf(probe, i)
      if (k < 0) break
      i = k + 1
      if (rl > probe.length) { skipped++; continue }
      edits.push({ from: k, to: k + probe.length, repl: p.repl })
    }
  }
  return { edits, skipped }
}

export function collectLines(buf, table, maxLine) {
  const edits = []
  let skipped = 0
  for (const p of table.linePatches || []) {
    const probe = Buffer.from(p.probe, 'utf8')
    const rl = Buffer.byteLength(p.repl, 'utf8')
    let i = 0
    while (true) {
      const k = buf.indexOf(probe, i)
      if (k < 0) break
      i = k + 1
      const [a, b] = lineBounds(buf, k)
      if (b - a > maxLine) { if (rl > probe.length) { skipped++; continue } edits.push({ from: k, to: k + probe.length, repl: p.repl }) }
      else { if (rl > b - a) { skipped++; continue } edits.push({ from: a, to: b, repl: p.repl }) }
    }
  }
  return { edits, skipped }
}

export function simulate(buf, table, { maxLine = 1400 } = {}) {
  const report = { block: null, sentenceEdits: 0, fixed: 0, fixedSkipped: 0, line: 0, lineSkipped: 0, total: 0 }
  const a = []
  const bs = Buffer.from(table.blockReplacement?.startAnchor || '', 'utf8')
  const be = Buffer.from(table.blockReplacement?.endAnchor || '', 'utf8')
  if (bs.length && be.length) {
    const s = buf.indexOf(bs)
    const e0 = buf.indexOf(be)
    if (s >= 0 && e0 >= s) {
      const end = e0 + be.length
      const span = end - s
      const fit = equalLength(buf.subarray(s, end).toString('utf8'), table.blockReplacement.replacement)
      report.block = { offset: s, span, fit: Boolean(fit) }
      if (fit) a.push({ from: s, to: end, repl: table.blockReplacement.replacement })
    }
  }
  const se = collectSentences(buf, table)
  report.sentenceEdits = se.length
  a.push(...se)
  let cur = applyEdits(buf, a)
  report.total += a.length
  const fx = collectFixed(cur, table)
  cur = applyEdits(cur, fx.edits)
  report.fixed = fx.edits.length; report.fixedSkipped = fx.skipped; report.total += fx.edits.length
  const ln = collectLines(cur, table, maxLine)
  report.line = ln.edits.length; report.lineSkipped = ln.skipped; report.total += ln.edits.length
  return report
}

export function lineFitAcross(buf, probe, repl, maxLine) {
  const pb = Buffer.from(probe, 'utf8')
  const rl = Buffer.byteLength(repl, 'utf8')
  let hit = false, fit = false
  let i = 0
  while (true) {
    const k = buf.indexOf(pb, i)
    if (k < 0) break
    hit = true
    i = k + 1
    const [a, b] = lineBounds(buf, k)
    if (b - a > maxLine ? rl <= pb.length : rl <= b - a) { fit = true; break }
  }
  return { hit, fit }
}

export function shiftFor(buf, table, { maxLine = 1400 } = {}) {
  const out = { sentences: [], fixed: [], lines: [] }
  for (const p of table.sentencePatches || []) {
    const probe = Buffer.from(p.probe, 'utf8')
    const k = buf.indexOf(probe)
    out.sentences.push({ ...p, hit: k >= 0, fit: Boolean(equalLength(p.probe, p.repl)) })
  }
  for (const p of table.fixedPatches || []) {
    const probe = Buffer.from(p.probe, 'utf8')
    const k = buf.indexOf(probe)
    out.fixed.push({ ...p, hit: k >= 0, fit: Buffer.byteLength(p.repl, 'utf8') <= probe.length })
  }
  for (const p of table.linePatches || []) {
    const { hit, fit } = lineFitAcross(buf, p.probe, p.repl, maxLine)
    out.lines.push({ ...p, hit, fit })
  }
  return out
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex').toUpperCase()
}

/** 由「源补丁表 + 新宿主原件」生成可直接落地的新宿主补丁表（含 verifyProbes 与 refit 元数据） */
export function buildHostTable(cfg, buf, table, { sourceVersion = null, now = new Date() } = {}) {
  const report = simulate(buf, table, { maxLine: cfg.binary.maxLine || 1400 })
  const detail = shiftFor(buf, table, { maxLine: cfg.binary.maxLine || 1400 })
  const strip = ({ hit, fit, ...p }) => p
  const sentences = detail.sentences.filter((x) => x.hit && x.fit).map(strip)
  const fixed = detail.fixed.filter((x) => x.hit && x.fit).map(strip)
  const lines = detail.lines.filter((x) => x.hit && x.fit).map(strip)
  const block = report.block?.fit ? table.blockReplacement : null
  const missing = [...detail.sentences, ...detail.fixed, ...detail.lines].filter((x) => !x.hit).map((x) => x.probe)
  const unfit = [...detail.sentences, ...detail.fixed, ...detail.lines].filter((x) => x.hit && !x.fit).map((x) => x.probe)

  // verifyProbes：只保留仍存在于新宿主原件的条目（已被改写的自动剔除并计入 dropped）
  const srcProbes = Array.isArray(table.verifyProbes) ? table.verifyProbes : []
  const verifyProbes = srcProbes.filter((p) => buf.includes(Buffer.from(p, 'utf8')))
  const droppedProbes = srcProbes.length - verifyProbes.length

  const anchors = sentences.length + fixed.length + lines.length
  const hostVersion = cfg.hostVersion
  const note = `Antigravity ${hostVersion} 等长二进制补丁表（${anchors} 处锚点：block ${report.block?.span || 0}B / sentences ${sentences.length} / fixed ${fixed.length} / lines ${lines.length}；${verifyProbes.length} 项 verifyProbes）`

  const asarPath = cfg.asarPath
  const asarBuf = existsSync(asarPath) ? readFileSync(asarPath) : null

  const out = {
    hostVersion,
    note,
    blockReplacement: block,
    sentencePatches: sentences,
    fixedPatches: fixed,
    linePatches: lines,
    missing,
    refit: {
      at: now.toISOString(),
      script: 'scripts/derive-patches.mjs',
      mode: sourceVersion ? 'carry-over' : 'fresh',
      from: sourceVersion || null,
      entries: anchors,
      dropped: missing.length + unfit.length + droppedProbes,
      host: {
        binaryBytes: buf.length,
        binarySha256: sha256(buf),
        asarBytes: asarBuf ? asarBuf.length : null,
        asarSha256: asarBuf ? sha256(asarBuf) : null,
      },
    },
    verifyProbes,
  }
  return { table: out, report, detail, sentences, fixed, lines, missing, unfit, verifyProbes, anchors }
}

/** 写入 patches/hosts/<hostVersion>/binary-patches.json */
export function writeHostTable(cfg, built, { dir = null } = {}) {
  const target = dir || join(cfg.projectRoot, 'patches', 'hosts', cfg.hostVersion)
  mkdirSync(target, { recursive: true })
  const file = join(target, 'binary-patches.json')
  writeFileSync(file, JSON.stringify(built.table, null, 2) + '\n')
  return file
}

const invokedDirectly = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('scripts/derive-patches.mjs')
if (invokedDirectly) {
  const cfg = loadConfig()
  const buf = readFileSync(cfg.binaryPath)
  const table = patchTable(cfg)
  const sourceVersion = table.hostVersion || null
  const built = buildHostTable(cfg, buf, table, { sourceVersion })
  const { report, detail } = built
  const patched = buf.includes(Buffer.from(String(cfg.binary.marker || ''), 'utf8'))
  if (patched) log.warn('宿主 binary 已打补丁 —— 锚点被消耗，0 命中属正常；如需重抽请先 apurge rollback --layer=binary')

  const count = (arr, key) => arr.filter((x) => x[key]).length
  const summary = {
    hostVersion: cfg.hostVersion,
    sourceTable: sourceVersion,
    binary: cfg.binaryPath,
    bytes: buf.length,
    block: report.block,
    sentences: `${count(detail.sentences, 'hit')}/${detail.sentences.length}`,
    fixed: `${count(detail.fixed, 'hit')}/${detail.fixed.length}`,
    lines: `${count(detail.lines, 'hit')}/${detail.lines.length}`,
    verifyProbes: `${built.verifyProbes.length}/${(table.verifyProbes || []).length}`,
    expectedEdits: report.total,
    skipped: report.fixedSkipped + report.lineSkipped,
  }

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ summary, detail, report }, null, 2))
  } else {
    log.info(`host ${summary.hostVersion}（源表 ${sourceVersion || 'n/a'}）  bytes=${summary.bytes}`)
    log.info(`block        : ${report.block ? `span=${report.block.span} fit=${report.block.fit}` : 'anchors missing'}`)
    log.info(`sentences    : ${summary.sentences} hit   edits=${report.sentenceEdits}`)
    log.info(`fixed        : ${summary.fixed} hit   edits=${report.fixed} skipped=${report.fixedSkipped}`)
    log.info(`lines        : ${summary.lines} hit   edits=${report.line} skipped=${report.lineSkipped}`)
    log.info(`verifyProbes : ${summary.verifyProbes} 仍在原件中`)
    log.info(`expected edits: ${report.total}`)
    if (!patched) {
      for (const [kind, arr] of Object.entries(detail)) {
        const miss = arr.filter((x) => !x.hit)
        if (miss.length) log.warn(`${kind} 未命中 ${miss.length} 条：`)
        for (const m of miss) console.log(`    - ${JSON.stringify(m.probe).slice(0, 120)}`)
        const unfit = arr.filter((x) => x.hit && !x.fit)
        if (unfit.length) log.warn(`${kind} 命中但等长不成立 ${unfit.length} 条：`)
        for (const m of unfit) console.log(`    - ${JSON.stringify(m.probe).slice(0, 120)}`)
      }
    }
  }

  if (process.argv.includes('--emit')) {
    const file = writeHostTable(cfg, built)
    log.ok(`emit -> ${file}  (sentences=${built.sentences.length} fixed=${built.fixed.length} lines=${built.lines.length} verifyProbes=${built.verifyProbes.length} missing=${built.missing.length} unfit=${built.unfit.length})`)
  }
}
