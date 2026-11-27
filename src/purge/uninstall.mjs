// apurge uninstall —— 逐层还原与摘除并清戳（默认 dry-run，--apply 才写入）
import { existsSync, rmSync, copyFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { readText, writeText, backup, expand, listBackups } from '../util/fs.mjs'
import { HOOK_NAMES, discoverWorkspaces, resolveHooksDir } from '../layers/hooks.mjs'
import { RULES_HEADER, RULES_OVERRIDES, purgeBody, ruleTargets } from '../layers/rules.mjs'
import { rollbackBinary } from '../layers/binary.mjs'
import { rollbackIde } from '../layers/ide.mjs'
import { clearStamp, readAppliedStamp } from './state.mjs'

function latestBackupFor(cfg, path, tag) {
  const want = basename(path).replace(/[^\w.-]/g, '_')
  return listBackups(cfg.backupDir, tag).find((b) => b.name.endsWith('-' + want)) || null
}

/** 卸载：依次还原 binary / ide / app-update.yml、摘除 rules / hooks 并清戳 */
export function uninstallPurge(cfg, { apply = false, workspaces = null } = {}) {
  const results = []
  const add = (step, path, action, extra = {}) => {
    results.push({ step, path, action, applied: apply && action !== 'keep' && action !== 'skip', ...extra })
    return results[results.length - 1]
  }
  const stampedWs = readAppliedStamp(cfg)?.workspaces || []
  const ws = workspaces || [...new Set([...discoverWorkspaces(cfg), ...stampedWs.filter(existsSync)])]
  let hostRestoreFailed = false

  // 1. binary
  if (!apply) add('binary', cfg.binaryPath, 'restore', { note: '计划：还原原件（内容寻址备份 / 时间戳备份兜底）' })
  else {
    try {
      if (!existsSync(cfg.binaryPath)) add('binary', cfg.binaryPath, 'skip', { note: 'missing' })
      else add('binary', cfg.binaryPath, 'restore', { note: String(rollbackBinary(cfg)) })
    } catch (e) {
      hostRestoreFailed = true
      add('binary', cfg.binaryPath, 'skip', { failed: true, note: 'failed: ' + (e.message || e) })
    }
  }

  // 2. ide
  if (!apply) add('ide', cfg.asarPath, 'restore', { note: '计划：还原官方 app.asar' })
  else {
    try {
      if (!existsSync(cfg.asarPath)) add('ide', cfg.asarPath, 'skip', { note: 'missing' })
      else add('ide', cfg.asarPath, 'restore', { note: String(rollbackIde(cfg)) })
    } catch (e) {
      hostRestoreFailed = true
      add('ide', cfg.asarPath, 'skip', { failed: true, note: 'failed: ' + (e.message || e) })
    }
  }

  // 3. 若曾禁用自动更新，还原 app-update.yml
  const updateYml = join(cfg.antigravityRoot, 'resources', 'app-update.yml')
  const updateBak = updateYml + '.bak-purge'
  if (existsSync(updateBak)) {
    if (apply) {
      try {
        copyFileSync(updateBak, updateYml)
        rmSync(updateBak, { force: true })
        add('update', updateYml, 'restore', { note: 'restored from ' + basename(updateBak) })
      } catch (e) {
        add('update', updateYml, 'skip', { failed: true, note: 'failed: ' + (e.message || e) })
      }
    } else {
      add('update', updateYml, 'restore', { note: '计划：还原 app-update.yml' })
    }
  }

  // 4. rules
  const body = purgeBody(cfg)
  const marker = cfg.rules.markers.geminiMd
  const appended = '\n\n' + marker + '\n' + RULES_HEADER + body + RULES_OVERRIDES
  const headerLine = RULES_HEADER.split('\n')[0]
  for (const t of ruleTargets(cfg, ws)) {
    if (!existsSync(t.path)) { add('rules', t.path, 'skip', { note: 'missing' }); continue }
    let cur = ''
    try { cur = readText(t.path) } catch { add('rules', t.path, 'skip', { note: 'unreadable' }); continue }

    if (t.mode === 'append') {
      if (!cur.includes(marker)) { add('rules', t.path, 'keep', { note: 'no marker' }); continue }
      const at = cur.indexOf(appended)
      const out = at >= 0
        ? cur.slice(0, at) + cur.slice(at + appended.length)
        : cur.slice(0, cur.indexOf(marker)).replace(/\s+$/, '') + '\n'
      if (apply) {
        backup(t.path, cfg.backupDir, 'pre-uninstall')
        writeText(t.path, out)
      }
      add('rules', t.path, 'strip', { note: 'appended-block' })
      continue
    }

    if (t.owned) {
      if (apply) { backup(t.path, cfg.backupDir, 'pre-uninstall'); rmSync(t.path, { force: true }) }
      add('rules', t.path, 'delete')
      continue
    }
    const bak = latestBackupFor(cfg, t.path, 'pre-rules')
    if (bak && !readText(bak.path).includes(headerLine)) {
      if (apply) {
        backup(t.path, cfg.backupDir, 'pre-uninstall')
        writeText(t.path, readText(bak.path))
      }
      add('rules', t.path, 'restore', { note: bak.name })
    } else if (cur === t.text || cur.includes(headerLine)) {
      if (apply) { backup(t.path, cfg.backupDir, 'pre-uninstall'); rmSync(t.path, { force: true }) }
      add('rules', t.path, 'delete', { note: 'no usable pre-rules backup' })
    } else {
      add('rules', t.path, 'keep', { note: 'not ours' })
    }
  }

  // 5. hooks
  const ownKeys = new Set(Object.values(HOOK_NAMES))
  const hookTargets = [...(cfg.hooks.globalRoots || []).map(expand), ...ws.map((w) => join(w, '.agents'))]
  for (const dir of hookTargets) {
    const p = join(dir, 'hooks.json')
    if (!existsSync(p)) { add('hooks', p, 'skip', { note: 'missing' }); continue }
    let raw = null
    try { raw = JSON.parse(readText(p)) } catch { add('hooks', p, 'skip', { note: 'invalid json' }); continue }
    const keys = Object.keys(raw || {}).filter((k) => ownKeys.has(k))
    if (!keys.length) { add('hooks', p, 'keep', { note: 'no purge entries' }); continue }
    for (const k of keys) delete raw[k]
    const rest = Object.keys(raw).length
    if (apply) {
      backup(p, cfg.backupDir, 'pre-uninstall')
      if (rest === 0) rmSync(p, { force: true })
      else writeText(p, JSON.stringify(raw, null, 2))
    }
    add('hooks', p, rest === 0 ? 'delete' : 'strip', { note: keys.join(',') })
  }
  for (const scriptDir of [...new Set([resolveHooksDir(cfg), join(cfg.stateDir, 'hooks')])]) {
    if (existsSync(scriptDir)) {
      if (apply) rmSync(scriptDir, { recursive: true, force: true })
      add('hooks', scriptDir, 'delete', { note: 'deployed scripts' })
    }
  }

  // 6. 清戳（仅当宿主还原未失败时清戳；备份与版本历史保留）
  if (apply && !hostRestoreFailed) clearStamp(cfg)
  add('state', cfg.purgeDir, hostRestoreFailed ? 'keep' : 'delete', {
    note: hostRestoreFailed ? 'binary/ide 还原失败，保留戳以便排查重跑' : 'stamp + settle guard（history/backups 保留）',
  })

  return results
}
