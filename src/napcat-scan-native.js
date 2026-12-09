// 用系统原生工具扫 NapCat / QQ 进程，替代"起一个 PowerShell 跑 CIM"。
//
// 为什么要有这条路：
//   启动链路上"清残留 + 电脑版 QQ 预检"原本是一次 PowerShell 脚本，稳定 2.0–2.9s。
//   拆开量过：powershell.exe 冷启动本身 0.9–1.0s，`Get-CimInstance Win32_Process`
//   再 0.7–0.9s，模块枚举和 netstat 只占 0.1–0.2s。
//   也就是说大头全是"为了问系统几个问题而先起一个 PowerShell"。
//   同样三个问题用原生命令并行问，实测 0.6–0.9s：
//     · wmic process ... /format:list  → 进程的 PID / 父 PID / 命令行 / 路径（~0.55s）
//     · tasklist /M <HookDll>          → 哪些进程加载了 Hook（~0.5s）
//     · netstat -ano -p tcp            → 端口被谁占着（~0.07s）
//
// 纪律（这段逻辑跟"杀错进程"直接相关，宁慢勿错）：
//   · 任何一个原生命令失败 / 输出解析不了 / wmic 不存在（新系统已开始移除）→ 返回 null，
//     调用方回落到原来的 PowerShell 路径，行为与改造前完全一致。
//   · 解析全部是纯函数，可以离线喂真实输出做断言（真机造不出"注入态 QQ"）。
//   · 判据与 PowerShell 版逐条对齐：主进程 = QQ 命令行不带 `--type=`；
//     Hook 只在主进程里查（子进程几十个，枚举又慢又不准）；端口只认服务端端口。
import { spawn, spawnSync } from 'node:child_process';

const QQ_NAMES = ['QQ.exe', 'QQNT.exe'];

function stripExe(name) {
  return String(name || '').replace(/\.exe$/i, '');
}

/**
 * 解析 `wmic process ... /format:list` 的输出。
 *
 * 为什么用 list 而不是 csv：命令行里自带逗号和引号（`--user-data-dir="C:\..."`），
 * csv 很容易切错列；list 是 `Field=Value` 一行一个，只有换行是分隔符。
 * 记录之间用空行隔开。
 */
export function parseWmicList(text) {
  const rows = [];
  let cur = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim()) {
      if (cur && (cur.ProcessId || cur.ExecutablePath)) rows.push(cur);
      cur = null;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    if (!cur) cur = {};
    cur[line.slice(0, eq).trim()] = line.slice(eq + 1);
  }
  if (cur && (cur.ProcessId || cur.ExecutablePath)) rows.push(cur);
  return rows
    .map((r) => ({
      pid: Number(r.ProcessId) || 0,
      ppid: Number(r.ParentProcessId) || 0,
      name: stripExe(String(r.Name || '').trim()),
      exe: String(r.ExecutablePath || '').trim(),
      commandLine: String(r.CommandLine || '').trim()
    }))
    .filter((r) => r.pid > 0);
}

/**
 * 解析 `tasklist /M <dll> /FO CSV /NH`：每行形如 `"QQ.exe","38484","NapCatWinBootHook.dll"`。
 * 查不到时 Windows 输出的是本地化提示语（不是 CSV），所以只认引号开头且含 PID 的行。
 */
export function parseTasklistModules(text) {
  const pids = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*"([^"]+)","(\d+)"\s*(?:,|$)/.exec(line);
    if (m) pids.add(Number(m[2]));
  }
  pids.delete(0);
  return pids;
}

/** 解析 netstat，返回"谁在监听这些端口"：`[{port, pid}]`。 */
export function parseListeningOwners(netstatOut, ports = []) {
  const want = new Set((ports || []).map(Number).filter((p) => p > 0));
  const out = [];
  if (!want.size) return out;
  for (const line of String(netstatOut || '').split(/\r?\n/)) {
    if (!/LISTENING/i.test(line)) continue;
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    const local = cols[1];
    const idx = local.lastIndexOf(':');
    if (idx < 0) continue;
    const port = Number(local.slice(idx + 1));
    if (!want.has(port)) continue;
    const pid = Number(cols[cols.length - 1]);
    if (pid > 0) out.push({ port, pid });
  }
  return out;
}

