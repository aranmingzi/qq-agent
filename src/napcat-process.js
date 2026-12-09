import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { readConfiguredPorts } from './napcat-onebot-config.js';
import { scanNative, scanNativeSync, killNative, killNativeSync } from './napcat-scan-native.js';

function psQuote(value) {
  return String(value || '').replace(/'/g, "''");
}

function parseUninstallExecutable(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  const quoted = /^"([^"]+\.exe)(?:"|\s|$)/i.exec(value);
  const plain = /^([^\s]+\.exe)(?:\s|$)/i.exec(value);
  return quoted?.[1] || plain?.[1] || '';
}

/**
 * 定位本机 QQ.exe。注册表优先，常见安装目录兜底；全过程不创建控制台窗口。
 *
 * explicitPath（配置里的 snowluma.qqPath）一旦填了，就**只认它**：
 * 找不到返回空串，绝不回落到注册表。回落会把"第二份 QQ 的路径写错了"变成
 * "静默注入到第一份安装"——注入成功、账号登错、还和电脑版 QQ 抢同一个客户端，
 * 是排查成本最高的一类故障。
 */
export function qqExecutableCandidates() {
  if (process.platform !== 'win32') return [];
  const candidates = [];
  const addCandidate = (value) => {
    if (!value) return;
    const resolved = path.resolve(String(value));
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  const uninstallKeys = [
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ'
  ];
  for (const key of uninstallKeys) {
    const result = spawnSync('reg.exe', ['query', key, '/v', 'UninstallString'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    });
    if (result.status !== 0 || !result.stdout) continue;
    const match = /UninstallString\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/im.exec(String(result.stdout));
    const executable = parseUninstallExecutable(match?.[1]);
    if (executable) addCandidate(path.join(path.dirname(executable), 'QQ.exe'));
  }

  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || '';
  addCandidate(path.join(programFiles, 'Tencent', 'QQNT', 'QQ.exe'));
  addCandidate(path.join(programFilesX86, 'Tencent', 'QQNT', 'QQ.exe'));
  if (localAppData) {
    addCandidate(path.join(localAppData, 'Programs', 'Tencent', 'QQNT', 'QQ.exe'));
    addCandidate(path.join(localAppData, 'Tencent', 'QQNT', 'QQ.exe'));
  }
  return candidates;
}

/**
 * 本机真正存在的所有 QQ.exe（realpath 展开后的长路径，已去重）。
 *
 * 预检要靠它回答："除了正在跑的这一份，本机到底还有没有别的 QQ？"
 * 用户说"我用的是另一份安装"时，要么那一份确实在（把路径填进 qqPath 就行），
 * 要么本机根本没有 —— 那就得先复制/安装第二份。这条清单让提示能从
 * "与协议端用的是同一份安装"变成"本机只有 X 这一份，别的没找到"。
 * extraPaths 并入"正在跑的进程自己报出来的 exe 路径"：进程看到的路径最可信。
 */
export function listQQInstalls(extraPaths = []) {
  if (process.platform !== 'win32') return [];
  const out = [];
  const seen = new Set();
  const push = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return;
    let real = path.resolve(raw);
    let ok = false;
    try {
      // junction / 8.3 短名在这里展开，同一份安装的两种写法只留一条
      real = fs.realpathSync.native(real);
      ok = fs.statSync(real).isFile();
    } catch {
      ok = false;
    }
    const key = real.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (ok) out.push(real);
  };
  for (const candidate of qqExecutableCandidates()) push(candidate);
  for (const extra of Array.isArray(extraPaths) ? extraPaths : []) push(extra);
  return out;
}

export function findQQExecutable(explicitPath = '') {
  if (process.platform !== 'win32') return '';
  const explicit = String(explicitPath || '').trim();
  if (explicit) {
    try {
      const resolved = path.resolve(explicit);
      return fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? resolved : '';
    } catch {
      return '';
    }
  }
  return qqExecutableCandidates().find((candidate) => {
    try { return fs.existsSync(candidate); } catch { return false; }
  }) || '';
}

