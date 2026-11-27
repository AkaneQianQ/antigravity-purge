@echo off
setlocal EnableExtensions
rem ===================================================================
rem  Antigravity-Purge launcher  (double-click to start)
rem  Foreground mode: keep this window open while using Antigravity.
rem  Closing this window or pressing Ctrl+C stops ALL services
rem  (divert proxy, HUD control plane, HUD watcher, node, Antigravity).
rem
rem  ASCII-only file for Chinese Windows (CP936) compatibility.
rem ===================================================================
cd /d "%~dp0"
chcp 65001 >nul 2>&1

rem Prevent Electron from running as plain node if inherited
set "ELECTRON_RUN_AS_NODE="

set "NODE="
where node >nul 2>&1 && set "NODE=node"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE (
  echo.
  echo   [x] Node.js not found in PATH or "%ProgramFiles%\nodejs".
  echo       Please install Node.js ^>= 20 from https://nodejs.org
  echo.
  pause
  exit /b 1
)

if not exist "%~dp0src\cli.mjs" (
  echo.
  echo   [x] src\cli.mjs not found - run this from the project folder.
  echo.
  pause
  exit /b 1
)

echo.
echo   ================================================
echo    Antigravity-Purge launcher (foreground)
echo   ================================================
echo    project : %~dp0
echo    node    : %NODE%
echo.

"%NODE%" "%~dp0src\cli.mjs" up
set "EC=%ERRORLEVEL%"
if not "%EC%"=="0" (
  echo.
  echo   [x] Launcher exited with code %EC%.
  echo.
  pause
)
endlocal