/**
 * 把三份原始输出合成与 PowerShell 版同构的结果（不含 kill）。
 *
 * 判据逐条对齐 buildNapcatProcessScript：
 *   ① embeddedPid 是内置模式的已知 PID → 直接算候选
 *   ② NapCatWinBootMain 里路径等于本目录启动器的 → 候选
 *   ③ 服务端端口（3002/3003/6099…）的 owner 若是 QQ/QQNT/NapCatWinBootMain → 候选
 *   ④ QQ **主进程**（命令行不带 --type=）里加载了 Hook 的 → 候选（via=hook）
 *   ⑤ 没加载 Hook 的 QQ 主进程 = 电脑版 QQ → desktop 预检
 *   ⑥ 候选沿父链上溯到 QQ 主进程，得到真正要杀的 roots
 * 返回 null 表示"这份输入不可信"，调用方应回落 PowerShell。
 */
export function buildNativeScan({
  processes = [],
  hookedPids = new Set(),
  listening = [],
  ports = [],
  launcherExe = '',
  embeddedPid = null,
  wantDesktop = false
} = {}) {
  if (!Array.isArray(processes)) return null;
  const launcher = String(launcherExe || '').replace(/\//g, '\\').toLowerCase();

  const byPid = new Map();
  const qqParent = new Map();
  const qqIsChild = new Map();
  for (const p of processes) {
    byPid.set(p.pid, p);
    if (QQ_NAMES.some((n) => n.toLowerCase() === `${p.name}.exe`.toLowerCase())) {
      qqParent.set(p.pid, p.ppid);
      qqIsChild.set(p.pid, /--type=/.test(p.commandLine || ''));
    }
  }

  const candidates = new Set();
  const matched = [];
  const push = (pid, port, name, via) => {
    if (!(pid > 0)) return;
    candidates.add(pid);
    if (matched.some((m) => m.pid === pid && m.via === via)) return;
    matched.push({ pid, port: Number(port) || 0, name: String(name || ''), via });
  };

  const embedded = Number(embeddedPid);
  if (embedded > 0) candidates.add(Math.floor(embedded));

  for (const p of processes) {
    if (p.name.toLowerCase() !== 'napcatwinbootmain') continue;
    if (!launcher) continue;
    if (String(p.exe || '').replace(/\//g, '\\').toLowerCase() !== launcher) continue;
    push(p.pid, 0, p.name, 'process');
  }

  for (const item of listening) {
    const owner = byPid.get(item.pid);
    if (!owner) continue;
    if (!['qq', 'qqnt', 'napcatwinbootmain'].includes(owner.name.toLowerCase())) continue;
    push(owner.pid, item.port, owner.name, 'port');
  }

  const desktop = [];
  for (const [pid, isChild] of qqIsChild.entries()) {
    if (isChild) continue;
    if (hookedPids.has(pid)) {
      push(pid, 0, 'QQ', 'hook');
    } else if (wantDesktop) {
      const p = byPid.get(pid);
      desktop.push({ pid, path: String(p?.exe || '') });
    }
  }

  const resolveRoot = (startId) => {
    let cur = startId;
    for (let i = 0; i < 12; i += 1) {
      if (!qqParent.has(cur)) return cur;
      if (!qqIsChild.get(cur)) return cur;
      const next = Number(qqParent.get(cur));
      if (!(next > 0) || !qqParent.has(next)) return cur;
      cur = next;
    }
    return cur;
  };

  const roots = new Set();
  for (const m of matched) {
    m.root = resolveRoot(m.pid);
    roots.add(m.root);
  }
  for (const pid of candidates) {
    if (!roots.has(pid)) roots.add(resolveRoot(pid));
  }

  return {
    ids: [...candidates].sort((a, b) => a - b),
    roots: [...roots].sort((a, b) => a - b),
    killed: [],
    matched: matched.map((m) => ({ pid: m.pid, port: m.port, name: m.name, root: m.root, via: m.via })),
    ports: (ports || []).map(Number).filter((p) => p > 0),
    desktop
  };
}

/**
 * 把系统工具的输出字节解成字符串。
 *
 * 为什么不能直接 `chunk + ''`：
 *   · 中文 Windows 上 taskkill / netstat 的输出是 **GBK**（代码页 936），
 *     按 UTF-8 解会得到「����: û���ҵ�����」这种乱码 —— 日志里的失败原因全废；
 *   · wmic 输出里带中文路径时同理；
 *   · tasklist /FO CSV 在部分语言版本下也会带本地化提示语。
 * 所以：先试 UTF-8（`fatal:true` 会在遇到非法字节序列时抛错），
 * 抛了再按 GBK 解。两者都失败就按 latin1 兜底 —— 至少不会抛异常打断扫描。
 *
 * 为什么要等完整字节流再解：多字节字符可能被 chunk 边界切断，
 * 逐块解码会在切口处产生替换字符（���），让本来正常的输出变成"坏数据"。
 */
export function decodeOutput(buf) {
  if (!buf || buf.length === 0) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch { /* 不是合法 UTF-8，多半是 GBK */ }
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch { /* 没有 GBK 解码器（icu 精简版） */ }
  return buf.toString('latin1');
}

function runNative(exe, args, timeoutMs) {
  return new Promise((resolve) => {
    const outChunks = [];
    const errChunks = [];
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true });
    } catch {
      resolve({ ok: false, out: '', err: '' });
      return;
    }
    const finish = (ok) => {
      resolve({ ok, out: decodeOutput(Buffer.concat(outChunks)), err: decodeOutput(Buffer.concat(errChunks)) });
    };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(false); }, timeoutMs);
    if (timer.unref) timer.unref();
    child.stdout?.on('data', (d) => { outChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)); });
    // stderr 必须收：taskkill / wmic 的失败原因全写在 stderr 里。
    // 以前只收 stdout，于是 killNative 报出来的是「taskkill 失败（pid 123）：」——
    // 冒号后面空空如也，排查时完全分不清是"拒绝访问"、"进程不存在"还是"参数错了"。
    child.stderr?.on('data', (d) => { errChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, out: '', err: String(e?.message || '') });
    });
    child.on('close', (code) => { clearTimeout(timer); finish(code === 0); });
  });
}