/**
 * 生成进程定位/结束脚本。
 *
 * 两条判据 **都无条件执行**（旧版是"前面没找到才扫端口"，一条空壳 PID 就能把扫描顶掉）：
 *   ① 进程名 + 路径：NapCatWinBootMain.exe（引导器，注入完通常就退了，不能只靠它）
 *   ② 监听端口 → owner：NapCat 是注入进 QQ.exe 的，真正承载网关的进程只能靠端口认
 * 端口从 NapCat 自己的配置读（见 readConfiguredPorts）——
 * 端口可配置、且 NapCat 冲突时会随机换，写死就等于让判据悄悄失效。
 */
export function buildNapcatProcessScript({ dir, embeddedPid = null, ports = [], kill = false, hookScan = true, hookDll = '', desktopScan = false } = {}) {
  const target = psQuote(path.resolve(String(dir || '.'), 'NapCatWinBootMain.exe'));
  const hookName = psQuote(path.basename(String(hookDll || '') || 'NapCatWinBootHook.dll'));
  const pid = Number(embeddedPid) > 0 ? Math.floor(Number(embeddedPid)) : 0;
  const portList = (Array.isArray(ports) ? ports : [])
    .map((p) => Number(p))
    .filter((p) => Number.isInteger(p) && p > 0 && p <= 65535);
  const portLiteral = portList.length ? portList.join(',') : '';
  return `
$ErrorActionPreference = 'SilentlyContinue'
$target = [System.IO.Path]::GetFullPath('${target}')
# Hook 的 DLL 名：注入态 QQ 主进程一定加载了它。用精确名判最稳，
# 但老版本/改过名的构建会落到 NapCat* 前缀兜底（见下面模块判据）。
$hookName = '${hookName}'
$candidates = New-Object System.Collections.Generic.List[int]
# $matched 用普通数组：PowerShell 5.1 解析不了"元素是 object 的泛型 List"，
# 一写就让整段脚本以 exit 1 结束、且没有任何 stderr —— 静默失败最坑
$matched = @()
if (${pid} -gt 0) { $candidates.Add(${pid}) }

# 一次查全 QQ 进程的父子关系与命令行：后面"上溯主进程""只查主进程的模块"都要用。
# -Property 只取三个字段：全字段实例化实测 0.7–0.8s，限定字段后 0.37–0.40s。
$qqParent = @{}
$qqIsChild = @{}
Get-CimInstance Win32_Process -Filter "Name='QQ.exe'" -Property ProcessId,ParentProcessId,CommandLine | ForEach-Object {
  $id2 = [int]$_.ProcessId
  $qqParent[$id2] = [int]$_.ParentProcessId
  $qqIsChild[$id2] = ([string]$_.CommandLine -match '--type=')
}

Get-Process -Name 'NapCatWinBootMain' |
  Where-Object { $_.Path -and ([System.IO.Path]::GetFullPath($_.Path) -ieq $target) } |
  ForEach-Object { $candidates.Add([int]$_.Id) }

${portLiteral ? `
# ── ② 端口 → owner ───────────────────────────────────────────────────
# 用 netstat 而不是 Get-NetTCPConnection：后者要走 CIM/WMI 拉全表，
# 实测 2.8–2.9s（本机 57 条监听），而 netstat -ano 只要 60–70ms，解析总共 ~140ms。
# 网关启动链路上这一步曾是最大的单点开销（占整条链路 8.1s 里的 6.0s）。
$ports = @(${portLiteral})
$portSet = @{}
foreach ($p in $ports) { $portSet[[int]$p] = $true }
foreach ($line in (& netstat.exe -ano)) {
  if (-not $line) { continue }
  $parts = @($line.Trim() -split '\\s+')
  if ($parts.Count -lt 5) { continue }
  if ($parts[0] -ne 'TCP') { continue }
  $local = [string]$parts[1]
  $idx = $local.LastIndexOf(':')
  if ($idx -lt 0) { continue }
  $lp = 0
  if (-not [int]::TryParse($local.Substring($idx + 1), [ref]$lp)) { continue }
  if (-not $portSet.ContainsKey($lp)) { continue }
  $ownerId = 0
  if (-not [int]::TryParse([string]$parts[$parts.Count - 1], [ref]$ownerId)) { continue }
  if ($ownerId -le 0) { continue }
  $proc = Get-Process -Id $ownerId -ErrorAction SilentlyContinue
  if ($proc -and $proc.ProcessName -in @('QQ','QQNT','NapCatWinBootMain')) {
    $candidates.Add([int]$ownerId)
    $matched += [pscustomobject]@{
      pid = [int]$ownerId
      port = [int]$lp
      name = [string]$proc.ProcessName
      via = 'port'
    }
  }
}
` : ''}

# ── ③ 注入判据：QQ 主进程里加载了 NapCatWinBootHook.dll ───────────────
# 比端口更本质：端口要配置对、要真的起来了才认得出来，而"这个 QQ 被 NapCat 注入了"
# 跟端口无关。少了这条，没开 OneBot/WebUI 的那台会漏掉（它照样挂着 NapCat 的内部端口）。
# 只对主进程查模块（子进程几十个、枚举很慢，而且 Hook 只注入主进程）。
#
# 同一次模块枚举顺带产出"电脑版 QQ 预检"（desktopScan）：那个预检本来要再起一个
# PowerShell（冷启动 ~1s）做几乎一样的事 —— 起进程 1s + 枚举模块 0.1s。
# 合成一次扫描，启动路径上直接少一次进程冷启动。
$desktopQQ = @()
${hookScan || desktopScan ? `
foreach ($q in (Get-Process -Name 'QQ' -ErrorAction SilentlyContinue)) {
  $qid = [int]$q.Id
  if ($qqIsChild[$qid]) { continue }
  $hooked = $false
  try {
    $hooked = (@($q.Modules | Where-Object { $_.ModuleName -ieq $hookName -or $_.ModuleName -like 'NapCat*' }).Count -gt 0)
  } catch { $hooked = $false }
  if ($hooked) {
    $candidates.Add($qid)
    $matched += [pscustomobject]@{ pid = $qid; port = 0; name = [string]$q.ProcessName; via = 'hook' }
    # 注入了 Hook 的是我们自己的协议端客户端，不算电脑版 QQ
  }${desktopScan ? ` elseif ($true) {
    $desktopQQ += [pscustomobject]@{ pid = $qid; path = [string]$q.Path }
  }` : ''}
}
` : ''}

$ids = @($candidates | Sort-Object -Unique)

# ── 上溯到 QQ 主进程 ──────────────────────────────────────────────────
# NapCat 实际跑在 QQ 的 node.mojom.NodeService **子进程**里。只杀它，
# QQ 主进程会在一秒内拉个新的出来、端口又被占上 —— 这就是"点了关闭、
# 面板也提示已关闭，但网关转眼又活了"的成因。要关就得关主进程。
# 判据：沿 ParentProcessId 往上走，直到某个 QQ 进程的命令行**不带 --type=**（即 browser 主进程）。
function Resolve-QQRoot {
  param([int]$StartId)
  $cur = $StartId
  for ($i = 0; $i -lt 12; $i++) {
    if (-not $qqParent.ContainsKey($cur)) { return $cur }
    if (-not $qqIsChild[$cur]) { return $cur }
    $next = [int]$qqParent[$cur]
    if ($next -le 0 -or -not $qqParent.ContainsKey($next)) { return $cur }
    $cur = $next
  }
  return $cur
}

$roots = @()
$resolved = @()
foreach ($m in @($matched)) {
  $r = Resolve-QQRoot -StartId ([int]$m.pid)
  $resolved += [pscustomobject]@{ pid = [int]$m.pid; port = [int]$m.port; name = [string]$m.name; root = [int]$r; via = [string]$m.via }
  $roots += [int]$r
}
foreach ($processId in $ids) {
  if (-not ($roots -contains $processId)) { $roots += Resolve-QQRoot -StartId ([int]$processId) }
}
$rootIds = @($roots | Sort-Object -Unique)

$killed = New-Object System.Collections.Generic.List[int]
$errors = New-Object System.Collections.Generic.List[string]
${kill ? `
# 杀主进程（/T 会带走它那整棵进程树）；没有匹配到端口时才退回杀 ids 本身
$targets = @($rootIds)
if ($targets.Count -eq 0) { $targets = @($ids) }
foreach ($processId in $targets) {
  $output = & taskkill.exe /F /T /PID $processId 2>&1
  if ($LASTEXITCODE -eq 0) { $killed.Add([int]$processId) }
  else {
    $detail = ($output | Out-String).Trim()
    $errors.Add("taskkill failed for pid " + $processId + " with exit code " + $LASTEXITCODE + ": " + $detail)
  }
}
` : ''}
@{ ids = $ids; roots = $rootIds; killed = @($killed); errors = @($errors); matched = @($resolved); ports = @(${portLiteral}); desktop = @($desktopQQ) } |
  ConvertTo-Json -Compress -Depth 5
exit 0
`.trim();
}

