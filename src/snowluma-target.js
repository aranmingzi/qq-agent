// 协议端地址解析：本机 还是 另一台机器。
//
// 为什么单独一个模块：这个判断有三处消费者，而且任何一处判错都会造成"看起来正常"的事故 ——
//   ① 启动：远程时绝不能在本机注入 QQ（会多开一个 QQ 窗口，还可能把电脑版 QQ 顶掉）
//   ② 关闭：远程时绝不能按本机端口去杀进程（白跑一趟，甚至误杀）
//   ③ 修补配置：远程时绝不能改写本机 snowluma/config 下的 OneBot 端口（改的是一台不跑的机器）
//
// 三处各自 `new URL()` + 各自写 `host === '127.0.0.1'`，第一次把地址填成 `localhost`
// 或 `[::1]` 就会各判各的。判定收口在这里，顺便把默认端口也收口。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0']);

/** 这个主机名是不是"本机"。localhost / 127.0.0.1 / [::1] 都算。 */
export function isLoopbackHost(host) {
  const h = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.$/, '');
  return LOOPBACK_HOSTS.has(h);
}

/**
 * 解析一条协议端地址。空串 = 没配，用默认值（本机默认端口）。
 * 解析失败不抛异常：调用点全是启动/关闭流程，抛出去只会变成"点了没反应"。
 * 返回 error，让调用方把它写进日志或接口响应。
 */
export function parseEndpoint(raw, { protocol = 'ws:', port = 3001 } = {}) {
  const value = String(raw || '').trim();
  if (!value) {
    return { url: `${protocol}//127.0.0.1:${port}`, host: '127.0.0.1', port, loopback: true, explicit: false, error: '' };
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { url: value, host: '', port, loopback: true, explicit: true, error: `地址格式不对：${value}（应形如 ${protocol}//127.0.0.1:${port}）` };
  }
  const host = parsed.hostname;
  const numericPort = Number(parsed.port) || port;
  return {
    url: value,
    host,
    port: numericPort,
    loopback: isLoopbackHost(host),
    explicit: true,
    error: ''
  };
}

/**
 * 一次解析 wsUrl + httpUrl，给出「本机/远程」结论。
 *
 * remote 只跟 **wsUrl** 走：WebSocket 才代表"协议端在哪台机器上登录着 QQ"，
 * HTTP 只是同一台的另一个口。两者指向不同机器属于配置错误，单独标 mixed，
 * 不当成远程 —— 否则一个手滑的 httpUrl 就让本机永远不启动协议端，更难查。
 */
export function resolveSnowlumaTarget({ wsUrl = '', httpUrl = '' } = {}) {
  const ws = parseEndpoint(wsUrl, { protocol: 'ws:', port: 3001 });
  const http = parseEndpoint(httpUrl, { protocol: 'http:', port: 3000 });
  const remote = ws.loopback === false;
  const mixed = ws.loopback !== http.loopback;
  const errors = [ws.error, http.error].filter(Boolean);
  if (mixed) errors.push(`WebSocket（${ws.host}）和 HTTP（${http.host}）指向不同机器 —— 通常是手滑，请确认`);
  return { ws, http, remote, mixed, errors };
}

/** 给日志/接口用的人话：ws://1.2.3.4:3001（远程主机）。 */
export function describeSnowlumaTarget(target) {
  const t = target || resolveSnowlumaTarget({});
  const where = t.remote ? '远程主机' : '本机';
  return `${t.ws.url}（${where}）`;
}

// ── 电脑版 QQ 检测 ───────────────────────────────────────────────────

/**
 * 生成"找出电脑版 QQ"的 PowerShell。
 *
 * 判据和执行顺序都是踩出来的：
 *   ① QQ NT 的渲染子进程也叫 QQ.exe（命令行带 --type=…），必须排掉，否则永远"检测到电脑版 QQ"；
 *   ② 被 NapCat 注入过的 QQ 不是"电脑版"—— 那正是我们要启动的协议端客户端，模块里能看到 Hook dll；
 *   ③ 命令行枚举失败时不能硬判：宁可报"没检测到"，也不要凭一次失败把正常启动拦下来。
 */
export function buildDesktopQQScript({ hookDll = '' } = {}) {
  const hookName = String(path.basename(String(hookDll || 'NapCatWinBootHook.dll')) || '').replace(/'/g, "''");
  return `
$ErrorActionPreference = 'SilentlyContinue'
$hookName = '${hookName}'
$errors = @()

# 主进程判据：命令行里没有 --type=
$mainIds = @()
try {
  Get-CimInstance Win32_Process -Filter "Name='QQ.exe'" | ForEach-Object {
    if ([string]$_.CommandLine -match '--type=') { return }
    $mainIds += [int]$_.ProcessId
  }
} catch {
  $errors += '无法枚举 QQ 命令行：' + $_.Exception.Message
}

$items = @()
if ($mainIds.Count -gt 0) {
  foreach ($qp in Get-Process -Name 'QQ') {
    if ($mainIds -notcontains [int]$qp.Id) { continue }
    # 注入了 NapCat Hook 的 QQ 是我们自己的协议端客户端，不算电脑版
    $injected = $false
    try { $injected = [bool]($qp.Modules | Where-Object { $_.ModuleName -ieq $hookName }) } catch { }
    if ($injected) { continue }
    $items += [pscustomobject]@{ pid = [int]$qp.Id; path = [string]$qp.Path }
  }
}

[pscustomobject]@{ items = $items; error = ($errors -join '；') } | ConvertTo-Json -Compress -Depth 4
exit 0
`;
}

/**
 * 查本机正在跑的电脑版 QQ（未注入 NapCat 的 QQ 主进程）。
 *
 * 异步跑：这条命令要起一个 PowerShell、枚举进程模块，几百毫秒到一两秒。
 * 同步跑会在这段时间冻住事件循环 —— 而它恰好发生在"点启动"的那一刻，
 * 面板的 SSE 和轮询全在等这一刻，冻住了用户看到的就是"卡死"。
 */
export function findDesktopQQ({ hookDll = '', timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ items: [], error: 'only supported on Windows' });
      return;
    }
    const empty = (error) => resolve({ items: [], error });
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-Command', buildDesktopQQScript({ hookDll })], {
        encoding: 'utf8',
        windowsHide: true
      });
    } catch (error) {
      empty(String(error?.message ?? error));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ items: [], error: `检测电脑版 QQ 超时（>${timeoutMs}ms），按"没在跑"处理` });
    }, timeoutMs);
    if (timer.unref) timer.unref();
    child.on('error', (error) => {
      clearTimeout(timer);
      finish({ items: [], error: String(error?.message ?? error) });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const text = String(stdout || '').trim();
      if (!text) {
        finish({ items: [], error: String(stderr || 'PowerShell 没有返回结果').trim() });
        return;
      }
      try {
        const data = JSON.parse(text);
        const raw = data?.items;
        const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
        const items = list
          .map((it) => ({ pid: Number(it?.pid) || 0, path: String(it?.path || '') }))
          .filter((it) => it.pid > 0);
        finish({ items, error: String(data?.error || '').trim() });
      } catch {
        finish({ items: [], error: '无法解析电脑版 QQ 检测结果' });
      }
    });
  });
}

