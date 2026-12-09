import fs from 'node:fs';
import path from 'node:path';

/**
 * 启动失败计数与回滚判定（P2-8，学自 Estrella rollback.mjs 的 decideStartFailure，2026-11-02）。
 *
 * 为什么要有这个文件：
 *   app.start() 失败目前只有一条路：console.error + exit(1)。用户看到窗口闪退，
 *   重启一次（第二次失败），再重启一次（第三次失败）——没有任何机制把这三次失败
 *   串起来想。而"连续失败"恰恰是最有信息量的信号：
 *     · 一次失败可能是网络抖动 / NapCat 没起来 / 端口被占 —— 重启能救。
 *     · 连续两次以上失败，大概率是**新装的这版有回归** —— 重启救不了，
 *       应该自动回退到上一版（或至少告诉用户"这是第 N 次了，不是抖动"）。
 *
 * 纪律（照搬 Estrella 的三条）：
 *   · 纯判据与副作用分开 —— decideStartFailure 只做算术，不碰文件；
 *     计数读写由 recordStartFailure/recordStartOk 包装，可注入 fs 供测试。
 *   · 阈值 FAILURE_THRESHOLD=2：第一次失败只计数（给抖动留一次机会），
 *     第二次失败就要行动。1 太灵敏（一次抖动就回滚），3 太迟钝（用户已经
 *     手动重启两轮、耐心耗光）。
 *   · 无上一版可回退（首装/同版本重装）→ terminal，不装作"还能回滚"。
 *
 * 我们的适配（与 Estrella 的差异）：
 *   · Estrella 有版本化目录（versions/）可切；QQagent 的安装器是单目录覆盖式，
 *     没有上一版目录可切。所以本模块现阶段只提供「判据 + 计数 + 记录」，
 *     action='rollback' 的执行者（换版本目录）留给未来引入版本化安装时接上；
 *     当前 server.js 对 rollback 的处理 = terminal + 醒目提示（把"连续失败"
 *     这条信息从闪退里捞出来交到用户手上）。
 *   · 计数文件放 data/ 而不是程序目录：程序目录升级会被覆盖，而"升级后连续
 *     启动失败"正是最需要这个计数的场景。
 */

export const FAILURE_THRESHOLD = 2;
export const STATE_FILE = 'boot-failures.json';
export const MAX_FILE_BYTES = 16 * 1024;

/**
 * 纯判据：这次启动失败之后该做什么。
 *
 * @param {object} opt
 * @param {string} opt.current 当前版本（package.json version）
 * @param {string|null} [opt.previous] 上一版（计数文件里记录的"上一个成功版本"）
 * @param {number} [opt.failures] 本次失败**之前**的连续失败次数
 * @param {boolean} [opt.previousValid] 上一版是否还有效（可用）
 * @returns {{action:'count'|'rollback'|'terminal', failures:number, current:string, previous:string|null, reason:string}}
 */
export function decideStartFailure({
  current = '',
  previous = null,
  failures = 0,
  previousValid = true,
} = {}) {
  const cur = typeof current === 'string' ? current.trim() : '';
  const prev = previous === null || previous === undefined ? '' : String(previous).trim();
  const n = Number.isInteger(failures) && failures >= 0 ? failures : 0;
  const next = n + 1;
  const base = { failures: next, current: cur, previous: prev || null };
  if (!cur) {
    return { ...base, action: 'terminal', reason: '没有当前版本号，无法判断' };
  }
  if (!prev || prev === cur) {
    return {
      ...base,
      action: next >= FAILURE_THRESHOLD ? 'terminal' : 'count',
      reason: '没有可回滚的上一版（首装或同版本运行）',
    };
  }
  if (!previousValid) {
    return { ...base, action: 'terminal', reason: `上一版 ${prev} 已不可用` };
  }
  if (next < FAILURE_THRESHOLD) {
    return { ...base, action: 'count', reason: `第 ${next} 次启动失败` };
  }
  return { ...base, action: 'rollback', reason: `连续 ${next} 次启动失败` };
}

/** 读计数文件（坏文件按空状态处理，不抛 —— 计数器自己不能成为新的故障点）。 */
export function readFailureState(dataDir, { fsApi = fs } = {}) {
  const file = path.join(dataDir, STATE_FILE);
  try {
    const stat = fsApi.statSync(file);
    if (stat.size > MAX_FILE_BYTES) return { failures: 0, lastVersion: null };
    const data = JSON.parse(fsApi.readFileSync(file, 'utf8'));
    const failures = Number.isInteger(data?.failures) && data.failures >= 0 ? data.failures : 0;
    const lastVersion = typeof data?.lastVersion === 'string' ? data.lastVersion : null;
    return { failures, lastVersion };
  } catch {
    return { failures: 0, lastVersion: null };
  }
}

/** 计一次失败（不动 success 记录里的 lastGoodVersion）。 */
export function recordStartFailure(dataDir, currentVersion, { fsApi = fs, now = Date.now() } = {}) {
  const file = path.join(dataDir, STATE_FILE);
  const prev = readFailureState(dataDir, { fsApi });
  const record = {
    schema: 1,
    failures: prev.failures + 1,
    lastVersion: String(currentVersion || ''),
    lastFailureAt: new Date(now).toISOString(),
  };
  try {
    fsApi.mkdirSync(dataDir, { recursive: true });
    fsApi.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
  } catch { /* 计数写不进不能挡住本来就失败的启动 */ }
  return record;
}

/** 启动成功：清零计数，并记录"上一个成功的版本"（未来回滚的候选目标）。 */
export function recordStartOk(dataDir, currentVersion, { fsApi = fs, now = Date.now() } = {}) {
  const file = path.join(dataDir, STATE_FILE);
  const prev = readFailureState(dataDir, { fsApi });
  const record = {
    schema: 1,
    failures: 0,
    lastVersion: String(currentVersion || ''),
    // 上一个**成功**跑起来的版本 ≠ 上一个失败的版本。回滚目标是前者。
    lastGoodVersion: String(currentVersion || ''),
    lastGoodAt: new Date(now).toISOString(),
    // 历史成功版本一并带走（供未来的回滚器挑选目标）
    history: Array.isArray(prev.history) ? [...new Set([...prev.history, String(currentVersion || '')])].slice(-10) : [String(currentVersion || '')],
  };
  try {
    fsApi.mkdirSync(dataDir, { recursive: true });
    fsApi.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
  } catch { /* 同上 */ }
  return record;
}