/** PowerShell 的 ConvertTo-Json 会把单元素数组拍平成对象，这里统一还原成数组。 */
function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined || value === '') return [];
  return [value];
}

/** PowerShell 的单元素数组会被拍平，desktop 预检结果同样要还原。 */
function asDesktop(value) {
  return asArray(value)
    .map((it) => ({ pid: Number(it?.pid) || 0, path: String(it?.path || '') }))
    .filter((it) => it.pid > 0);
}

/**
 * 端口判据的默认来源：NapCat 自己配置里写的监听端口。
 * 调用方可以用 extraPorts 追加（例如设置里的 httpUrl/wsUrl），取并集、不互相覆盖。
 */
export function resolveNapcatPorts({ dir, extraPorts = [] } = {}) {
  const configured = readConfiguredPorts(dir);
  const merged = new Set(configured.ports);
  for (const p of asArray(extraPorts)) {
    const n = Number(p);
    if (Number.isInteger(n) && n > 0 && n <= 65535) merged.add(n);
  }
  return { ports: [...merged].sort((a, b) => a - b), sources: configured.sources };
}

/**
 * 极快的原生预检：不启 PowerShell，只用 tasklist + netstat 判断"到底有没有东西要处理"。
 *
 * 为什么要这一步：PowerShell 冷启动本身 0.9–1.0s，之后 CIM 查询再 0.9s，
 * 整条扫进程命令稳定在 ~2.0s。而冷启动（开机自启）时最常见的情况是
 * **一个 NapCat/QQ 都没在跑、端口也没人占** —— 这时那 2 秒纯属白等。
 * tasklist（~0.45s）+ netstat（~0.07s）并行实测 ~0.5s，能干净地回答"不用扫"。
 *
 * 注意：它只做"否定判断"。一旦发现有 QQ 进程或有端口在听，就老实走完整扫描 ——
 * 因为要分辨"注入态"还是"电脑版"必须看命令行/模块，那是 PowerShell 才能做的。
 */
