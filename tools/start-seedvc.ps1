# [QQagent] 起 Seed-VC 服务（127.0.0.1:3213），WMI 起进程，不连坐 DSH job
$ErrorActionPreference = 'Stop'
$root = 'C:\QQAgent'
$app = Join-Path $root 'seed-vc-app'
$py = Join-Path $app 'venv\Scripts\python.exe'
$svc = Join-Path $root 'seed-vc\seedvc_service.py'
$logDir = Join-Path $root 'cache'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$out = Join-Path $logDir 'seedvc-out.log'
$err = Join-Path $logDir 'seedvc-err.log'

Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*seedvc_service.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$cmd = 'cmd.exe /c "set PYTHONIOENCODING=utf-8&& set PYTHONUNBUFFERED=1&& set HF_ENDPOINT=https://hf-mirror.com&& set HF_HUB_OFFLINE=1&& set TRANSFORMERS_OFFLINE=1&& "' + $py + '" -X utf8 "' + $svc + '" --host 127.0.0.1 --port 3213 --no-preload >> "' + $out + '" 2>> "' + $err + '""'
$p = ([wmiclass]'Win32_Process').Create($cmd, $app, $null)
Write-Output ("pid=" + $p.ProcessId + " rc=" + $p.ReturnValue)
