@echo off
setlocal
chcp 65001 >nul
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>&1
if errorlevel 1 (
  echo Install Node.js 22 or later from https://nodejs.org/ and try again.
  pause
  exit /b 1
)
node.exe "%~dp0mcp\cli.mjs" install
set "result=%errorlevel%"
echo.
pause
exit /b %result%
