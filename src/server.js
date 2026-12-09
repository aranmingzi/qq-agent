// 🔴 时区铁律（记忆系统 00 铁律 0.5 / 01 第六节）：
//   服务器系统时区是 UTC，但用户在**中国（UTC+8）** —— 所有面向用户的时间必须是北京时间。
//   TZ 必须在任何 new Date() 之前设置，且 ESM 的 import 会先于模块体执行，
//   所以这三行放在**所有 import 之上**。
process.env.TZ = process.env.TZ || 'Asia/Shanghai';
// headless 入口：node src/server.js（不带 Electron 窗口，浏览器访问控制台）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { decideStartFailure, readFailureState, recordStartFailure, recordStartOk } from './boot-rollback.js';
// 语音包资产自愈：2026-11-07 那场事故（50GB 引擎与语音包被清空）之后加的保险。
// 目录被清空/残缺时自动从 %APPDATA%\QQAgentAssets 还原；完好时只做一次计数，不复制任何文件。
import { ensureAssets } from './asset-vault.js';
// 终端日志脱敏：不展示群聊/好友信息（群名/群号/昵称/QQ号/正文），只留运行状态。
// headless 启动路径同样要在 createApp 之前装。
import { installTerminalLogFilter } from './terminal-log-filter.js';
installTerminalLogFilter();

process.on('unhandledRejection', (error) => console.error('[未处理异常]', error));
process.on('uncaughtException', (error) => console.error('[未捕获异常]', error));

// P2-8（2026-11-02，学 Estrella rollback.mjs）：启动失败不再只是 exit(1)。
// 一次失败可能是抖动，连续失败大概率是新版本回归 —— 计数 + 判定，把这条信息
// 从"窗口闪退"里捞出来。我们没有版本化目录可切，rollback 动作现阶段等价于
// terminal + 醒目提示（告诉用户回退旧安装包/带日志反馈，而不是继续无望地重启）。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = String(pkg?.version || '');
// 计数文件必须和运行实例的 data 目录同一个 —— 测试/便携跑在 QQ_AGENT_DATA_DIR 时
// 不能把状态写进程序目录（那是另一个实例的家）。
const DATA_DIR = process.env.QQ_AGENT_DATA_DIR || path.join(ROOT, 'data');

/**
 * 启动失败的唯一出口。
 *
 * 🔴 铁律：**所有**启动失败都必须走这里，退出码必须是 1。
 * 反例（2026-11-02 实测）：createApp() 在构造期同步抛错（比如 data 目录不是目录），
 * 它抛在 promise 链之外，只被顶层 uncaughtException 打一行日志就没了 ——
 * 进程以 exit 0 结束、失败计数不涨、用户看到的既不是成功也不是明确的失败。
 * 下面把 createApp() 一起圈进 try 里，就是为了堵这个洞。
 */
function failStartup(error) {
  console.error('[启动失败]', error);
  try {
    const state = readFailureState(DATA_DIR);
    const verdict = decideStartFailure({
      current: VERSION,
      previous: state.lastVersion,
      failures: state.failures,
    });
    recordStartFailure(DATA_DIR, VERSION);
    if (verdict.action === 'rollback') {
      console.error(`[boot] ⛔ ${verdict.reason}（v${VERSION}）—— 重启救不了：请回退到上一个能用的安装包，或携带日志反馈。`);
    } else if (verdict.action === 'terminal') {
      console.error(`[boot] ⛔ ${verdict.reason} —— 请携带日志反馈。`);
    } else {
      console.error(`[boot] ${verdict.reason}。再失败一次将升级处理。`);
    }
  } catch { /* 判定失败不改变退出码 */ }
  process.exit(1);
}

async function boot() {
  // 先自愈资产再建 app：音色/声库缺了的话，createApp 里的引擎探测会一路报「找不到权重」，
  // 用户看到的就是「角色音色又不能用了」。这里要赶在它前面。
  try {
    const r = ensureAssets({ log: (m) => console.log(m) });
    if (r && r.restored && r.restored.length) {
      console.log(`[boot] 已从保险库还原 ${r.restored.length} 份语音包资产：${r.restored.join(', ')}`);
    } else if (r && r.error) {
      console.error('[boot] 语音包资产自愈检查失败（不影响启动）：' + r.error);
    }
  } catch (error) {
    console.error('[boot] 语音包资产自愈异常（不影响启动）：', error && error.message ? error.message : error);
  }

  let app;
  try {
    app = createApp();
  } catch (error) {
    return failStartup(error);
  }
  let port;
  try {
    port = await app.start();
  } catch (error) {
    return failStartup(error);
  }
  // start() 有两种「没起来」的返回：
  //   · 裸 return（历史路径，理论上还存在）→ undefined
  //   · 单实例锁被拒 → { ok:false, refused:true, port:null, ownerPid, reason }
  // 两种都不能当成功。以前这里无条件 recordStartOk + 打「启动成功（port undefined）」，
  // 失败计数被清零、调用方拿到 undefined 再拼 URL —— Electron 那边就是永久白屏。
  const startPort = typeof port === 'number' ? port : Number(port?.port ?? NaN);
  if (!Number.isInteger(startPort) || startPort <= 0) {
    const refused = port && typeof port === 'object' ? port : null;
    if (refused?.refused) {
      // 被拒绝是「设计内的结局」，不是崩溃：不涨失败计数，也不 exit(1)。
      console.error(`[boot] 未启动：${refused.reason || '单实例锁被拒'}${refused.ownerPid ? `（占用进程 pid ${refused.ownerPid}）` : ''}`);
      return app;
    }
    return failStartup(new Error(`start() 没有返回可用端口：${JSON.stringify(port)}`));
  }
  recordStartOk(DATA_DIR, VERSION);
  console.log(`[boot] 启动成功（v${VERSION}，port ${startPort}）—— 失败计数已清零`);
  return app;
}

const appRef = { current: null };
boot().then((app) => { appRef.current = app; });

process.on('SIGINT', async () => {
  console.log('退出中…');
  if (appRef.current) await appRef.current.stop();
  process.exit(0);
});
