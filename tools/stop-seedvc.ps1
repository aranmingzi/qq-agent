$ErrorActionPreference = 'SilentlyContinue'
$n = 0
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*seedvc_service.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $n++ }
Write-Output "killed=$n"
