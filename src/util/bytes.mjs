// 等长字节补丁引擎：替换长度 <= 原文并以空格补齐，保证文件总长与边界不变
const SPACE = 0x20

export function equalLength(find, repl) {
  const f = Buffer.from(find, 'utf8')
  const r = Buffer.from(repl, 'utf8')
  if (r.length > f.length) return null
  return Buffer.concat([r, Buffer.alloc(f.length - r.length, SPACE)])
}

export function lineBounds(buf, at) {
  let a = at
  while (a > 0 && buf[a - 1] !== 0x0a) a--
  let b = at
  while (b < buf.length && buf[b] !== 0x0a) b++
  return [a, b]
}

export function collectEdits(buf, entries, { mode = 'substring', maxLineUnwrapped = 1400 } = {}) {
  const edits = []
  let skipped = 0
  for (const e of entries) {
    const probe = Buffer.from(e.probe, 'utf8')
    const repl = e.repl
    const rl = Buffer.byteLength(repl, 'utf8')
    let i = 0
    while (true) {
      const k = buf.indexOf(probe, i)
      if (k < 0) break
      i = k + 1
      if (mode === 'line') {
        const [a, b] = lineBounds(buf, k)
        if (b - a > maxLineUnwrapped) {
          if (rl > probe.length) { skipped++; continue }
          edits.push({ from: k, to: k + probe.length, repl })
        } else {
          if (rl > b - a) { skipped++; continue }
          edits.push({ from: a, to: b, repl })
        }
      } else {
        if (rl > probe.length) { skipped++; continue }
        edits.push({ from: k, to: k + probe.length, repl })
      }
    }
  }
  return { edits, applied: edits.length, skipped }
}

export function applyEdits(buf, edits) {
  const out = Buffer.from(buf)
  for (const e of edits) {
    const r = Buffer.from(e.repl, 'utf8')
    Buffer.concat([r, Buffer.alloc(e.to - e.from - r.length, SPACE)]).copy(out, e.from)
  }
  return out
}

export function diffRanges(a, b) {
  if (a.length !== b.length) return { sameLength: false, ranges: [], bytes: 0, span: null }
  const ranges = []
  let i = 0
  while (i < a.length) {
    if (a[i] !== b[i]) {
      const s = i
      while (i < a.length && a[i] !== b[i]) i++
      ranges.push([s, i])
    } else i++
  }
  const bytes = ranges.reduce((n, [s, e]) => n + (e - s), 0)
  return { sameLength: true, ranges, bytes, span: ranges.length ? [ranges[0][0], ranges[ranges.length - 1][1]] : null }
}

export function countOccurrences(buf, needle) {
  const b = Buffer.from(needle, 'utf8')
  let i = 0, n = 0
  while (true) { const k = buf.indexOf(b, i); if (k < 0) break; n++; i = k + 1 }
  return n
}
