@echo off
chcp 65001 >nul
cd /d "%~dp0subproject\electron_app"

set ELECTRON_DIR=node_modules\electron
set ELECTRON_EXE=%ELECTRON_DIR%\dist\electron.exe

if not exist "%ELECTRON_EXE%" (
  echo.
  echo [AgentHub] 准备 Electron 运行时...
  echo.

  if not exist "%ELECTRON_DIR%\package.json" (
    set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
    call npm install --no-audit --no-fund
  )

  if not exist "%ELECTRON_EXE%" (
    echo [AgentHub] npm 的安装脚本没能把 Electron 拉下来（Node 版本太老时会这样），
    echo            正在手动下载...
    set ELECTRON_VERSION=45.6.1
    set ELECTRON_ZIP=%TEMP%\electron-v%ELECTRON_VERSION%-win32-x64.zip
    powershell -NoProfile -Command "Invoke-WebRequest -Uri 'https://npmmirror.com/mirrors/electron/v%ELECTRON_VERSION%/electron-v%ELECTRON_VERSION%-win32-x64.zip' -OutFile '%ELECTRON_ZIP%'; Expand-Archive -Path '%ELECTRON_ZIP%' -DestinationPath '%ELECTRON_DIR%\dist' -Force"
    del "%ELECTRON_ZIP%" 2>nul
    > "%ELECTRON_DIR%\path.txt" echo|set /p="electron.exe"
  )

  if not exist "%ELECTRON_EXE%" (
    echo.
    echo [AgentHub] Electron 运行时下载失败，请检查网络后重试。
    pause
    exit /b 1
  )
)

echo [AgentHub] 启动中...

rem 顺带保证桌面有快捷方式（可以拖到任务栏，点图标直接启动）
if not exist "%USERPROFILE%\Desktop\AgentHub.lnk" (
  powershell -ExecutionPolicy Bypass -File "%~dp0subproject\electron_app\output\make-shortcut.ps1" >nul 2>&1
)

call npx electron .
