// 密钥解析：环境变量优先，其次读取 ~/.credentials.yaml 的 refs 段
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function resolveKey(cfg, ref) {
  if (!ref) return null
  if (process.env[ref]) return process.env[ref]
  const f = join(cfg?.paths?.credentialsFile || homedir(), '.credentials.yaml')
  if (!existsSync(f)) return null
  const text = readFileSync(f, 'utf8')
  const m = text.match(new RegExp('^\\s*' + ref + ':\\s*(\\S+)\\s*$', 'm'))
  return m ? m[1] : null
}
