// 重启兜底看守（独立进程）。
//
// 为什么要有这个文件：armRestartWatchdog() 以前是 spawn 一条 cmd 命令串
//   timeout /t 30 /nobreak >nul & taskkill /F /PID <pid> /T ... & start "" wscript.exe QQAgent.vbs
// 两个坑，2026-11-04 真机事故一次踩齐：
//   1) taskkill 带 /T 会沿 PPID 邻接表连看守自己一起杀 —— 看守是本进程 spawn 的 cmd，
//      detached 只改控制台/作业对象、不改父子关系。看守死在 taskkill 那一步，
//      后面的 start 在同一条 & 链里，永远轮不到执行。重启后面板里一个进程都没有。
//   2) cmd 的 timeout.exe 依赖控制台输入句柄。detached + stdio:'ignore' 下它拿不到 stdin，
//      行为不可靠（实测：看守进程活着、timeout.exe 没在跑、也没往下走到 start，
//      系统里留下 7 个挂了一天多的僵尸 cmd）。
// 所以改成用 Node 自己写这个看守：定时用 setTimeout，杀进程用异步 taskkill（不带 /T），
// 拉起用 wscript 跑安装根的 launcher。每一步都写日志，出问题能直接看出来卡在哪。
//
// 用法（由 src/app.js 的 armRestartWatchdog 拉起，也可以手工跑）：
//   node src/restart-watchdog.mjs --pid 1234 --install-root "C:\...\QQAgent" [--wait 30000]
// 退出码：0 已接管并尝试拉起；1 参数不对。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function argOf(name, dflt = '') {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
}

const targetPid = Number(argOf('pid', '0')) || 0;
const installRoot = String(argOf('install-root', '')).trim();
const waitMs = Math.max(0, Number(argOf('wait', '30000')) || 0);
const dataDir = String(process.env.QQ_AGENT_DATA_DIR || (installRoot ? path.join(installRoot, 'data') : path.join(ROOT, 'data'))).trim();
const LOG_FILE = path.join(dataDir, 'launcher-watchdog.log');

function log(msg) {
  const line = `[看门  ${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch {
    // 日志写不进去不能挡住重启本身
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 异步 taskkill（不带 /T：/T 会把看守自己一起带走，见文件头注释）。 */
function killPid(pid) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      finish({ ok: false, reason: String(error?.message ?? error) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, reason: 'taskkill 超时' });
    }, 10000);
    if (timer.unref) timer.unref();
    child.on('error', (error) => { clearTimeout(timer); finish({ ok: false, reason: String(error?.message ?? error) }); });
    child.on('close', (code) => { clearTimeout(timer); finish({ ok: code === 0, code }); });
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 端口是否还在监听：用 net.connect 探一下，比 netstat 解析稳。 */
function portListening(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    import('node:net').then(({ connect }) => {
      const sock = connect({ host: '127.0.0.1', port });
      const done = (v) => { try { sock.destroy(); } catch { /* ignore */ } finish(v); };
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
    }).catch(() => finish(false));
    setTimeout(() => finish(false), timeoutMs + 300);
  });
}

function launch() {
  // 和桌面快捷方式同一条路：wscript 跑安装根的 QQAgent.vbs（它会再调 launcher.mjs）。
  // 开发树没有 vbs，就回到「启动QQagent.bat」——绝不能拿自己的 process.argv 当启动目标，
  // 否则看守会把自己重新拉一遍（实测：日志里出现第二次「布防」，无限递归）。
  const vbs = installRoot ? path.join(installRoot, 'launcher', 'QQAgent.vbs') : '';
  const wscriptExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
  const useVbs = !!(vbs && fs.existsSync(vbs));
  let exe;
  let args;
  let env = { ...process.env };
  if (useVbs) {
    exe = wscriptExe;
    args = [vbs];
  } else {
    const bat = path.join(ROOT, '启动QQagent.bat');
    if (fs.existsSync(bat)) {
      // 用 cmd /c 跑 bat；清掉 ELECTRON_RUN_AS_NODE，否则 electron 会以 node 模式跑、没窗口。
      exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
      args = ['/d', '/s', '/c', `"${bat}"`];
      delete env.ELECTRON_RUN_AS_NODE;
    } else {
      // 什么都没有就当开发树、用 electron 起当前工作目录。
      const electronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
      exe = fs.existsSync(electronExe) ? electronExe : process.execPath;
      args = [ROOT];
      delete env.ELECTRON_RUN_AS_NODE;
    }
  }
  try {
    const child = spawn(exe, args, {
      cwd: installRoot || ROOT,
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
    return { ok: true, exe, pid: child.pid };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), exe };
  }
}

async function main() {
  if (!targetPid) {
    log('参数缺 --pid，退出');
    process.exitCode = 1;
    return;
  }
  log(`布防：目标 pid=${targetPid}，${Math.round(waitMs / 1000)}s 后兜底；installRoot=${installRoot || '(开发树)'}`);
  await sleep(waitMs);

  if (!pidAlive(targetPid)) {
    // 正常路径：宿主自己换进程成功，本进程已退。什么都不用做。
    log(`目标 pid=${targetPid} 已不在，优雅路径成功，看守退出`);
    return;
  }
  log(`目标 pid=${targetPid} 还活着，强杀（不带 /T，避免把自己一起带走）`);
  const killed = await killPid(targetPid);
  log(killed.ok ? '强杀成功' : `强杀未成功：${killed.reason || ('exit ' + killed.code)}`);

  // 等端口真正释放，否则 launcher 会以为"已有实例在跑"直接退出。
  for (let i = 0; i < 40; i += 1) {
    const alive = pidAlive(targetPid);
    const busy = await portListening(3210);
    if (!alive && !busy) break;
    await sleep(250);
  }

  const launched = launch();
  if (launched.ok) log(`已拉起：${launched.exe} pid=${launched.pid}`);
  else log(`拉起失败：${launched.reason}（exe=${launched.exe}）`);
}

main().catch((error) => {
  log(`看守自身异常：${error?.message ?? error}`);
  process.exitCode = 1;
});