const WMIC_QUERY = [
  'process', 'where',
  "name='QQ.exe' or name='QQNT.exe' or name='NapCatWinBootMain.exe'",
  'get', 'Name,ProcessId,ParentProcessId,CommandLine,ExecutablePath',
  '/format:list'
];

/**
 * 决定"拿什么模式去查模块"。
 *
 * PowerShell 版的判据是 `$_.ModuleName -ieq $hookName -or $_.ModuleName -like 'NapCat*'`
 * —— 也就是"精确 hook 名"和"NapCat 前缀"的并集。tasklist /M 只吃一个模式（支持通配符），
 * 所以：
 *   · 没给 hookDll（调用方只想清残留、不关心 Hook）→ 查 'NapCat*'，与 hookScan 的兜底一致；
 *   · hookDll 本来就是 NapCat 开头的（现实里全部如此）→ 查 'NapCat*'，一个模式就覆盖了并集；
 *   · hookDll 是别的名字 → 一个模式覆盖不了并集，直接返回 null 让调用方回落 PowerShell。
 *     （多跑一次 tasklist 要 +0.5s，为了一个不存在的自定义 Hook 名不值得。）
 */
function resolveHookPattern(hookDll) {
  const base = String(hookDll || '').trim().split(/[\\/]/).pop();
  if (!base) return 'NapCat*';
  if (/^napcat/i.test(base)) return 'NapCat*';
  return null;
}

