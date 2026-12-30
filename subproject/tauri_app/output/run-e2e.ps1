# Launch the Tauri build in an isolated test profile (temp APPDATA) and run test-e2e.mjs.
# Usage: powershell -ExecutionPolicy Bypass -File subproject\tauri_app\output\run-e2e.ps1
param(
  [int]$CdpPort = 9333,
  [int]$ApiPort = 8788,
  [string]$Exe = ""
)
$ErrorActionPreference = 'Stop'
$appDir = Split-Path -Parent $PSScriptRoot
if (-not $Exe) { $Exe = Join-Path $appDir 'src-tauri\target\debug\agenthub.exe' }
$exe = $Exe
if (-not (Test-Path $exe)) { throw "Missing $exe - run cargo build first" }

$testRoot = Join-Path $env:TEMP 'agenthub-tauri-e2e'
if (Test-Path $testRoot) { Remove-Item $testRoot -Recurse -Force }
$dataDir = Join-Path $testRoot 'AgentHub'
$workDir = Join-Path $testRoot 'work'
New-Item -ItemType Directory $dataDir -Force | Out-Null
New-Item -ItemType Directory $workDir -Force | Out-Null

function Write-Utf8NoBom([string]$path, [string]$text) {
  [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
}

$srcCfg = Join-Path $env:APPDATA 'AgentHub\agenthub.json'
$cfgPath = Join-Path $dataDir 'agenthub.json'
if (Test-Path $srcCfg) {
  $cfg = Get-Content $srcCfg -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not $cfg.settings.mobile) { $cfg.settings | Add-Member -NotePropertyName mobile -NotePropertyValue ([pscustomobject]@{}) }
  $cfg.settings.mobile | Add-Member -NotePropertyName service -NotePropertyValue $true -Force
  $cfg.settings.mobile | Add-Member -NotePropertyName port -NotePropertyValue $ApiPort -Force
  $cfg.settings.mobile | Add-Member -NotePropertyName host -NotePropertyValue '127.0.0.1' -Force
  $cfg.settings.mobile | Add-Member -NotePropertyName enabled -NotePropertyValue $false -Force
  # 测试实例要从未最大化开始：不要继承真实实例记住的 windowState
  if ($cfg.settings.PSObject.Properties.Name -contains 'windowState') { $cfg.settings.PSObject.Properties.Remove('windowState') }
  # 测试也不继承上次停在哪一页（view / tab / activeId）：测试从默认的「会话」视图开始
  if ($cfg.settings.PSObject.Properties.Name -contains 'ui') { $cfg.settings.PSObject.Properties.Remove('ui') }
  $cfg.settings.mobile | Add-Member -NotePropertyName authToken -NotePropertyValue 'e2e-token-123' -Force
  Write-Utf8NoBom $cfgPath ($cfg | ConvertTo-Json -Depth 30)
} else {
  $min = @{
    settings = @{ mobile = @{ service = $true; port = $ApiPort; host = '127.0.0.1'; enabled = $false; authToken = 'e2e-token-123' }; activeSupplierId = '' }
    suppliers = @(); notes = @{}; projects = @(); templates = @(); agents = @(); schedules = @()
  } | ConvertTo-Json -Depth 10
  Write-Utf8NoBom $cfgPath $min
}

$env:APPDATA = $testRoot
# WebView2 的浏览器进程按 user-data-dir 复用：两个实例共用同一个目录时，
# 后启动的那个拿不到 CDP 端口。给测试实例单独一个目录。
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $testRoot 'webview'
New-Item -ItemType Directory $env:WEBVIEW2_USER_DATA_FOLDER -Force | Out-Null
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$CdpPort"
# 自测实例要与正式实例并存（单实例插件靠命名 mutex 拦重复启动）
$env:AGENTHUB_ALLOW_MULTIPLE = '1'
$env:API_PORT = "$ApiPort"
$env:CDP_PORT = "$CdpPort"
$env:TEST_DIR = $workDir
$env:API_TOKEN = 'e2e-token-123'

$proc = Start-Process -FilePath $exe -PassThru
Start-Sleep -Seconds 3
$code = 1
try {
  node (Join-Path $PSScriptRoot 'test-e2e.mjs')
  $code = $LASTEXITCODE
} finally {
  if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
}
exit $code
