# 重启 AgentHub 并换上新的 release 二进制。
#
# ⚠️ 会停掉**所有** agenthub 进程 —— 正在 AgentHub 里跑的 CLI 会话（包括
#    Claude Code 自己）会跟着断掉。想安全替换二进制的话，用法是：
#      1. 先把新二进制拷成 agenthub.new.exe（放在 exe 旁边）
#      2. 用**脱离进程**启动本脚本（否则脚本会跟着会话一起被杀）：
#         $cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<此脚本路径>"'
#         Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$cmd}
#      3. 脚本会自己完成：停旧实例 → 替换 → 启动新实例
#
# 流程：
#   1. 等旧实例退出（会话宿主被停掉后，PTY 会话也就结束了）
#   2. agenthub.new.exe → agenthub.exe
#   3. 启动新实例
#   4. 把结果写进 restart.log

$ErrorActionPreference = 'Continue'
$target = Join-Path $PSScriptRoot '..\src-tauri\target\release'
$exe = Join-Path $target 'agenthub.exe'
$new = Join-Path $target 'agenthub.new.exe'
$log = Join-Path $target 'restart.log'

function Say([string]$m) {
  $line = "[$(Get-Date -Format 'HH:mm:ss')] $m"
  Add-Content -Path $log -Value $line -Encoding UTF8
}

Set-Content -Path $log -Value "" -Encoding UTF8
Say "重启脚本启动"

# 1. 停掉所有旧实例（按名字，不按 PID —— 免得误伤刚起来的新实例）
$old = Get-Process agenthub -ErrorAction SilentlyContinue
if ($old) {
  Say "停止旧实例: $($old.Id -join ', ')"
  $old | Stop-Process -Force -ErrorAction SilentlyContinue
}
# 等 exe 句柄释放（Windows 上文件被占用时无法覆盖）
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $fs = [System.IO.File]::Open($exe, 'Open', 'ReadWrite', 'None')
    $fs.Close()
    break
  } catch {
    if ($i -eq 39) { Say "旧 exe 一直占着，跳过替换（直接启动现有版本）" }
  }
}

# 2. 替换二进制
if (Test-Path $new) {
  try {
    Copy-Item $new $exe -Force
    Say "已替换二进制: $([math]::Round((Get-Item $exe).Length/1MB,2)) MB"
    Remove-Item $new -Force -ErrorAction SilentlyContinue
  } catch {
    Say "替换失败: $($_.Exception.Message)"
  }
} else {
  Say "没有待替换的新二进制"
}

# 3. 启动新实例
$p = Start-Process -FilePath $exe -PassThru
Say "已启动新实例 PID=$($p.Id)"
Start-Sleep -Seconds 4
$alive = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
if ($alive) {
  Say "新实例运行中, 内存=$([math]::Round($alive.WorkingSet64/1MB,1)) MB"
} else {
  Say "新实例启动失败（退出码 $($p.ExitCode)）"
  $cfg = Join-Path $env:APPDATA 'AgentHub\agenthub.log'
  if (Test-Path $cfg) { Say "--- agenthub.log 末尾 ---"; Add-Content -Path $log -Value (Get-Content $cfg -Tail 12) -Encoding UTF8 }
}
Say "完成"