function quickNativeProbe({ ports = [] } = {}) {
  if (process.platform !== 'win32') return { needed: false, qq: false, napcat: false, listening: [] };
  const tasks = [
    // 不按 IMAGENAME 过滤：我们要同时看 QQ.exe 和 NapCatWinBootMain.exe，
    // 两次过滤查询（各 ~0.45s）比一次全量（~0.58s）更贵。
    spawnSync('tasklist.exe', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 8000 }),
    spawnSync('netstat.exe', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
  ];
  return parseQuickNativeProbe({ tasklistOut: tasks[0]?.stdout, netstatOut: tasks[1]?.stdout, ports });
}

/**
 * quickNativeProbe 的纯解析部分：抽出来才能离线测（真机跑不动"没有任何 QQ 在跑"的场景）。
 * 注意 tasklist 查不到进程时输出的是本地化提示语而不是 CSV，所以只能按行首引号判。
 */
export function parseQuickNativeProbe({ tasklistOut = '', netstatOut = '', ports = [] } = {}) {
  const listOut = String(tasklistOut || '');
  const qq = /^\s*"QQ\.exe"/im.test(listOut);
  const napcat = /^\s*"NapCatWinBootMain\.exe"/im.test(listOut);
  const want = new Set((ports || []).map(Number).filter((p) => p > 0));
  const listening = [];
  if (want.size) {
    for (const line of String(netstatOut || '').split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue;
      // netstat 列：Proto 本地地址 外部地址 状态 PID —— 本地地址在第二列，
      // 形如 127.0.0.1:3003 / [::1]:3003，端口取最后一个冒号后面。
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4) continue;
      const local = cols[1];
      const idx = local.lastIndexOf(':');
      if (idx < 0) continue;
      const p = Number(local.slice(idx + 1));
      if (want.has(p)) listening.push(p);
    }
  }
  return { needed: qq || napcat || listening.length > 0, qq, napcat, listening };
}

