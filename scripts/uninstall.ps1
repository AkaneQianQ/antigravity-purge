# Antigravity-Purge — 全量卸载脚本
# 用法: powershell -ExecutionPolicy Bypass -File scripts/uninstall.ps1 [-DryRun]
param([switch]$DryRun)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  foreach ($cand in @((Join-Path $env:ProgramFiles 'nodejs\node.exe'), (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'))) {
    if (Test-Path $cand) { $env:PATH = "$(Split-Path $cand);$env:PATH"; $nodeCmd = Get-Command node -ErrorAction SilentlyContinue; break }
  }
}
if (-not $nodeCmd) {
  Write-Host '  XX  Node.js not found.' -ForegroundColor Red
  exit 1
}

if ($DryRun) {
  Write-Host '== 卸载预览（不修改任何文件）==' -ForegroundColor Cyan
  & node src/cli.mjs uninstall
  exit $LASTEXITCODE
}

Write-Host '== 1. 关闭 Antigravity 与后台服务 ==' -ForegroundColor Cyan
Get-Process Antigravity, language_server -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 2

Write-Host '== 2. 执行全量还原 ==' -ForegroundColor Cyan
& node src/cli.mjs uninstall --apply
if ($LASTEXITCODE -ne 0) {
  Write-Host '卸载存在失败项，请确认 Antigravity 已完全关闭后重试。' -ForegroundColor Red
  exit $LASTEXITCODE
}

Write-Host '== 3. 核验状态 ==' -ForegroundColor Cyan
& node src/cli.mjs status
Write-Host '完成：Antigravity 已还原为官方通道。' -ForegroundColor Green
