// language_server.exe 进程与端点探测
import { spawnSync } from 'node:child_process'

export function parseFlag(cmdline, flag) {
  const s = String(cmdline || '')
  const re = new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[= ]"?([^"\\s]*)')
  const m = s.match(re)
  return m ? m[1] : null
}

export function summarizeLs(cmds, divertPort) {
  const entries = cmds.map((c) => {
    const endpoint = parseFlag(c, '--cloud_code_endpoint')
    return {
      endpoint,
      appDataDir: parseFlag(c, '--app_data_dir'),
      viaDivert: !!endpoint && String(endpoint).includes('127.0.0.1:' + divertPort),
    }
  })
  const via = entries.filter((e) => e.viaDivert).length
  const summary = !entries.length ? 'down（没有 language_server 进程）'
    : 'running ×' + entries.length + (via ? '，其中 ' + via + ' 个指向 divert' : '（未指向 divert —— L4 补丁可能已被覆盖）')
  return { count: entries.length, viaDivert: via, entries, summary }
}

export function probeLanguageServers(divertPort) {
  const ps = 'Get-CimInstance Win32_Process -Filter "Name=\'language_server.exe\'" | ForEach-Object { $_.CommandLine }'
  let out = ''
  try {
    const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 25000 })
    out = r.stdout || ''
  } catch { /* 查询失败不伪装成 down */ }
  const cmds = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  if (!cmds.length && !out.trim()) return { count: 0, viaDivert: 0, entries: [], summary: '未探到（进程查询失败）' }
  return summarizeLs(cmds, divertPort)
}