/**
 * quickNativeProbe 的异步版：stopNapcatProcessesAsync 的存在意义就是"绝不冻事件循环"，
 * 所以它不能走 spawnSync 那 0.5s。
 *
 * ★ 2026-11-10：加了预算与 timedOut。以前这里固定 8s 预算，调用方给的 timeoutMs 管不到它 ——
 *   于是 stopNapcatProcessesAsync({timeoutMs:1}) 会先被 scanNative 掐死（正确），
 *   再被这一步偷偷花掉几百毫秒（错误），最后因为"进程表是空的"走进快通道，
 *   报出一个**没有任何超时痕迹的成功结论**。空进程表有两种含义，
 *   必须区分："确实没有 QQ 在跑" vs "我根本没来得及看"。不确定就不许下结论。
 */
function quickNativeProbeAsync({ ports = [], timeoutMs = 0 } = {}) {
  if (process.platform !== 'win32') return Promise.resolve({ needed: false, qq: false, napcat: false, listening: [], timedOut: false });
  // 预算 = 调用方给的这次扫描总预算（上限仍是 8s：探测本身也只是个粗筛）
  const budget = Number(timeoutMs) > 0 ? Math.min(8000, Number(timeoutMs)) : 8000;
  let timedOut = false;
  const run = (cmd, args) => new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch {
      resolve('');
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;      // 被预算掐死 = 这次的输出不可信
      try { child.kill(); } catch { /* ignore */ }
      resolve(out);
    }, budget);
    if (timer.unref) timer.unref();
    child.stdout?.on('data', (d) => { out += d; });
    child.stderr?.on('data', () => {});
    child.on('error', () => { clearTimeout(timer); resolve(out); });
    child.on('close', () => { clearTimeout(timer); resolve(out); });
  });
  return Promise.all([
    run('tasklist.exe', ['/FO', 'CSV', '/NH']),
    run('netstat.exe', ['-ano', '-p', 'tcp'])
  ]).then(([listOut, netOut]) => ({
    ...parseQuickNativeProbe({ tasklistOut: listOut, netstatOut: netOut, ports }),
    timedOut
  }));
}

/**
 * 原生扫描的兜底包装：任何意外都返回 null，让调用方回落到 PowerShell 版。
 * 不把异常抛给上层的理由 —— 这条路径在启动链路上，宁可慢 2 秒也不能因为
 * "wmic 被系统移除了" 之类的原因让网关起不来。
 */
function safeNativeSync(options = {}) {
  try {
    return scanNativeSync(options);
  } catch {
    return null;
  }
}

