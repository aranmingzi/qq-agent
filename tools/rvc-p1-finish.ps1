# rvc-p1-finish.ps1 —— P1 收尾：等训练结束 → 归位 → 最终 A/B
#
# 用法：
#   pwsh -NoProfile -File tools\rvc-p1-finish.ps1
#   pwsh -NoProfile -File tools\rvc-p1-finish.ps1 -SkipWait      # 训练已停，直接收尾
#
# 做的事（对应 HANDOVER-唱歌链路-P1重训-2026-11-17.md 的第五、六节）：
#   1. 轮询 hutao_rvc2 的训练进程，直到它退出（runner.py 在 total_epoch 后自行退出）
#   2. 校验 rvc-train\exports\hutao_rvc2.pth + .index 是否产出
#   3. 归位：pth 与 index 同名同目录（rvc_inference.py:181 只查同级）
#   4. 跑 tools\rvc-ab-check.py 出最终 A/B，结果写 _probe\ab\ab_rvc2.json
#   5. 打印 6 项判据的通过/失败
#
# 注意：旧 rvc\models\hutao.pth / rvc\indices\hutao.index 全程不动，随时可回滚。

param(
    [switch]$SkipWait,
    [int]$PollSec = 60,
    [string]$Name = "hutao_rvc2"
)

$ErrorActionPreference = "Stop"
$Root = "C:\QQAgent"
Set-Location $Root

$Py  = "E:\SVC Fusion\project\.conda\python.exe"   # 训练用（cu128）
$Py2 = "C:\QQAgent\diffsinger-env\Scripts\python.exe"  # 推理/分析用
$RunDir  = Join-Path $Root "rvc-train\runs\$Name"
$WorkDir = Join-Path $RunDir "exp\workdir"
$ExpDir  = Join-Path $Root "rvc-train\exports"

function Log([string]$m) {
    Write-Host ("[{0}] {1}" -f (Get-Date -Format "HH:mm:ss"), $m)
}

# ── 1. 等训练停 ────────────────────────────────────────────────────────────
if (-not $SkipWait) {
    Log "等待训练进程退出（每 $PollSec 秒查一次；要提前停就建 stop.txt）"
    $sentStop = $false
    while ($true) {
        $procs = Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
                 Where-Object { $_.CommandLine -and $_.CommandLine -match "rvc[./\\]train" -and $_.CommandLine -match [regex]::Escape($Name) }
        if (-not $procs) { break }
        $tail = Get-Content (Join-Path $WorkDir "train.log") -Tail 1 -ErrorAction SilentlyContinue
        Log "训练中: $tail"
        Start-Sleep -Seconds $PollSec
    }
    Log "训练进程已退出"
}

# ── 2. 校验产物 ────────────────────────────────────────────────────────────
$pth = Join-Path $ExpDir "$Name.pth"
$idx = Join-Path $ExpDir "$Name.index"
if (-not (Test-Path $pth) -or -not (Test-Path $idx)) {
    Log "❌ exports 里没有 $Name.pth / $Name.index"
    Log "   可能是 finalize 阶段没跑。手动补："
    Log "   & `"$Py`" -X utf8 tools\rvc-train-local.py --name $Name --stages finalize"
    $models = Get-ChildItem (Join-Path $WorkDir "model_*.pth") -ErrorAction SilentlyContinue
    if ($models) { Log ("   workdir 现有权重: " + (($models | Select-Object -ExpandProperty Name) -join ", ")) }
    exit 1
}
Log ("模型 {0}  {1:N1}MB  {2}" -f $pth, ((Get-Item $pth).Length/1MB), (Get-Item $pth).LastWriteTime)
Log ("索引 {0}  {1:N1}MB" -f $idx, ((Get-Item $idx).Length/1MB))

# ── 3. 归位（同名同目录！rvc_inference.py:181 只查 models\<name>.index）──────
$dstPth = Join-Path $Root "rvc\models\$Name.pth"
$dstIdx = Join-Path $Root "rvc\models\$Name.index"
Copy-Item $pth $dstPth -Force
Copy-Item $idx $dstIdx -Force
Log "归位 → rvc\models\$Name.pth / .index"
# 服务链路（rvc_service.py 的 index_path_for 会查 indices/）
Copy-Item $idx (Join-Path $Root "rvc\indices\$Name.index") -Force
Log "归位 → rvc\indices\$Name.index"

# ── 4. 最终 A/B ────────────────────────────────────────────────────────────
$abJson = Join-Path $Root "_probe\ab\ab_rvc2.json"
Log "跑最终 A/B（60s 干声，index-rate 0.35 / protect 0.5）"
& $Py2 -X utf8 (Join-Path $Root "tools\rvc-ab-check.py") `
    --src (Join-Path $Root "_probe\ab\src60.wav") `
    --model $Name `
    --wav ("old=" + (Join-Path $Root "_probe\ab\old60.wav")) `
    --refs (Join-Path $Root "voice-sets\hutao\refs") `
    --json $abJson
if ($LASTEXITCODE -ne 0) { Log "⚠ A/B 退出码 $LASTEXITCODE（推理可能失败，看上面的日志）" }

# ── 5. 汇总判据 ────────────────────────────────────────────────────────────
if (Test-Path $abJson) {
    $j = Get-Content $abJson -Raw | ConvertFrom-Json
    Log "A/B 结果 → $abJson"
    $j | ConvertTo-Json -Depth 6 | Write-Host
}
Log "完成。确认满意后再改 data\config.json 的 audio.svc.model；不满意就把 model 保持 hutao，新模型不影响线上。"
