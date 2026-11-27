// 凭据同步工具：从 Windows 凭据管理器读取 gemini:antigravity 令牌摘要，--write 同步到 state/probe/session.json
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { loadConfig } from '../src/config.mjs'

const READ_CRED_PS = `
$sig = @"
using System;
using System.Runtime.InteropServices;
public class PurgeCredApi {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags; public uint Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist;
    public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
}
"@
Add-Type -TypeDefinition $sig
$ptr = [IntPtr]::Zero
if (-not [PurgeCredApi]::CredReadW('gemini:antigravity', 1, 0, [ref]$ptr)) { exit 1 }
$cred = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type][PurgeCredApi+CREDENTIAL])
$blob = New-Object byte[] $cred.CredentialBlobSize
[Runtime.InteropServices.Marshal]::Copy($cred.CredentialBlob, $blob, 0, $cred.CredentialBlobSize)
[PurgeCredApi]::CredFree($ptr)
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($blob))
`

function outboundHeaders(sess) {
  const h = { ...(sess.headers || {}) }
  delete h.host
  delete h['content-length']
  delete h['accept-encoding']
  return { ...h, 'content-type': 'application/json', authorization: sess.auth }
}

function describeObject(obj, prefix = '') {
  for (const [k, v] of Object.entries(obj || {})) {
    const keyPath = prefix + k
    if (v && typeof v === 'object') describeObject(v, keyPath + '.')
    else if (typeof v === 'string' && v.length > 24) console.log(keyPath.padEnd(34) + ' len=' + v.length + ' head=' + v.slice(0, 8) + '…')
    else console.log(keyPath.padEnd(34) + ' ' + String(v))
  }
}

const cfg = loadConfig()
let raw = ''
try {
  raw = execFileSync('powershell', ['-NoProfile', '-Command', READ_CRED_PS], { encoding: 'utf8', maxBuffer: 8 << 20 })
} catch {
  console.error('未找到 Windows 凭据 gemini:antigravity，请先打开 Antigravity 并完成登录。')
  process.exit(1)
}

let parsed
try {
  parsed = JSON.parse(raw)
} catch {
  console.error('凭据内容非 JSON 格式，前 120 字节：' + raw.slice(0, 120))
  process.exit(1)
}

describeObject(parsed)

if (process.argv.includes('--write')) {
  const tok = parsed?.token?.access_token
  if (!tok) {
    console.error('凭据中缺少 token.access_token')
    process.exit(2)
  }
  const sessPath = join(cfg.stateDir, 'probe', 'session.json')
  mkdirSync(dirname(sessPath), { recursive: true })
  const sess = existsSync(sessPath) ? JSON.parse(readFileSync(sessPath, 'utf8')) : { headers: {}, body: '{}' }
  sess.auth = 'Bearer ' + tok
  sess.at = Date.now()
  writeFileSync(sessPath, JSON.stringify(sess, null, 2) + '\n')

  const endpoint = String(cfg.divert?.upstream || 'https://daily-cloudcode-pa.googleapis.com').replace(/\/+$/, '')
  const r = await fetch(endpoint + '/v1internal:loadCodeAssist', {
    method: 'POST',
    headers: outboundHeaders(sess),
    body: '{}',
  })
  console.log('已同步至 ' + sessPath + '（len=' + tok.length + '）体检 status=' + r.status + (r.status === 200 ? ' ✓' : ' ✗'))
}
