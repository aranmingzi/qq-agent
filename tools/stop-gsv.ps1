# [QQagent] 停 GPT-SoVITS（api_v2.py），用于把 4GB 显卡让给 Seed-VC 一次性进程
$ErrorActionPreference = 'SilentlyContinue'
$p = Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -like '*api_v2.py*' }
foreach ($x in $p) { Stop-Process -Id $x.ProcessId -Force -ErrorAction SilentlyContinue; "killed $($x.ProcessId)" }
Start-Sleep -Milliseconds 800
(Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -like '*api_v2.py*' } | Measure-Object).Count