/** 原生扫描（异步）。返回 null = 不可信/不可用，调用方回落 PowerShell。 */
export async function scanNative({ ports = [], launcherExe = '', embeddedPid = null, hookDll = '', wantDesktop = false, timeoutMs = 8000 } = {}) {
  if (process.platform !== 'win32') return null;
  const hookPattern = resolveHookPattern(hookDll);
  if (hookPattern === null) return null;
  const jobs = [
    runNative('wmic.exe', WMIC_QUERY, timeoutMs),
    runNative('netstat.exe', ['-ano', '-p', 'tcp'], timeoutMs),
    runNative('tasklist.exe', ['/FI', 'IMAGENAME eq QQ.exe', '/M', hookPattern, '/FO', 'CSV', '/NH'], timeoutMs)
  ];
  const [wmic, net, task] = await Promise.all(jobs);
  if (!wmic.ok || !String(wmic.out).trim()) return null;      // wmic 被移除 / 查询失败
  if (!net.ok && wantDesktop) return null;                     // 要判桌面冲突时端口结果必须可信
  // 要判 Hook 而 tasklist 非 0 时必须回落：否则"没扫到 Hook"会被当成"没有注入态"，
  // 进而把注入态 QQ 误判成电脑版 QQ，启动直接被"单实例冲突"挡下来。
  if (!task.ok) return null;
  const processes = parseWmicList(wmic.out);
  if (!processes.length && !String(wmic.out).includes('=')) return null;
  return buildNativeScan({
    processes,
    hookedPids: parseTasklistModules(task.out),
    listening: parseListeningOwners(net.out, ports),
    ports,
    launcherExe,
    embeddedPid,
    wantDesktop
  });
}

/** 同步版（给 runNapcatProcessCommand 那条本来就要同步返回的路径用）。 */
export function scanNativeSync({ ports = [], launcherExe = '', embeddedPid = null, hookDll = '', wantDesktop = false, timeoutMs = 8000 } = {}) {
  if (process.platform !== 'win32') return null;
  const hookPattern = resolveHookPattern(hookDll);
  if (hookPattern === null) return null;
  const run = (exe, args) => {
    const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs });
    return { ok: r.status === 0 && !r.error, out: String(r.stdout || '') };
  };
  const wmic = run('wmic.exe', WMIC_QUERY);
  if (!wmic.ok || !String(wmic.out).trim()) return null;
  const net = run('netstat.exe', ['-ano', '-p', 'tcp']);
  if (!net.ok && wantDesktop) return null;
  const task = run('tasklist.exe', ['/FI', 'IMAGENAME eq QQ.exe', '/M', hookPattern, '/FO', 'CSV', '/NH']);
  if (!task.ok) return null;
  const processes = parseWmicList(wmic.out);
  if (!processes.length && !String(wmic.out).includes('=')) return null;
  return buildNativeScan({
    processes,
    hookedPids: parseTasklistModules(task.out),
    listening: parseListeningOwners(net.out, ports),
    ports,
    launcherExe,
    embeddedPid,
    wantDesktop
  });
}

/** 原生版杀进程：等价于脚本里的 `taskkill.exe /F /T /PID <root>`。 */
export async function killNative(roots = [], ids = [], timeoutMs = 15000) {
  const targets = roots.length ? roots : ids;
  const killed = [];
  const errors = [];
  for (const pid of targets) {
    const r = await runNative('taskkill.exe', ['/F', '/T', '/PID', String(pid)], timeoutMs);
    if (r.ok) killed.push(Number(pid));
    // 失败原因优先取 stderr（taskkill 的"拒绝访问/找不到进程"都在那里），
    // 再退回 stdout，两者都空才留一句人话 —— 别再输出"失败（）"这种空壳。
    else {
      const detail = String(r.err || '').trim() || String(r.out || '').trim() || '无输出（可能进程已退出或权限不足）';
      errors.push(`taskkill 失败（pid ${pid}）：${detail.slice(0, 200)}`);
    }
  }
  return { killed, errors };
}

/** killNative 的同步版。 */
export function killNativeSync(roots = [], ids = [], timeoutMs = 15000) {
  const targets = roots.length ? roots : ids;
  const killed = [];
  const errors = [];
  for (const pid of targets) {
    const r = spawnSync('taskkill.exe', ['/F', '/T', '/PID', String(pid)], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs });
    if (r.status === 0 && !r.error) killed.push(Number(pid));
    else errors.push(`taskkill 失败（pid ${pid}）：${String(r.stdout || r.error?.message || '').trim().slice(0, 200)}`);
  }
  return { killed, errors };
}
