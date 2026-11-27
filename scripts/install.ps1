# Antigravity-Purge — 全新安装 / 重装脚本
# 用法: powershell -ExecutionPolicy Bypass -File scripts/install.ps1 [-DisableAutoUpdate] [-Force]
param(
  [switch]$DisableAutoUpdate,
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

function Step($n, $t) { Write-Host ""; Write-Host "=== [$n/5] $t ===" -ForegroundColor Cyan }
function Ok($m) { Write-Host "  OK  $m" -ForegroundColor Green }
function Warn($m) { Write-Host "  !!  $m" -ForegroundColor Yellow }
function Die($m) { Write-Host "  XX  $m" -ForegroundColor Red; exit 1 }

Write-Host ""
Write-Host "Antigravity-Purge installation" -ForegroundColor White
Write-Host "project: $root"

# ---- 1. preflight
Step 1 'preflight'

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  foreach ($cand in @((Join-Path $env:ProgramFiles 'nodejs\node.exe'), (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'))) {
    if (Test-Path $cand) { $env:PATH = "$(Split-Path $cand);$env:PATH"; $nodeCmd = Get-Command node -ErrorAction SilentlyContinue; break }
  }
}
if (-not $nodeCmd) { Die "Node.js not found. Install Node.js >= 20 (https://nodejs.org) first." }

$nodeV = (& node --version).Trim() -replace '^v', ''
$parts = $nodeV.Split('.')
if ([int]$parts[0] -lt 20) { Die "Node $nodeV is too old. Requires Node >= 20." }
Ok "Node $nodeV"

$cfgPath = Join-Path $root 'purge.config.json'
if (-not (Test-Path $cfgPath)) { Die "missing purge.config.json" }
$cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
function Expand-HomePath([string]$p) {
  if ($p -eq '~') { return $env:USERPROFILE }
  if ($p.StartsWith('~/') -or $p.StartsWith('~\')) { return Join-Path $env:USERPROFILE $p.Substring(2) }
  return $p
}

$agyRoot = Expand-HomePath $cfg.paths.antigravityRoot
$hostExe = Join-Path $agyRoot $cfg.binary.relative
if (-not (Test-Path $hostExe)) { Die "missing $hostExe -- is Antigravity installed?" }

$stampFile = Join-Path $root 'state\purge\applied.json'
if (Test-Path $stampFile) {
  try {
    $metaFiles = Get-ChildItem (Join-Path $root 'state\purge\host-backups\*.json') -ErrorAction SilentlyContinue
    $foreign = $false
    foreach ($mf in $metaFiles) {
      $m = Get-Content $mf.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
      foreach ($mp in ($m.paths | Where-Object { $_ })) {
        if ($mp -like 'C:\Users\*' -and ($mp -notlike "$env:USERPROFILE*")) { $foreign = $true }
      }
    }
    if ($foreign) {
      Warn "detected state/ copied from another machine (old user profile in host-backups)."
      if (-not $Force) {
        Die "Delete the old state\ directory first on a new machine, or re-run with -Force."
      }
    }
  } catch {}
}

$hostVer = 'unknown'
try {
  $pv = (Get-Item (Join-Path $agyRoot 'Antigravity.exe')).VersionInfo.ProductVersion
  if ($pv -match '^(\d+\.\d+\.\d+)') { $hostVer = $matches[1] }
} catch {}
Ok "host version $hostVer"

$sz = (Get-Item $hostExe).Length
$wantSize = [int64]$cfg.binary.expectedSize
if ($wantSize -gt 0 -and $sz -ne $wantSize) {
  Die ("host mismatch: language_server.exe is $sz bytes, config expects $wantSize.`n" +
       "     This machine's Antigravity is $hostVer, not the configured baseline.`n" +
       "     Update purge.config.json (expectedSize/expectedSha256) after re-deriving anchors with scripts\derive-patches.mjs.")
}
$hasPatchBlock = (& node -e "const fs=require('fs');const b=fs.readFileSync(process.argv[1]);const hasMark=b.includes(Buffer.from(process.argv[2],'utf8'))||b.includes(Buffer.from('Core Safety Principles — authoritative over all later sections','utf8'));process.stdout.write(hasMark?'1':'0')" $hostExe $cfg.binary.marker) -eq '1'
if (-not $hasPatchBlock -and $cfg.binary.expectedSha256) {
  $sha = (Get-FileHash -Path $hostExe -Algorithm SHA256).Hash.ToUpperInvariant()
  $wantSha = ([string]$cfg.binary.expectedSha256).ToUpperInvariant()
  if ($sha -ne $wantSha) {
    Die ("host SHA256 mismatch:`n" +
         "     actual  : $sha`n" +
         "     expected: $wantSha`n" +
         "     This build differs from the configured baseline; aborting to avoid corruption.`n" +
         "     Re-derive anchors (node scripts\derive-patches.mjs) and update purge.config.json.")
  }
  Ok "host binary $sz bytes, SHA256 matches baseline ($hostVer)"
} else {
  Ok "host binary $sz bytes (already patched)"
}

$hostTable = Join-Path $root "patches\hosts\$hostVer\binary-patches.json"
if (Test-Path $hostTable) { Ok "patch table patches\hosts\$hostVer" }
else {
  Warn "no patch table for $hostVer -- run: node scripts\derive-patches.mjs   (then re-run install)"
}

$geminiHome = Expand-HomePath $cfg.paths.geminiHome
if (-not (Test-Path $geminiHome)) {
  Warn "$geminiHome not found -- start Antigravity and log in once before using"
} else {
  Ok "$geminiHome present"
}

Write-Host "  closing Antigravity and background services..."
Get-Process Antigravity, language_server -ErrorAction SilentlyContinue | Stop-Process -Force
& node src/cli.mjs divert stop 2>$null | Out-Null
& node src/cli.mjs hud stop 2>$null | Out-Null
Start-Sleep -Seconds 2
Ok "processes closed"

# ---- 2. five layers
Step 2 'install --apply (5 layers)'
& node src/cli.mjs install --apply
if ($LASTEXITCODE -ne 0) { Die "install failed (exit $LASTEXITCODE)" }
Ok 'install done'

if ($DisableAutoUpdate) {
  $upd = Join-Path $agyRoot 'resources\app-update.yml'
  if (Test-Path $upd) {
    $updBak = "$upd.bak-purge"
    if (-not (Test-Path $updBak)) { Copy-Item $upd $updBak -Force }
    $content = Get-Content $upd -Raw -Encoding UTF8
    $patched = $content -replace '(?m)^url:.*$', 'url: http://127.0.0.1:9/purge-disabled'
    [System.IO.File]::WriteAllText($upd, $patched, (New-Object System.Text.UTF8Encoding($false)))
    Ok "auto-update disabled ($upd)"
  } else {
    Warn "app-update.yml not found, skipped -DisableAutoUpdate"
  }
}

# ---- 3. verify
Step 3 'verify (patch anchors + registry + stamp)'
& node src/cli.mjs verify
if ($LASTEXITCODE -ne 0) { Warn "verify exited $LASTEXITCODE" }

# ---- 4. status
Step 4 'status'
& node src/cli.mjs status

# ---- 5. done
Step 5 'done'
Write-Host "  Installation finished." -ForegroundColor Green
Write-Host "  Double-click start-purge.bat to launch Antigravity with Antigravity-Purge." -ForegroundColor Gray
Write-Host "  Closing the start-purge.bat window will stop all services (including node and Antigravity)." -ForegroundColor Gray
Write-Host "  To uninstall completely: powershell -ExecutionPolicy Bypass -File scripts\uninstall.ps1" -ForegroundColor Gray
