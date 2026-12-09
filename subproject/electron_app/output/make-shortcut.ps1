# 在桌面创建 AgentHub 快捷方式（可直接固定到任务栏，点图标即可启动）
# 用法：powershell -ExecutionPolicy Bypass -File make-shortcut.ps1
$ErrorActionPreference = 'Stop'

$app    = Split-Path -Parent $PSScriptRoot          # .../subproject/electron_app
$exe    = Join-Path $app 'node_modules\electron\dist\electron.exe'
$ico    = Join-Path $app 'build\icon.ico'
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk    = Join-Path $desktop 'AgentHub.lnk'

if (-not (Test-Path $exe)) {
    Write-Host "[AgentHub] 找不到 Electron 运行时：$exe" -ForegroundColor Red
    Write-Host "请先在 $app 下执行 npm install" -ForegroundColor Yellow
    exit 1
}

$sh = New-Object -ComObject WScript.Shell
$s  = $sh.CreateShortcut($lnk)
$s.TargetPath       = $exe
$s.Arguments        = '"' + $app + '"'
$s.WorkingDirectory = $app
$s.Description      = 'AgentHub · 多会话 AI CLI 管理器'
$s.WindowStyle      = 1
if (Test-Path $ico) { $s.IconLocation = "$ico,0" }
$s.Save()

Write-Host "[AgentHub] 快捷方式已创建：$lnk" -ForegroundColor Green
Write-Host "把它拖到任务栏固定，之后点图标就能直接启动。"
