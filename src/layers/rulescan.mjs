// 注入位磁盘侧审计与可逆摘除外来词包
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readText, writeText, backup, expand } from '../util/fs.mjs'
import { findForeignPacks, classifyRuleBlocks, scanHotWords } from './gemini-retry.mjs'

const RULE_RE = /<RULE\[([^\]]*)\]>([\s\S]*?)<\/RULE\[[^\]]*\]>/g

export function ruleFiles(cfg) {
  const safeExpand = (p) => { try { return p ? expand(String(p)) : null } catch { return null } }
  const out = [
    ...((cfg && cfg.rules && cfg.rules.globalFiles) || []).map(safeExpand),
    cfg && cfg.rules && cfg.rules.skillFile ? safeExpand(cfg.rules.skillFile) : null,
    ...(((cfg && cfg.hooks && cfg.hooks.workspaces) || [])).map((w) => safeExpand(join(w, (cfg.rules && cfg.rules.workspaceRule) || '.agents/rules/00-purge.md'))),
  ].filter(Boolean)
  return [...new Set(out)]
}

export function scanRuleFiles(cfg) {
  const report = []
  for (const p of ruleFiles(cfg)) {
    if (!existsSync(p)) { report.push({ path: p, exists: false }); continue }
    let t = ''
    try { t = readText(p) } catch { report.push({ path: p, exists: true, unreadable: true }); continue }
    const foreign = findForeignPacks(t)
    report.push({
      path: p,
      exists: true,
      bytes: t.length,
      blocks: classifyRuleBlocks(t),
      foreign: foreign.map((f) => ({ name: f.name, bytes: f.text.length })),
      foreignBytes: foreign.reduce((a, f) => a + f.text.length, 0),
      hotWords: scanHotWords(t),
    })
  }
  return report
}

export function disarmRuleFile(path, cfg, { apply = false } = {}) {
  if (!existsSync(path)) return { path, changed: false, removed: 0, reason: '文件不存在' }
  const t = readText(path)
  const packs = findForeignPacks(t)
  if (!packs.length) return { path, changed: false, removed: 0, reason: '无外来词包' }
  let out = t
  const names = []
  for (const p of packs) {
    if (!p.text || !out.includes(p.text)) continue
    names.push(p.name)
    out = out.split(p.text).join('')
  }
  out = out.replace(RULE_RE, (whole, _n, inner) => (String(inner).trim() ? whole : ''))
  out = out.replace(/<user_rules>([\s\S]*?)<\/user_rules>/g, (whole, inner) => (/<RULE\[/.test(inner) ? whole : ''))
  out = out.replace(/\n{4,}/g, '\n\n\n')
  const removed = t.length - out.length
  if (removed <= 0) return { path, changed: false, removed: 0, reason: '无变化' }
  if (!apply) return { path, changed: true, removed, names, preview: true }
  backup(path, cfg.backupDir, 'pre-foreign-disarm')
  writeText(path, out)
  return { path, changed: true, removed, names, applied: true }
}

export function disarmAll(cfg, { apply = false } = {}) {
  return ruleFiles(cfg).map((p) => disarmRuleFile(p, cfg, { apply }))
}