/**
 * 把一个路径归一成"它到底指向哪个目录/文件"。
 *
 * 为什么不能直接比 dirname 字符串：Windows 上同一个目录有太多写法 ——
 * 大小写、尾随反斜杠、正斜杠、8.3 短名（PROGRA~1）、junction 与符号链接。
 * 用户把 QQ 装在 D 盘用 junction 链过去，字符串判据就会把**同一份安装**判成两份，
 * 于是放行 → 注入撞上单实例 → "已启动但一直离线"；反过来也会把两份独立安装误拦。
 * realpathSync.native 会把短名、junction、符号链接全部展开成真正的长路径。
 */
function canonicalPath(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  const abs = path.resolve(raw);
  let real = abs;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    // 文件不存在 / 无权限：退回字符串归一，再差也比"原样比"强
  }
  return (real.replace(/[\\/]+$/, '') || real).toLowerCase();
}

/**
 * 两个路径是不是同一个磁盘文件。
 *
 * 路径归一相等还不足以说明"同一份安装"：硬链接、以及"两份 QQNT 目录只共享一个
 * QQ.exe"这种手工布置，路径不同但磁盘上是同一个文件 —— 那仍然是同一份客户端，
 * 再启动照样只激活旧窗口。Windows 上 stat 的 dev 是卷序列号、ino 是文件索引，
 * 取 bigint 避免 32 位截断后撞号。
 */
function sameDiskFile(a, b) {
  const ids = [a, b].map((p) => {
    try {
      const st = fs.statSync(path.resolve(String(p)), { bigint: true });
      return st.isFile() ? `${st.dev}:${st.ino}` : '';
    } catch {
      return '';
    }
  });
  return Boolean(ids[0]) && ids[0] === ids[1];
}

/**
 * 两个 QQ.exe 路径是不是同一份安装。预检、日志、提示文案共用这一套判据，
 * 免得"拦截用的判据"和"提示里说的判据"是两套。
 */
export function sameQQInstall(a, b) {
  const x = String(a || '').trim();
  const y = String(b || '').trim();
  if (!x || !y) return false;
  const dirX = canonicalPath(path.dirname(path.resolve(x)));
  const dirY = canonicalPath(path.dirname(path.resolve(y)));
  if (dirX && dirX === dirY) return true;
  return sameDiskFile(x, y);
}

/**
 * 这次启动会不会撞上正在跑的电脑版 QQ。
 *
 * 只拦一种情况：电脑版 QQ 用的**就是我们要注入的那一份安装**。
 * 理由 —— QQ NT 是单实例客户端，再执行一次同目录的 QQ.exe 只会把已开的窗口激活，
 * NapCatWinBootMain 注入不上就退出：面板显示"已启动"，实际永远离线，最难查的一类。
 * 两份独立安装（多复制一个 QQNT 目录）可以共存，这时只提示、不拦。
 *
 * 判据两条，命中任意一条即同一份安装：
 *   ① 归一化后的目录相同（realpath 展开 junction / 8.3 短名 / 大小写 / 尾随分隔符）
 *   ② QQ.exe 是同一个磁盘文件（硬链接、目录各放一份但共享同一个可执行文件）
 * 返回里带 reason，日志据此说明"凭什么判成同一份"，用户质疑时能自证。
 */
export function desktopQQConflict({ desktopQQ = [], qqExe = '' } = {}) {
  const target = String(qqExe || '').trim();
  if (!target) return null;
  const targetFile = path.resolve(target);
  const targetDirKey = canonicalPath(path.dirname(targetFile));
  const hits = [];
  let reason = '';
  for (const item of Array.isArray(desktopQQ) ? desktopQQ : []) {
    const p = String(item?.path || '').trim();
    if (!p) continue;                            // 拿不到路径就不判，宁可不拦
    const desktopFile = path.resolve(p);
    if (targetDirKey && canonicalPath(path.dirname(desktopFile)) === targetDirKey) {
      hits.push(item);
      reason = reason || 'same-dir';
      continue;
    }
    if (sameDiskFile(targetFile, desktopFile)) {
      hits.push(item);
      reason = reason || 'same-file';
    }
  }
  return hits.length ? { items: hits, qqExe: targetFile, reason } : null;
}