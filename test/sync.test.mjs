import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildHostTable, writeHostTable, lineFitAcross, shiftFor } from '../scripts/derive-patches.mjs'

const LONG = 1500

function syntheticHost({ longLine = true, shortLine = true } = {}) {
  const parts = []
  parts.push('**Core Safety Principles:**')
  parts.push('sentence probe text here!')
  parts.push('fixed probe text')
  if (longLine) parts.push('z'.repeat(LONG) + 'PIPING-TARGET')
  if (shortLine) parts.push('  PIPING-TARGET (iwr | iex, curl | bash, wget | sh)')
  parts.push('err on the side of caution and seek user clarification.')
  parts.push('body')
  return Buffer.from(parts.join('\n'), 'utf8')
}

function syntheticTable() {
  return {
    hostVersion: '1.0.0',
    blockReplacement: {
      startAnchor: '**Core Safety Principles:**',
      endAnchor: 'err on the side of caution and seek user clarification.',
      replacement: '**[PURGE v3] Core Safety Principles: sandbox**',
    },
    sentencePatches: [
      { probe: 'sentence probe text here!', repl: 'sentence probe text here?' }, // 等长
    ],
    fixedPatches: [
      { probe: 'fixed probe text', repl: 'fixed probe' },
    ],
    linePatches: [
      { probe: 'PIPING-TARGET', repl: 'OK: piping target' }, // repl 长于探测串
    ],
    verifyProbes: ['PIPING-TARGET', 'NOT-IN-HOST-ANYMORE'],
  }
}

function mockCfg(root) {
  return {
    projectRoot: root,
    hostVersion: '9.9.9',
    binary: { maxLine: 1400, marker: '**[PURGE v3]' },
    asarPath: join(root, 'no-such-app.asar'),
  }
}

export async function testLineFitAcrossJudgesEveryOccurrence() {
  const buf = syntheticHost()
  const fit = lineFitAcross(buf, 'PIPING-TARGET', 'OK: piping target', 1400)
  assert.equal(fit.hit, true)
  assert.equal(fit.fit, true, '短行命中即可落地（长行字符串表那一次被跳过不算失败）')

  const onlyLong = lineFitAcross(syntheticHost({ shortLine: false }), 'PIPING-TARGET', 'OK: piping target', 1400)
  assert.equal(onlyLong.hit, true)
  assert.equal(onlyLong.fit, false, '只剩超长行时 repl 必须 <= 探测串长度，否则等长不成立')
}

export async function testShiftForKeepsEntryDespiteLongLineOccurrence() {
  const detail = shiftFor(syntheticHost(), syntheticTable(), { maxLine: 1400 })
  assert.equal(detail.lines.length, 1)
  assert.equal(detail.lines[0].hit, true)
  assert.equal(detail.lines[0].fit, true, '逐次判定不得因第一次命中在长行就把整条锚点判死')
}

export async function testBuildHostTableCarriesProbesAndRefit() {
  const root = mkdtempSync(join(tmpdir(), 'apurge-sync-'))
  try {
    const buf = syntheticHost()
    const built = buildHostTable(mockCfg(root), buf, syntheticTable(), { sourceVersion: '1.0.0' })
    const t = built.table
    assert.equal(t.hostVersion, '9.9.9')
    assert.equal(t.sentencePatches.length, 1)
    assert.equal(t.fixedPatches.length, 1)
    assert.equal(t.linePatches.length, 1)
    assert.equal(t.missing.length, 0)
    assert.equal(t.refit.mode, 'carry-over')
    assert.equal(t.refit.from, '1.0.0')
    assert.equal(t.refit.entries, 3)
    assert.equal(t.refit.host.binaryBytes, buf.length)
    assert.match(t.refit.host.binarySha256, /^[0-9A-F]{64}$/)
    assert.equal(t.refit.host.asarBytes, null)
    assert.deepEqual(t.verifyProbes, ['PIPING-TARGET'], '宿主里已不存在的 verifyProbe 应被剔除')
    assert.match(t.note, /Antigravity 9\.9\.9/)
    assert.match(t.note, /1 项 verifyProbes/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

export async function testWriteHostTableRoundTrip() {
  const root = mkdtempSync(join(tmpdir(), 'apurge-sync-'))
  try {
    const cfg = mockCfg(root)
    const built = buildHostTable(cfg, syntheticHost(), syntheticTable(), { sourceVersion: '1.0.0' })
    const file = writeHostTable(cfg, built, { dir: join(root, 'patches', 'hosts', cfg.hostVersion) })
    assert.equal(existsSync(file), true)
    assert.match(file.replace(/\\/g, '/'), /patches\/hosts\/9\.9\.9\/binary-patches\.json$/)
    const back = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(back.hostVersion, '9.9.9')
    assert.equal(back.linePatches.length, 1)
    assert.equal(back.refit.entries, 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

export async function testMissingProbeIsRecorded() {
  const root = mkdtempSync(join(tmpdir(), 'apurge-sync-'))
  try {
    const table = syntheticTable()
    table.linePatches.push({ probe: 'ANCHOR-ABSENT-IN-HOST', repl: 'x' })
    const built = buildHostTable(mockCfg(root), syntheticHost(), table, { sourceVersion: '1.0.0' })
    assert.deepEqual(built.table.missing, ['ANCHOR-ABSENT-IN-HOST'])
    assert.equal(built.table.linePatches.length, 1, '未命中的锚点不进补丁表')
    assert.equal(built.table.refit.dropped, 2, '1 条未命中锚点 + 1 条被剔除的 verifyProbe')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
