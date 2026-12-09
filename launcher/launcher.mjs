#!/usr/bin/env node
// QQ Agent 启动器（版本化安装，2026-11-03）
//
// 为什么需要它：
//   版本化布局把「程序」和「用户数据」拆开了 —— versions/<v>/app 里是某一版的代码，
//   installRoot/current.json 是唯一指针。双击快捷方式之后，必须有人先把指针读出来、
//   确认那一版真的能起、起不来还要退回到上一版。这件事归启动器。
//
// 流程（顺序不能改，每一步都有理由）：
//   1. 抢 data/launcher.lock —— 连点两下图标不该起两个进程、两份日志、两次健康探测。
//   2. 先探端口 —— 已经有实例在跑就直接开窗（或明确告诉用户），不重复 spawn。
//   3. 读 current.json，校验那一版真的能起（package.json 在、版本号对、appId 对），
//      坏了就退 previous，都坏就报错退出 —— 绝不"猜一个目录起起看"。
//   4. spawn 共享 runtime 的 electron，argv 传真实版本程序目录。
//   5. 30 秒内轮询 /api/health，成功写回 health=ok 并清旧版本；失败按 decideAfterFailure
//      记账，够阈值就把指针切回 previous 再重试一次。
//
// 纪律：
//   · ELECTRON_RUN_AS_NODE 必须删掉再 spawn（实测：继承下来 electron 会以 node 模式跑，
//     import 'electron' 直接报 "does not provide an export named 'BrowserWindow'"）。
//   · 退出码是给 VBS 看的语义，不是给日志看的：0 成功 / 2 布局或指针不可用 /
//     3 已有实例 / 4 启动失败已记账 / 5 起来了但没确认健康。
//   · 日志一律落到 data/launcher-launch.log，绝不因为写日志失败而阻断启动。
//
// 用法：runtime\electron\QQ Agent.exe（ELECTRON_RUN_AS_NODE=1）launcher\launcher.mjs --install-root <dir>
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 判据从哪来：安装根下 launcher\install-layout.js（构建时从 src/ 复制过来）。
// 为什么 launcher 用自己那份而不是版本目录里的 src/install-layout.js ——
// 因为「判断某一版能不能起」这件事，不能依赖那一版自己的代码能不能加载。
// 版本目录坏了，launcher 还得能活着、还得能判、还得能退回上一版。
// 开发树里 launcher/install-layout.js 不存在，兜底去 src/ 拿同一份源码。
async function loadLayout() {
  const tried = [];
  for (const rel of ['./install-layout.js', '../src/install-layout.js']) {
    tried.push(rel);
    try { return await import(new URL(rel, import.meta.url).href); } catch {}
  }
  throw new Error('找不到 install-layout.js（试过 ' + tried.join('、') + '）—— 安装包不完整，请重新安装');
}

const {
  DEFAULT_APP_ID, versionsDirOf, currentFileOf, runtimeExeOf,
  readCurrentInfo, validateCurrent, effectiveProgram, listVersions, pruneVersions,
} = await loadLayout();

const HEALTH_TIMEOUT_MS = 30_000;
const HEALTH_INTERVAL_MS = 500;
const PROBE_TIMEOUT_MS = 2_500;
const LOCK_STALE_MS = 60_000;
const PORT_RANGE = 10;
const DEFAULT_PORT = 3210;
// 「端口是别人的」持续多久就认定我们已经桥接上去了。留 6 秒观察窗：
// 正常冷启动 electron 绑端口约 1~3 秒，超过这个数还没绑上就是不会绑了。
const BRIDGE_GRACE_MS = 6_000;
const FAILURE_THRESHOLD = 2;
const KEEP_VERSIONS = 3;

export const EXIT = Object.freeze({
  OK: 0,
  LAYOUT_BAD: 2,
  ALREADY_RUNNING: 3,
  START_FAILED: 4,
  UNHEALTHY: 5,
});

// ── 日志 ──────────────────────────────────────────────────────────────
export function makeLogger(dataDir) {
  const file = path.join(dataDir, 'launcher-launch.log');
  return function logLine(msg) {
    const line = '[launcher ' + new Date().toISOString() + '] ' + msg;
    try { console.error(line); } catch {}
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      // 日志不许无限长：超过 512KB 就只留尾部，否则一年后翻都翻不动
      try {
        const st = fs.statSync(file);
        if (st.size > 512 * 1024) {
          const tail = fs.readFileSync(file, 'utf8').slice(-256 * 1024);
          fs.writeFileSync(file, tail, 'utf8');
        }
      } catch {}
      fs.appendFileSync(file, line + '\n', 'utf8');
    } catch {}
  };
}