function runNapcatProcessCommand({ dir, embeddedPid = null, kill = false, ports = null, hookDll = '', desktopScan = false } = {}) {
  if (process.platform !== 'win32') {
    return { ids: [], killed: [], desktop: [], errors: ['only supported on Windows'] };
  }
  const resolved = Array.isArray(ports) ? { ports, sources: [] } : resolveNapcatPorts({ dir });
  // 顺序很重要：原生扫描（wmic + netstat + tasklist）一次就能拿到权威结果，
  // 而 quickNativeProbe 只是"能不能不扫"的粗筛。先粗筛再细扫等于把同一件事查两遍
  // （实测多花 ~0.65s），所以细扫在前，粗筛只在细扫不可用时才兜底。
  const launchExe = dir ? path.join(dir, 'NapCatWinBootMain.exe') : '';
  const native = safeNativeSync({ dir, ports: resolved.ports, launcherExe: launchExe, embeddedPid, hookDll, wantDesktop: desktopScan });
  if (native) {
    if (!kill) return { ...native, sources: resolved.sources, errors: [] };
    const outcome = killNativeSync(native.roots, native.ids, 15000);
    return { ...native, killed: outcome.killed, sources: resolved.sources, errors: outcome.errors };
  }
  // 原生扫描不可用（老系统没有 wmic / 输出解析不了）时退回原来的两步：
  // 先粗筛"到底有没有东西要处理"，没有就直接返回，省掉一次 PowerShell 冷启动。
  if (!(Number(embeddedPid) > 0)) {
    const probe = quickNativeProbe({ ports: resolved.ports });
    if (!probe.needed) {
      return { ids: [], roots: [], killed: [], matched: [], ports: resolved.ports, sources: resolved.sources, errors: [], desktop: [] };
    }
  }
  const script = buildNapcatProcessScript({ dir, embeddedPid, ports: resolved.ports, kill, hookDll, desktopScan });
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000
  });
  const empty = (errors) => ({ ids: [], roots: [], killed: [], matched: [], ports: resolved.ports, sources: resolved.sources, errors, desktop: [] });
  if (result.error) {
    return empty([String(result.error.message || result.error)]);
  }
  // 以 stdout 能不能解析出结果为准，不拿 exit code 当判据：
  // PowerShell 的 exit code 语义很松（非终止错误 / 中文输出的编码问题都会让它非 0），
  // 但只要拿到了合法 JSON，结果就是可信的。
  try {
    if (!String(result.stdout || '').trim()) {
      return empty([String(result.stderr || `PowerShell 没有返回结果（exit ${result.status}）`).trim()]);
    }
    const data = JSON.parse(String(result.stdout || '{}'));
    const killed = asArray(data.killed).map(Number).filter(Boolean);
    // port=0 也合法：那是"按 NapCat 注入"命中的，没有对上具体端口
    const matched = asArray(data.matched).map((m) => ({
      pid: Number(m?.pid) || 0,
      port: Number(m?.port) || 0,
      name: String(m?.name || ''),
      root: Number(m?.root) || 0,
      via: String(m?.via || '')
    })).filter((m) => m.pid > 0);
    return {
      ids: asArray(data.ids).map(Number).filter(Boolean),
      // 真正会被杀的是这些：命中的子进程沿父链上溯到的 QQ 主进程
      roots: asArray(data.roots).map(Number).filter(Boolean),
      killed,
      matched,
      ports: asArray(data.ports).map(Number).filter(Boolean),
      sources: resolved.sources,
      errors: asArray(data.errors).map(String).filter(Boolean),
      // 只在 desktopScan:true 时有内容：没被注入的 QQ 主进程 = 电脑版 QQ
      desktop: asDesktop(data.desktop)
    };
  } catch (error) {
    return empty([`无法解析进程查询结果：${error?.message ?? error}`]);
  }
}

export function findNapcatProcesses({ dir, embeddedPid = null, ports = null, hookDll = '', desktopScan = false } = {}) {
  return runNapcatProcessCommand({ dir, embeddedPid, ports, kill: false, hookDll, desktopScan });
}

export function stopNapcatProcesses({ dir, embeddedPid = null, ports = null } = {}) {
  const result = runNapcatProcessCommand({ dir, embeddedPid, ports, kill: true });
  return { ...result, stopped: result.killed.length > 0 };
}

/**
 * stopNapcatProcesses 的异步版：spawn（非 spawnSync）跑 PowerShell，等它退出再解析结果。
 *
 * 为什么必须有这个版本：spawnSync 会把 Node 事件循环整段冻住（最长 15s）。
 * restart() 走这条路径时，事件循环冻住意味着：
 *  1) HTTP /api/restart 的响应已发出但后续日志/SSE 全堵死；
 *  2) 若此刻有 UIA/COM 跨进程调用挂在主线程（QQ 进程树被强杀的瞬间很容易发生），
 *     spawnSync 的冻结会让主线程死锁从"可恢复"变成"永久"。
 * 异步版让事件循环保持活着，即使杀树慢或对端死了，restart 流程仍能走到兜底逻辑。
 */
