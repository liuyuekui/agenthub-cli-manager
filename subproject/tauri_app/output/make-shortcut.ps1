# 在桌面创建 AgentHub 快捷方式（可直接固定到任务栏，点图标即可启动）
# 用法：powershell -ExecutionPolicy Bypass -File make-shortcut.ps1
$ErrorActionPreference = 'Stop'

$app    = Split-Path -Parent $PSScriptRoot          # .../subproject/tauri_app
$exe    = Join-Path $app 'src-tauri\target\release\agenthub.exe'
$ico    = Join-Path $app 'src-tauri\icons\icon.ico'
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk    = Join-Path $desktop 'AgentHub.lnk'

if (-not (Test-Path $exe)) {
    Write-Host "[AgentHub] 还没编译出可执行文件：$exe" -ForegroundColor Yellow
    Write-Host "请先在 $app\src-tauri 下执行：cargo build --release" -ForegroundColor Yellow
    exit 1
}

$sh = New-Object -ComObject WScript.Shell
$s  = $sh.CreateShortcut($lnk)
$s.TargetPath       = $exe
$s.Arguments        = ''
$s.WorkingDirectory = Split-Path -Parent $exe
$s.Description      = 'AgentHub · 多会话 AI CLI 管理器（Tauri / Rust）'
$s.WindowStyle      = 1
if (Test-Path $ico) { $s.IconLocation = "$ico,0" }
$s.Save()

Write-Host "[AgentHub] 快捷方式已创建：$lnk" -ForegroundColor Green
Write-Host "把它拖到任务栏固定，之后点图标就能直接启动。"