// ── 锁 ────────────────────────────────────────────────────────────────
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (err) { return err && err.code === 'EPERM'; }
}

export function acquireLock(dataDir, { now = Date.now() } = {}) {
  const file = path.join(dataDir, 'launcher.lock');
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch {}
  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now }));
    fs.closeSync(fd);
    return { ok: true, held: true, file };
  } catch (err) {
    if (!err || err.code !== 'EEXIST') return { ok: false, error: '启动锁抢不到：' + String(err && err.message ? err.message : err) };
  }
  // 已经有锁：要么真有一个启动器在跑（它自己会开窗），要么是崩溃留下的死锁
  let info = null;
  try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const fresh = info && Number.isFinite(Number(info.at)) && now - Number(info.at) < LOCK_STALE_MS;
  if (fresh && pidAlive(info && info.pid)) return { ok: true, held: false, file, reason: '另一个启动器正在启动（pid ' + info.pid + '）' };
  for (let i = 0; i < 2; i += 1) {
    try { fs.rmSync(file, { force: true }); } catch {}
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now }));
      fs.closeSync(fd);
      return { ok: true, held: true, file, recovered: true };
    } catch {}
  }
  return { ok: false, error: '启动锁抢不到（旧锁清不掉）：' + file };
}

export function releaseLock(file) {
  if (!file) return;
  try { fs.rmSync(file, { force: true }); } catch {}
}

