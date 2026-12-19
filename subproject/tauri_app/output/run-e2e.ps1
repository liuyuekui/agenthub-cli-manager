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
  Write-Utf8NoBom $cfgPath ($cfg | ConvertTo-Json -Depth 30)
} else {
  $min = @{
    settings = @{ mobile = @{ service = $true; port = $ApiPort; host = '127.0.0.1'; enabled = $false }; activeSupplierId = '' }
    suppliers = @(); notes = @{}; projects = @(); templates = @(); agents = @(); schedules = @()
  } | ConvertTo-Json -Depth 10
  Write-Utf8NoBom $cfgPath $min
}

$env:APPDATA = $testRoot
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$CdpPort"
$env:API_PORT = "$ApiPort"
$env:CDP_PORT = "$CdpPort"
$env:TEST_DIR = $workDir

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
