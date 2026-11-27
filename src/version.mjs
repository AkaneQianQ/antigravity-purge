// 版本来源：package.json 的 version，读不到时回落常量
import { readFileSync } from 'node:fs'

let v = '1.12.0'
try {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  if (pkg && pkg.version) v = String(pkg.version)
} catch { /* 保底用常量 */ }

export const APURGE_VERSION = v
