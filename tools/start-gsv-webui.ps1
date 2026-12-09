# 启动 GPT-SoVITS WebUI（webui.py）——「训练入口」
#
# ★ 日常请用设置页的「GPT-SoVITS 训练入口」或
#   `node -e "import('./src/gsv-training.js').then(m=>m.startTraining({log:console.log}))"`
#   本脚本是离线兜底：Start-Process 起的 pythonw 仍挂在调用的 powershell 下，
#   那个 shell 一被杀（窗口关掉 / 任务管理器结束），webui 会跟着走。
#   src/gsv-training.js 用的是 detached spawn，脱离进程树，才真的常驻。
#
#   端口分布（config.py 定死，webui.py 无 argparse）：
#     9874  主面板（训练/推理）
#     9873  UVR5 人声分离
#     9872  TTS 推理子面板
#     9871  字幕打轴 subfix
#
# 与 tools/start-gsv.ps1 的区别：那个起 api_v2.py(:9880) 给 QQ Agent 说话用，
# 这个起 webui.py(:9874) 给人手动训练用，两者可同时跑（显存紧张时先停一个）。
#
# 进程脱离：pythonw.exe（无控制台窗口）+ Start-Process 重定向日志。
#   ★ 别用 WMI + cmd.exe：cmd 会继承调用方控制台，父 shell 一退出就收到
#     CTRL_CLOSE_EVENT，实测日志尾部出现 ^C、端口立刻掉。pythonw 没有控制台，
#     不受这条影响。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\start-gsv-webui.ps1
#   powershell ... -File tools\start-gsv-webui.ps1 -Stop
param(
    [switch]$Stop,
    [int]$WaitSeconds = 120
)
$ErrorActionPreference = 'Stop'

$root   = Split-Path -Parent $PSScriptRoot
$dir    = Join-Path $root 'gpt-sovits-app\GPT-SoVITS-v2pro-20250604'
$py     = Join-Path $dir 'runtime\pythonw.exe'
$pyCon  = Join-Path $dir 'runtime\python.exe'
$logDir = Join-Path $root 'cache'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$outLog  = Join-Path $logDir 'gsv-webui-out.log'
$errLog  = Join-Path $logDir 'gsv-webui-err.log'
$pidFile = Join-Path $root 'voice-state\gsv-webui.pid'

# 端口以 config.py 的 webui_port_main 为准（webui.py 里 launch() 直接用它）
$port = 9874
$cfg = Join-Path $dir 'config.py'
if (Test-Path -LiteralPath $cfg) {
    $m = [regex]::Match((Get-Content -LiteralPath $cfg -Raw -Encoding UTF8), '(?m)^webui_port_main\s*=\s*(\d+)')
    if ($m.Success) { $port = [int]$m.Groups[1].Value }
}
$url = "http://127.0.0.1:$port"

function Test-Port([int]$p) {
    try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $p); $c.Close(); return $true } catch { return $false }
}

function Stop-Webui {
    $killed = 0
    try {
        Get-CimInstance Win32_Process -Filter "Name='pythonw.exe' OR Name='python.exe'" -ErrorAction Stop |
            Where-Object { $_.CommandLine -like '*webui.py*' } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $killed++ }
    } catch { }
    if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue }
    "stopped $killed webui process(es)"
}

if ($Stop) { Stop-Webui; exit 0 }

if (-not (Test-Path -LiteralPath $py))    { throw "找不到 pythonw.exe: $py" }
if (-not (Test-Path -LiteralPath $pyCon)) { throw "找不到 python.exe: $pyCon" }
if (-not (Test-Path -LiteralPath (Join-Path $dir 'webui.py'))) { throw "找不到 webui.py: $dir" }

if (Test-Port $port) { "already listening on $url (skip)"; exit 0 }

# 环境变量由 Start-Process 的子进程继承 —— 设的就是 pythonw 的环境。
# PYTHONIOENCODING=utf-8 是硬要求：gbk 控制台 + 中文路径会让训练页直接 400。
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUNBUFFERED = '1'
$env:PYTHONUTF8 = '1'
$env:GRADIO_ANALYTICS_ENABLED = 'False'
$env:PYTORCH_CUDA_ALLOC_CONF = 'max_split_size_mb:128,garbage_collection_threshold:0.8'
$env:no_proxy = 'localhost, 127.0.0.1, ::1'

$proc = Start-Process -FilePath $py `
    -ArgumentList @('-X', 'utf8', 'webui.py') `
    -WorkingDirectory $dir `
    -RedirectStandardOutput $outLog `
    -RedirectStandardError  $errLog `
    -WindowStyle Hidden -PassThru

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $pidFile) | Out-Null
Set-Content -LiteralPath $pidFile -Value $proc.Id -Encoding ASCII
"pid=$($proc.Id) port=$port"

for ($i = 0; $i -lt ($WaitSeconds * 2); $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Port $port) {
        "listening $url"
        "  日志: $outLog"
        "  错误: $errLog"
        "  停止: powershell -NoProfile -ExecutionPolicy Bypass -File tools\start-gsv-webui.ps1 -Stop"
        exit 0
    }
    if ($proc.HasExited) {
        "webui 进程已退出 (exit=$($proc.ExitCode))，看 $errLog"
        Get-Content -LiteralPath $errLog -Tail 20 -ErrorAction SilentlyContinue
        exit 1
    }
}
"timeout ${WaitSeconds}s，端口 $port 仍未监听，看 $errLog"
exit 1
