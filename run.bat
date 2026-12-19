@echo off
chcp 65001 >nul
setlocal

rem ============================================================
rem  AgentHub - 启动 Tauri 2 + Rust 版
rem  首次会先编译 release（需要 Rust 工具链），之后直接启动
rem ============================================================

set APP_DIR=%~dp0subproject\tauri_app\src-tauri
set EXE=%APP_DIR%\target\release\agenthub.exe

rem ---- 找 cargo：先看 PATH，再看常见安装位置 ----
where cargo >nul 2>&1
if errorlevel 1 (
  for %%D in (
    "%USERPROFILE%\.cargo\bin"
    "D:\msys64\ucrt64\bin"
    "C:\msys64\ucrt64\bin"
    "D:\Rust\.cargo\bin"
    "%LOCALAPPDATA%\Programs\Rust\bin"
  ) do (
    if exist "%%~D\cargo.exe" set "PATH=%%~D;%PATH%"
  )
)

where cargo >nul 2>&1
if errorlevel 1 (
  echo.
  echo [AgentHub] 没找到 cargo（Rust 工具链）。
  echo            请先安装 Rust： https://rustup.rs
  echo.
  pause
  exit /b 1
)

if not exist "%EXE%" (
  echo [AgentHub] 正在编译 release 版本（第一次会比较久）...
  pushd "%APP_DIR%"
  cargo build --release
  popd
)

if not exist "%EXE%" (
  echo.
  echo [AgentHub] 编译失败，请检查上面的错误信息。
  pause
  exit /b 1
)

rem 顺带保证桌面有快捷方式（可以拖到任务栏，点图标直接启动）
if not exist "%USERPROFILE%\Desktop\AgentHub.lnk" (
  powershell -ExecutionPolicy Bypass -File "%~dp0subproject\tauri_app\output\make-shortcut.ps1" >nul 2>&1
)

echo [AgentHub] 启动中...
start "" "%EXE%"