export function stopNapcatProcessesAsync({ dir, embeddedPid = null, ports = null, timeoutMs = 15000, hookDll = '', desktopScan = false } = {}) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ids: [], roots: [], killed: [], matched: [], ports: [], sources: [], errors: ['only supported on Windows'], stopped: false, desktop: [] });
  }
  const resolved = Array.isArray(ports) ? { ports, sources: [] } : resolveNapcatPorts({ dir });
  // 顺序同同步版：原生扫描一次问全（wmic + netstat + tasklist 并行），拿到权威结果就算完；
  // 只有原生那条走不通时才回到"粗筛 → PowerShell"的老两步。
  // timeoutMs 也是原生扫描的预算：给 1ms 这种极限值时 wmic/tasklist 会当场被掐死，
  // scanNative 返回 null。但**掐死 ≠ 干净**：下面的粗筛同样按这个预算跑，
  // 超时会在 errors 里留一条痕迹，而不是悄悄返回"没有进程要杀"。
  const launchExe = dir ? path.join(dir, 'NapCatWinBootMain.exe') : '';
  return scanNative({ ports: resolved.ports, launcherExe: launchExe, embeddedPid, hookDll, wantDesktop: desktopScan, timeoutMs })
    .catch(() => null)
    .then(async (native) => {
      if (native) {
        const outcome = await killNative(native.roots, native.ids, timeoutMs);
        return {
          ...native,
          killed: outcome.killed,
          sources: resolved.sources,
          errors: outcome.errors,
          stopped: outcome.killed.length > 0
        };
      }
      // 快通道：一个 QQ 都没在跑、端口也没人听，就没有可杀的进程（详见 quickNativeProbe 注释）。
      // 这一步必须走异步版 —— 这个函数的全部意义就是"不冻事件循环"。
      // 预算跟着 timeoutMs 走：粗筛不能偷偷花掉调用方没给的额度（见 quickNativeProbeAsync 注释）。
      const probe = await quickNativeProbeAsync({ ports: resolved.ports, timeoutMs });
      if (probe.timedOut) {
        // 空进程表但**是被掐死的**：这不等于"没东西要杀"。宁可留痕说"没看清"，
        // 也不能拿一个假的"干净"结论让重启流程继续往下跑（这一步后面是要杀 QQ 的）。
        return {
          ids: [], roots: [], killed: [], matched: [], ports: resolved.ports, sources: resolved.sources,
          errors: [`杀进程超时（>${timeoutMs}ms），没拿到可信的进程表，继续重启流程`],
          stopped: false, desktop: []
        };
      }
      if (!probe.needed && !(Number(embeddedPid) > 0)) {
        return { ids: [], roots: [], killed: [], matched: [], ports: resolved.ports, sources: resolved.sources, errors: [], stopped: false, desktop: [] };
      }
      return stopNapcatProcessesAsyncSlow({ resolved, dir, embeddedPid, timeoutMs, hookDll, desktopScan });
    });
}

function stopNapcatProcessesAsyncSlow({ resolved, dir, embeddedPid, timeoutMs, hookDll, desktopScan }) {
  return new Promise((resolve) => {
    const script = buildNapcatProcessScript({ dir, embeddedPid, ports: resolved.ports, kill: true, hookDll, desktopScan });
    const empty = (errors) => ({ ids: [], roots: [], killed: [], matched: [], ports: resolved.ports, sources: resolved.sources, errors, stopped: false, desktop: [] });
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true });
    } catch (error) {
      finish(empty([String(error?.message ?? error)]));
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(empty([`杀进程超时（>${timeoutMs}ms），继续重启流程`]));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    child.on('error', (error) => {
      clearTimeout(timer);
      finish(empty([String(error?.message ?? error)]));
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        if (!String(stdout || '').trim()) {
          finish(empty([String(stderr || 'PowerShell 没有返回结果').trim()]));
          return;
        }
        const data = JSON.parse(String(stdout || '{}'));
        const killed = asArray(data.killed).map(Number).filter(Boolean);
        const matched = asArray(data.matched).map((m) => ({
          pid: Number(m?.pid) || 0,
          port: Number(m?.port) || 0,
          name: String(m?.name || ''),
          root: Number(m?.root) || 0,
          via: String(m?.via || '')
        })).filter((m) => m.pid > 0);
        finish({
          ids: asArray(data.ids).map(Number).filter(Boolean),
          roots: asArray(data.roots).map(Number).filter(Boolean),
          killed,
          matched,
          ports: asArray(data.ports).map(Number).filter(Boolean),
          sources: resolved.sources,
          errors: asArray(data.errors).map(String).filter(Boolean),
          stopped: killed.length > 0,
          desktop: asDesktop(data.desktop)
        });
      } catch (error) {
        finish(empty([`无法解析进程查询结果：${error?.message ?? error}`]));
      }
    });
  });
}

/**
 * NapCat 启动参数：[QQ.exe, Hook.dll, ...可选 -q <QQ号>]。
 * 配了 accountQQ（且是纯数字）就带 `-q` 走快速登录，免去扫会过期的二维码。
 */
export function buildNapcatLaunchArgs({ qqExe = '', hookDll = '', accountQQ = '' } = {}) {
  const args = [String(qqExe || ''), String(hookDll || '')];
  const uin = String(accountQQ || '').trim();
  if (/^\d{5,12}$/.test(uin)) args.push('-q', uin);
  return args;
}
