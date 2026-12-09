# 用 WMI 在外部创建进程：不会成为 DSH 后台 job 的子进程，job_kill 不会连坐
# PYTHONIOENCODING 必须在 cmd 行里 set：WMI Create 不继承本进程的环境变量，
# 不设的话控制台按 gbk 输出，中文文本/中文路径都会让 /tts、set_*_weights 直接 400。
$ErrorActionPreference = 'Stop'
$dir = 'C:\QQAgent\gpt-sovits-app\GPT-SoVITS-v2pro-20250604'
$py = Join-Path $dir 'runtime\python.exe'
$logDir = 'C:\QQAgent\cache'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

if (-not (Test-Path $py)) { throw "找不到 python: $py" }
if (-not (Test-Path (Join-Path $dir 'api_v2.py'))) { throw "找不到 api_v2.py: $dir" }

# 4GB 显存防碎片：限制 block 分裂大小，减少 WDDM 换页导致的 c10.dll 崩溃
$alloc = 'max_split_size_mb:128,garbage_collection_threshold:0.8'
$cmd = 'cmd.exe /c "set PYTHONIOENCODING=utf-8&& set PYTHONUNBUFFERED=1&& set PYTORCH_CUDA_ALLOC_CONF=' + $alloc + '&& "' + $py + '" api_v2.py -a 127.0.0.1 -p 9880 -c GPT_SoVITS/configs/tts_infer.yaml >> ' + $logDir + '\gsv-out.log 2>> ' + $logDir + '\gsv-err.log"'
$r = ([wmiclass]'Win32_Process').Create($cmd, $dir, $null)
"pid=$($r.ProcessId) rc=$($r.ReturnValue)"
if ($r.ReturnValue -ne 0) { throw "WMI Create 失败 rc=$($r.ReturnValue)" }
