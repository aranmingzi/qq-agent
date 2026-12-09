# fix-sovits-pth-head.ps1
# 用途：体检并恢复 GPT-SoVITS v4 / v2ProPlus 微调权重被误改成 ZIP 头（50 4b）的版本魔数。
#
# ⚠️ 重要警示（2026-12-08 纠偏）：
#   GPT-SoVITS 官方 process_ckpt.py::my_save2() 故意将前两字节写为版本魔数：
#     - v3 LoRA   : 30 33 ("03")
#     - v4 LoRA   : 30 34 ("04")
#     - v2Pro     : 30 35 ("05")
#     - v2ProPlus : 30 36 ("06")
#   官方加载入口是 process_ckpt.load_sovits_new()（内存还原 PK 再 torch.load）。
#   ★ 绝对不能把 30 34 / 30 36 改成 50 4b！改成 PK 后 get_sovits_version_from_path_fast()
#     会按体积把 72MB v4 LoRA 误判成 v1、把 165MB v2ProPlus 误判成 v2，导致加载崩盘或音色炸毁。
#
# 用法：
#   pwsh -File tools/fix-sovits-pth-head.ps1 -Root "C:\QQAgent\gpt-sovits-models" -WhatIf
#   pwsh -File tools/fix-sovits-pth-head.ps1 -Root "C:\QQAgent\gpt-sovits-models"
param(
  [Parameter(Mandatory = $true)][string[]]$Root,
  [string]$LogPath = "C:\QQAgent\_scratch\sovits-pth-headrestore-log.json",
  [switch]$WhatIf
)

$files = @()
foreach ($r in $Root) {
  if (-not (Test-Path $r)) { Write-Warning "skip missing root: $r"; continue }
  $files += Get-ChildItem $r -Filter *.pth -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notmatch 'pretrained_models|site-packages|uvr5_weights' }
}

$log = @()
foreach ($f in ($files | Sort-Object FullName -Unique)) {
  $fs = [System.IO.File]::OpenRead($f.FullName)
  $head = New-Object byte[] 4
  $n = $fs.Read($head, 0, 4)
  $fs.Close()
  if ($n -lt 4) { continue }
  $hex = ($head | ForEach-Object { $_.ToString('x2') }) -join ' '

  # 仅处理被误改成标准 ZIP 头（50 4b 03 04）的 v4 LoRA / v2ProPlus 文件
  if ($head[0] -ne 0x50 -or $head[1] -ne 0x4B -or $head[2] -ne 0x03 -or $head[3] -ne 0x04) { continue }

  $want = $null
  $mb = [math]::Round($f.Length / 1MB, 1)
  if ($f.FullName -match 'SoVITS_weights_v4|[\\/]v4[\\/]|_l32\.pth$') {
    $want = [byte[]]@(0x30, 0x34)
  } elseif ($f.FullName -match 'SoVITS_weights_v2ProPlus|[\\/]v2ProPlus[\\/]') {
    $want = [byte[]]@(0x30, 0x36)
  } elseif ($f.FullName -match 'SoVITS_weights_v2Pro|[\\/]v2Pro[\\/]') {
    $want = [byte[]]@(0x30, 0x35)
  }
  if ($null -eq $want) { continue }

  $newHex = ('{0:x2} {1:x2} 03 04' -f $want[0], $want[1])
  $log += [pscustomobject]@{ file = $f.FullName; oldhead = $hex; newhead = $newHex; MB = $mb }
  if (-not $WhatIf) {
    $w = [System.IO.File]::Open($f.FullName, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite)
    $w.Seek(0, [System.IO.SeekOrigin]::Begin) | Out-Null
    $w.Write($want, 0, 2)
    $w.Close()
  }
}

if ($log.Count -eq 0) { Write-Host "all SoVITS .pth version headers look valid."; return }
if (-not $WhatIf) {
  New-Item -ItemType Directory -Force -Path (Split-Path $LogPath) | Out-Null
  $log | ConvertTo-Json -Depth 3 | Set-Content $LogPath -Encoding UTF8
  Write-Host ("restored {0} file(s), log: {1}" -f $log.Count, $LogPath)
} else {
  Write-Host ("WhatIf: {0} file(s) need version-header restore" -f $log.Count)
}
$log | Format-Table -AutoSize | Out-String -Width 200 | Write-Host