// ── 健康探测 ──────────────────────────────────────────────────────────
export async function probeHealth(port, { fetchImpl = globalThis.fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl('http://127.0.0.1:' + port + '/api/health', { signal: ctrl.signal });
    const text = await res.text().catch(() => '');
    let body = null;
    try { body = JSON.parse(text); } catch {}
    return { ok: res.status === 200 && !!body && body.ok === true, status: res.status, body, text: String(text).slice(0, 500) };
  } catch (err) {
    return { ok: false, status: 0, body: null, error: String(err && err.message ? err.message : err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 端口上那个 pid 到底属于谁 —— 决定「已有实例在跑」该不该算数。
 *
 * 🔴 血案（2026-11-15，用户报「QQagent 打不开」）：开发树里 `node src/server.js`
 *   单独跑着一条后端（同样回 appId=com.qqagent.desktop / ok=true），launcher
 *   只看 /api/health 就判定「已有实例在跑」，EXIT.ALREADY_RUNNING 直接静默退出、
 *   **连窗口都不开**。用户看到的现象就是双击没反应 —— 但其实那个后端是不带
 *  Electron 壳的裸服务，永远不会有窗口。
 *
 * 判据：/api/health 的 pid 必须是 pkg 里写的那个可执行文件（runtime\electron\QQ Agent.exe）。
 * 拿不到命令行（权限/进程已退）就保守认为「是我们自己」—— 宁可少开一个窗口，
 * 也不要两个进程抢同一份 data/。
 */
export function pidsOwnedBy(pid, exeName, { spawnImpl = spawnSync } = {}) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return true;
  try {
    const r = spawnImpl('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "(Get-CimInstance Win32_Process -Filter 'ProcessId=" + n + "' -ErrorAction SilentlyContinue).ExecutablePath",
    ], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    const out = String((r && r.stdout) || '').trim();
    if (!out) return true;
    return path.basename(out).toLowerCase() === String(exeName).toLowerCase();
  } catch {
    return true;
  }
}

/** 在 base..base+9 里找已经在跑的实例（幂等启动，不是"再起一个"）。 */
export async function findRunning(basePort, opts = {}) {
  // ownedBy：给了就额外核对「端口主人的可执行文件是不是我们」。见 pidsOwnedBy 的血案注释。
  const ownedBy = typeof opts.ownedBy === 'string' && opts.ownedBy ? opts.ownedBy : '';
  for (let i = 0; i < PORT_RANGE; i += 1) {
    const port = basePort + i;
    const r = await probeHealth(port, opts);
    if (!(r.ok && r.body && r.body.appId === DEFAULT_APP_ID)) continue;
    if (ownedBy && !pidsOwnedBy(r.body.pid, ownedBy, opts.spawnImpl ? { spawnImpl: opts.spawnImpl } : {})) {
      continue; // 端口上是别人的裸后端：不算「已在跑」，继续找/继续起
    }
    return { port, body: r.body };
  }
  return null;
}

/**
 * 唤醒已经在后台跑着的桌面实例（例如窗口关进托盘、被最小化或被遮挡）。
 *
 * 🔴 血案（2026-12-09，用户报「桌面版 QQagent 启动不了」）：
 *   窗口 closeToTray 藏进托盘后，用户再双击桌面图标，launcher 探到端口 3210 已在跑
 *   就直接返回 EXIT.ALREADY_RUNNING，VBS 静默退出 —— 没有任何动作去把窗口拉出来，
 *   表现就是「双击完全没反应」。
 *
 * 两步唤醒：
 *   1. 快路径：POST /api/window/show（毫秒级，不额外起 Chromium 进程）。
 *   2. 兜底路径：兼容未重启/旧版本实例 —— 带同一份 QQ_AGENT_DATA_DIR 轻启一次
 *      exe [programRoot, '--focus-only']，借 Electron 单实例锁触发已有进程的
 *      second-instance → showWindow()。
 */
export async function wakeRunningInstance({
  port,
  installRoot = '',
  exe = '',
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  timeoutMs = PROBE_TIMEOUT_MS,
  log = () => {},
} = {}) {
  // 1. 快路径：本机 HTTP 唤醒
  if (Number.isInteger(Number(port)) && Number(port) > 0) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl('http://127.0.0.1:' + port + '/api/window/show', {
        method: 'POST',
        signal: ctrl.signal,
      });
      if (res && res.status === 200) {
        const text = await res.text().catch(() => '');
        let body = null;
        try { body = JSON.parse(text); } catch {}
        if (body && body.ok === true) return { ok: true, via: 'http' };
      }
    } catch {
      // 走兜底路径
    } finally {
      clearTimeout(timer);
    }
  }

  // 2. 兜底路径：借 Electron 单实例锁触发已有实例的 second-instance
  const targetExe = exe || (installRoot ? runtimeExeOf(installRoot) : '');
  if (!targetExe || !fs.existsSync(targetExe)) {
    return { ok: false, error: 'HTTP 唤醒不可用且找不到可执行文件' };
  }
  const plan = installRoot ? resolveProgram(installRoot) : null;
  const programRoot = plan && plan.ok ? plan.programRoot : '';
  if (!programRoot) {
    return { ok: false, error: 'HTTP 唤醒不可用且找不到可用版本目录' };
  }
  try {
    const env = buildChildEnv({ installRoot, programRoot });
    const child = spawnImpl(targetExe, [programRoot, '--focus-only'], {
      cwd: programRoot,
      env,
      detached: true,
      windowsHide: false,
      stdio: 'ignore',
    });
    if (child && typeof child.on === 'function') {
      child.on('error', (err) => log('唤醒探针启动错误：' + String(err && err.message ? err.message : err)));
    }
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, via: 'second-instance' };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

/** 等新进程通过健康检查：返回 {ok, port, body} 或 {ok:false, error}。 */
export async function waitHealthy(basePort, {
  timeoutMs = HEALTH_TIMEOUT_MS,
  intervalMs = HEALTH_INTERVAL_MS,
  probe = probeHealth,
  child = null,
  ownedBy = '',
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const deadline = now() + timeoutMs;
  let last = '还没探测';
  // 第一次撞见「端口上是别人的进程」的时刻。连续 BRIDGE_GRACE_MS 都这样，
  // 说明我们 spawn 的 electron 已经桥接上去了（它不抢端口，只开窗接上），
  // 这时算成功 —— 否则用户得白等满 HEALTH_TIMEOUT_MS 才见窗口。
  let foreignSince = null;
  while (now() < deadline) {
    if (child && child.exitCode !== null && child.exitCode !== undefined) {
      return { ok: false, error: '进程提前退出（exitCode ' + child.exitCode + '）' };
    }
    for (let i = 0; i < PORT_RANGE; i += 1) {
      const port = basePort + i;
      const r = await probe(port);
      if (!(r.ok && r.body && r.body.appId === DEFAULT_APP_ID)) {
        last = '端口 ' + port + '：' + (r.error || ('HTTP ' + r.status));
        continue;
      }
      // 判「起好了」最准的判据：/api/health 回的 pid 是不是我们刚 spawn 的这个。
      // electron/main.js 里 core 是同一进程内 import 的，服务就在 electron 主进程里——
      // 所以 body.pid === child.pid 才是「我们自己起来了」，不是别人占着端口在回话。
      //
      // 这里刻意不用 pidsOwnedBy（查命令行要开 powershell，一次 1~2 秒）：
      // 放在 500ms×10 端口的轮询里会把 30 秒超时全吃掉——实测就是这么误判的。
      if (child && child.pid && Number(r.body.pid) !== Number(child.pid)) {
        // 别人（通常是 dev 树裸跑的 node src/server.js）在回话。
        // child 还活着 → 它拿不到单实例锁，会走 resolveAndLoad() 接上这个端口开窗，
        // 也就是「桥接」。给它 BRIDGE_GRACE_MS 的观察窗口（万一它只是慢半拍、
        // 稍后自己绑上端口），确定桥接了就直接认成功，不让用户干等 30 秒。
        if (foreignSince === null) foreignSince = now();
        else if (now() - foreignSince >= BRIDGE_GRACE_MS) {
          return { ok: true, bridged: true, port, body: r.body };
        }
        last = '端口 ' + port + '：回话的是 pid ' + r.body.pid + '（不是我们起的 ' + child.pid + '）';
        continue;
      }
      if (child && child.pid) return { ok: true, port, body: r.body };
      if (ownedBy && !pidsOwnedBy(r.body.pid, ownedBy)) {
        last = '端口 ' + port + '：被非本程序进程占用（pid ' + r.body.pid + '）';
        continue;
      }
      return { ok: true, port, body: r.body };
    }
    await sleep(intervalMs);
  }
  return { ok: false, error: timeoutMs + 'ms 内没有通过 /api/health（最后一次：' + last + '）' };
}

// ── 指针读写 ──────────────────────────────────────────────────────────
/** 原子写 current.json（tmp + fsync + rename）。指针写坏 = 用户没有能起的版本。 */
export function writeCurrentAtomic(file, record) {
  const dir = path.dirname(file);
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  const text = JSON.stringify(record, null, 2) + '\n';
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function patchCurrent(installRoot, patch, log) {
  const file = currentFileOf(installRoot);
  let base = {};
  try { base = readCurrentInfo(installRoot) || {}; } catch (err) {
    if (log) log('current.json 读不出来，按空记录改：' + String(err && err.message ? err.message : err));
  }
  const next = { schema: 1, ...base, ...patch, updatedAt: new Date().toISOString() };
  try { writeCurrentAtomic(file, next); return next; } catch (err) {
    if (log) log('写 current.json 失败：' + String(err && err.message ? err.message : err));
    return null;
  }
}

/**
 * 启动失败之后该做什么。三个出口：
 *   count     —— 还没到阈值，记账、保持指针，让用户再试一次（给抖动一次机会）
 *   rollback  —— 到阈值且上一版可用，切指针
 *   terminal  —— 到阈值但没有可回退的版本（首装就坏），别假装能救
 * 阈值 2 的理由：一次失败可能是端口/杀软/临时文件，连续两次才是"这版真的起不来"。
 */
export function decideAfterFailure({ current = '', previous = null, failures = 0, threshold = FAILURE_THRESHOLD, previousValid = true } = {}) {
  const next = Number(failures) + 1;
  const hasPrev = typeof previous === 'string' && previous.trim() !== '' && previous.trim() !== String(current).trim();
  if (!current) return { action: 'terminal', failures: next, reason: 'current.json 没有指向任何版本 —— 请重新安装' };
  if (!hasPrev) {
    return next >= threshold
      ? { action: 'terminal', failures: next, reason: '连续 ' + next + ' 次启动失败，且没有可回退的上一版 —— 请重新安装或反馈' }
      : { action: 'count', failures: next, reason: '这一版启动失败（第 ' + next + ' 次）' };
  }
  if (!previousValid) {
    return { action: 'terminal', failures: next, reason: '上一版 ' + previous + ' 的目录也已不可用，回退救不了 —— 请重新安装或反馈' };
  }
  if (next < threshold) return { action: 'count', failures: next, reason: '这一版启动失败（第 ' + next + ' 次，再失败一次将回退到 ' + previous + '）' };
  return { action: 'rollback', failures: next, reason: '连续 ' + next + ' 次启动失败，回退到 ' + previous, previous };
}

// ── 子进程环境 ────────────────────────────────────────────────────────
/**
 * 显式给子进程指定五个路径。不靠 cwd 或相对路径猜 —— 版本目录只读、
 * 用户数据在安装根、共享资源在安装根，三者必须在环境变量里说清楚。
 */
export function buildChildEnv({ baseEnv = process.env, installRoot, programRoot } = {}) {
  const env = { ...baseEnv };
  // 一旦继承，electron 会以 node 模式跑、不开窗（实测踩过）
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  env.QQ_AGENT_DATA_DIR = path.join(installRoot, 'data');
  env.QQ_AGENT_WORK_ROOT = path.join(installRoot, 'dsh-work');
  env.QQ_AGENT_WORKSPACE = path.join(installRoot, 'workspace');
  env.QQ_AGENT_SNOWLUMA_DIR = path.join(installRoot, 'snowluma');
  env.QQAGENT_INSTALL_ROOT = installRoot;
  if (programRoot) env.QQAGENT_PROGRAM_ROOT = programRoot;
  // 引擎（rvc / svc / ddsp-svc / diffsinger 系列 / gpt-sovits 系列 / songs）放在安装根下共享，
  // 不跟版本目录走 —— 否则每升一版都要把几十 GB 的引擎再复制/链接一份，
  // 忘了就是「重启后语音唱歌全哑」。src/config.js 的 ENGINE_ROOT 优先读这个变量。
  env.QQAGENT_ENGINE_ROOT = path.join(installRoot, 'engines');
  return env;
}

/** 从 data/config.json 读端口（读不到就用 3210，和 app 的默认一致）。 */
export function readBasePort(dataDir) {
  try {
    const cfg = JSON.parse(String(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).replace(/^\uFEFF/, ''));
    const p = Number(cfg?.server?.port);
    if (Number.isInteger(p) && p >= 1024 && p <= 65535) return p;
  } catch {}
  return DEFAULT_PORT;
}

// ── 版本判定 ──────────────────────────────────────────────────────────
/**
 * 决定该起哪个版本目录。三态：
 *   ok         —— 指针或兜底扫目录找到了可用版本
 *   fallback   —— 指针坏了/指坏了，用 previous，仍算能起
 *   unavailable—— 一个能起的都没有（首装没装完、目录被删）
 */
export function resolveProgram(installRoot, { expectedAppId = DEFAULT_APP_ID } = {}) {
  const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
  let record = null;
  let readError = '';
  try { record = readCurrentInfo(installRoot); } catch (err) {
    readError = String(err && err.message ? err.message : err);
  }
  if (record) {
    const eff = effectiveProgram({ installRoot, record, expectedAppId, exists });
    if (eff.ok) return { ...eff, record, readError };
    // 指针里的两个版本都不行：不要就此放弃，目录里可能装着新版本（升级中断在写指针之前）
    const listed = listVersions(installRoot);
    if (listed.length) {
      const top = listed[listed.length - 1];
      const v = validateCurrent({ installRoot, record: { schema: 1, current: top.version, previous: null }, expectedAppId, exists });
      if (v.ok) return { ...v, fallback: true, record, readError, reason: '指针不可用（' + eff.error + '），改用目录里最高的 ' + top.version };
    }
    return { ok: false, error: eff.error, record, readError };
  }
  const listed = listVersions(installRoot);
  if (!listed.length) {
    return { ok: false, error: '没有可用的版本目录（' + versionsDirOf(installRoot) + '）' + (readError ? '；current.json 也读不出来：' + readError : '') };
  }
  const top = listed[listed.length - 1];
  return {
    ok: true, programRoot: top.programRoot, version: top.version, appId: top.appId || expectedAppId,
    fallback: true, record: null, readError,
    reason: readError ? 'current.json 读不出来（' + readError + '），按目录里最高的 ' + top.version + ' 启动' : '没有 current.json，按目录里最高的 ' + top.version + ' 启动',
  };
}

/** 只留 current / previous / 最新一版，其余删掉（best-effort，删不掉不阻断启动）。 */
export function pruneOldVersions(installRoot, record, log = () => {}) {
  const listed = listVersions(installRoot).map((v) => v.version);
  if (listed.length <= KEEP_VERSIONS) return { removed: [], failed: [] };
  const keep = new Set();
  const cur = record && typeof record.current === 'string' ? record.current.trim() : '';
  const prev = record && typeof record.previous === 'string' ? record.previous.trim() : '';
  if (cur) keep.add(cur);
  if (prev) keep.add(prev);
  for (let i = listed.length - 1; i >= 0 && keep.size < KEEP_VERSIONS; i -= 1) keep.add(listed[i]);
  const result = pruneVersions(installRoot, { keep: [...keep] });
  if (result.removed.length) log('清理旧版本：' + result.removed.join('、'));
  for (const f of result.failed) log('旧版本 ' + f.version + ' 删不掉（' + f.error + '），留着不影响启动');
  return result;
}

// ── 杀进程树 ──────────────────────────────────────────────────────────
export function killTree(pid, { log = () => {} } = {}) {
  if (process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL'); return true; } catch {}
    try { process.kill(pid, 'SIGKILL'); return true; } catch { return false; }
  }
  try {
    const r = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    r.on('error', () => {});
    return true;
  } catch (err) {
    log('taskkill 失败：' + String(err && err.message ? err.message : err));
    return false;
  }
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* 启动器是单线程一次性进程，忙等不影响别人 */ }
}

// ── 主流程 ────────────────────────────────────────────────────────────
async function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const argOf = (name) => {
    const i = process.argv.indexOf(name);
    return i >= 0 && process.argv[i + 1] ? String(process.argv[i + 1]) : '';
  };
  const installRoot = path.resolve(argOf('--install-root') || path.resolve(here, '..'));
  const dataDir = path.join(installRoot, 'data');
  const log = makeLogger(dataDir);
  const attempt = Number(process.env.QQAGENT_LAUNCH_ATTEMPT) || 1;

  log('启动请求：installRoot=' + installRoot + ' attempt=' + attempt);

  const lock = acquireLock(dataDir);
  if (!lock.ok) { log(lock.error); return EXIT.LAYOUT_BAD; }
  if (!lock.held) { log(lock.reason + '，交给它开窗'); return EXIT.OK; }

  try {
    const basePort = readBasePort(dataDir);

    // 端口主人核对：只有「我们自己那个 exe」在回 /api/health 才算已有实例。
    // 开发树里裸跑的 `node src/server.js` 也回 appId，若不核对就会被误判成
    // 「已有实例在跑」→ 静默退出 → 用户双击没反应（2026-11-15 事故）。
    const exe = runtimeExeOf(installRoot);
    const exeName = path.basename(exe);

    // 2. 已经有实例在跑：不重复起，但必须唤醒已有实例的主窗口（否则关到托盘后再双击会完全没反应）
    const running = await findRunning(basePort, { ownedBy: exeName });
    if (running) {
      const woke = await wakeRunningInstance({ port: running.port, installRoot, exe, log });
      log('已有实例在跑（端口 ' + running.port + '，v' + (running.body.version || '?') + '），'
        + (woke.ok ? ('已唤醒主窗口（' + woke.via + '）') : ('不重复启动；唤醒主窗口失败：' + (woke.error || '未知原因'))));
      return EXIT.ALREADY_RUNNING;
    }

    // 3. 该起哪一版
    const plan = resolveProgram(installRoot);
    if (!plan.ok) { log('没有可用的程序目录：' + plan.error); return EXIT.LAYOUT_BAD; }
    if (plan.reason) log(plan.reason);
    log('选定版本 v' + plan.version + '（' + plan.programRoot + '）' + (plan.fallback ? ' [回退]' : ''));

    if (!fs.existsSync(exe)) { log('共享运行时不存在：' + exe); return EXIT.LAYOUT_BAD; }

    const env = buildChildEnv({ installRoot, programRoot: plan.programRoot });
    const outFile = path.join(dataDir, 'launcher-app.log');
    let outFd = null;
    try { fs.mkdirSync(dataDir, { recursive: true }); outFd = fs.openSync(outFile, 'a'); } catch {}
    const stdio = outFd === null ? 'ignore' : ['ignore', outFd, outFd];

    // 4. 起
    let child;
    try {
      child = spawn(exe, [plan.programRoot], {
        cwd: plan.programRoot,
        env,
        detached: true,
        windowsHide: false,
        stdio,
      });
    } catch (err) {
      log('spawn 失败：' + String(err && err.message ? err.message : err));
      return EXIT.START_FAILED;
    }
    const pid = child.pid;
    child.on('error', (err) => log('子进程错误：' + String(err && err.message ? err.message : err)));
    log('已启动 pid=' + pid + '（exe=' + exe + '）');
    if (child.unref) child.unref();

    // 5. 等健康（必须是我们自己的 exe 在回，别把占着端口的裸后端当成起好了）
    const health = await waitHealthy(basePort, { child, ownedBy: exeName });
    if (health.ok) {
      try { if (outFd !== null) fs.closeSync(outFd); } catch {}
      patchCurrent(installRoot, {
        schema: 1, current: plan.version,
        previous: plan.record && plan.record.previous !== plan.version ? (plan.record.previous || null) : (plan.record?.previous ?? null),
        health: 'ok', failures: 0,
      }, log);
      log(health.bridged
        ? ('启动成功（桥接）：端口 ' + health.port + ' 上已有后端 pid ' + health.body.pid
          + '，本进程 pid ' + pid + ' 已开窗接上它')
        : ('启动成功：v' + plan.version + ' 端口 ' + health.port));
      pruneOldVersions(installRoot, { current: plan.version, previous: plan.record?.previous || null }, log);
      return EXIT.OK;
    }

    // 6. 失败：杀掉可能半死的进程，记账，按判据决定是否回退
    log('健康检查失败：' + health.error);

    // 6a. 特判「端口被别人占着，但我们自己的进程活着且已开窗」。
    //     场景：开发树裸跑的 node src/server.js 占着 3210，我们 spawn 的 electron
    //     拿不到单实例锁 → 它不成为服务宿主，而是 resolveAndLoad() 接上那个端口开窗。
    //     这时候 pid 还活着、窗口也弹出来了，判「启动失败」并 killTree 是把用户的
    //     窗口直接砍掉 —— 比不开窗更糟。这种情形按「已启动（桥接已有服务）」算成功。
    if (pid && pidAlive(pid)) {
      const adopted = await findRunning(basePort, { ownedBy: '' });
      if (adopted) {
        try { if (outFd !== null) fs.closeSync(outFd); } catch {}
        patchCurrent(installRoot, {
          schema: 1, current: plan.version,
          previous: plan.record && plan.record.previous !== plan.version ? (plan.record.previous || null) : (plan.record?.previous ?? null),
          health: 'ok', failures: 0,
        }, log);
        log('已桥接端口 ' + adopted.port + ' 上的既有后端（pid ' + adopted.body.pid + '），'
          + '本进程 pid ' + pid + ' 已开窗；判定为启动成功');
        return EXIT.OK;
      }
    }

    if (pid) { killTree(pid, { log }); sleepSync(400); }
    try { if (outFd !== null) fs.closeSync(outFd); } catch {}

    const failures = Number(plan.record?.failures) || 0;
    let previousValid = false;
    const prevVersion = plan.record && typeof plan.record.previous === 'string' ? plan.record.previous.trim() : '';
    if (prevVersion && prevVersion !== plan.version) {
      previousValid = validateCurrent({ installRoot, record: { schema: 1, current: prevVersion, previous: null }, expectedAppId: DEFAULT_APP_ID }).ok;
    }
    const verdict = decideAfterFailure({
      current: plan.version, previous: prevVersion || null, failures, previousValid,
    });
    patchCurrent(installRoot, { schema: 1, current: plan.version, failures: verdict.failures, health: 'failed' }, log);
    log('判定：' + verdict.action + ' —— ' + verdict.reason);

    if (verdict.action !== 'rollback') return EXIT.START_FAILED;
    if (attempt >= 2) { log('已经回退过一次，不再循环（连续两次回退都起不来，说明上一版也有问题）'); return EXIT.START_FAILED; }

    // 切指针重试一次：先把指向改掉，再递归起自己
    patchCurrent(installRoot, {
      schema: 1, current: verdict.previous, previous: plan.version, health: 'pending', failures: 0,
    }, log);
    log('指针已切到 v' + verdict.previous + '，重试一次');
    releaseLock(lock.file);
    const retry = spawn(process.execPath, [...process.argv.slice(1), '--install-root', installRoot], {
      cwd: installRoot,
      env: { ...process.env, QQAGENT_LAUNCH_ATTEMPT: '2' },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    if (retry.unref) retry.unref();
    return EXIT.START_FAILED;
  } finally {
    releaseLock(lock.file);
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().then((code) => process.exit(code)).catch((err) => {
    try { console.error('[launcher] 未捕获错误：' + String(err && err.stack ? err.stack : err)); } catch {}
    process.exit(EXIT.LAYOUT_BAD);
  });
}
