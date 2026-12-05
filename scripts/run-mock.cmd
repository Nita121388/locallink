@echo off
REM LocalLink mock demo launcher (double-click friendly). Pass-through args: --no-agent --port 8200 --fresh --no-open
setlocal
cd /d "%~dp0.."
where node >nul 2>nul
if errorlevel 1 (
  echo [mock] Node.js not found in PATH. Install Node 22 first.
  pause
  exit /b 1
)
node "scripts\run-mock.mjs" %*
if errorlevel 1 (
  echo.
  echo [mock] exited with error, see messages above.
  pause
)
endlocal
