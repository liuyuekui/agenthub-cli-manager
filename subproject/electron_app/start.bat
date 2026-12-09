@echo off
cd /d "%~dp0"
if not exist node_modules\electron\dist\electron.exe (
  echo [AgentHub] 缺少 Electron 运行时，请先执行：npm install
  pause
  exit /b 1
)
call npx electron .
