// stopNapcatProcessesAsync 专项测试（2026-11-02 restart 卡死修复）
//
// 钉的是：restart() 用同步 spawnSync 杀 QQ 进程树时，事件循环被冻住，
// 叠加杀树瞬间 UIA 跨进程 COM 孤儿调用 → 主线程永久死锁。
// 异步版的关键性质：
//   ① spawn（非 spawnSync）：等待期间事件循环必须活着
//   ② 超时有界：PowerShell 挂了也要在 timeoutMs 内返回
//   ③ 结果结构与同步版一致（killed/matched/ports/errors/stopped）
//   ④ 非法/空场景不抛异常，返回 errors 留痕
//
// ⚠ 本机可能跑着真实 QQ+NapCat：kill=true 的脚本会按"注入模块"判据杀掉它。
//   所以本测试绝不用默认 snowluma 目录；且断言不依赖 killed/stopped 的机器状态。
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stopNapcatProcessesAsync } from '../src/napcat-process.js';

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-napcatasync-'));
const write = (dir, name, data) => {
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config', name), JSON.stringify(data, null, 2), 'utf8');
};

// ── ① 等待期间事件循环必须活着 ──────────────────────────────────────────
// 正常跑一轮（大概率查不到进程就结束），期间 setInterval 必须照常触发。
// 事件循环被冻（spawnSync 时代的老病）的话 ticks 会停在 0~2。
{
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 50);
  const dir = mk();
  write(dir, 'onebot11.json', { network: { httpServers: [{ enable: true, port: 39977 }], websocketServers: [] } });
  const t0 = Date.now();
  const r = await stopNapcatProcessesAsync({ dir, ports: [39977] });
  clearInterval(timer);
  const elapsed = Date.now() - t0;
  // 判据要跟"等了多久"挂钩：PowerShell 快的时候（机器空闲、进程少）整轮只要 300ms，
  // 那时 50ms 的 interval 本来就只有 6 次，写死 >5 会随机挂 —— 2026-11-20 实测
  // 旧判据在一次 296ms 的等待上判失败（ticks=5），而事件循环其实是活的。
  // 冻结的真实特征是 ticks 停在 0~2（一次都没跑），所以按 elapsed 算最低次数。
  const expectTicks = Math.max(3, Math.floor(elapsed / 50) - 1);
  assert.ok(ticks >= expectTicks, `事件循环冻结了！ticks=${ticks} elapsed=${elapsed}ms（至少要 ${expectTicks} 次）`);
  assert.ok(Array.isArray(r.errors), 'errors 要是数组');
  console.log(`[1] 事件循环存活 OK（ticks=${ticks}, elapsed=${elapsed}ms）`);
}

// ── ② 超时有界：1ms 预算下必须立刻返回，错误留痕 ────────────────────────
{
  const dir = mk();
  write(dir, 'onebot11.json', { network: { httpServers: [{ enable: true, port: 39979 }], websocketServers: [] } });
  const t0 = Date.now();
  const r = await stopNapcatProcessesAsync({ dir, ports: [39979], timeoutMs: 1 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 5000, `超时未生效：elapsed=${elapsed}ms`);
  assert.ok(r.errors.some((e) => e.includes('超时')), '超时错误要留痕：' + JSON.stringify(r.errors));
  assert.strictEqual(r.stopped, false, '超时 → stopped=false（killed 必为空）');
  console.log(`[2] 超时有界 OK（elapsed=${elapsed}ms, errors=${JSON.stringify(r.errors)}）`);
}

// ── ③ 结果结构完整性 ───────────────────────────────────────────────────
{
  const dir = mk();
  write(dir, 'onebot11.json', { network: { httpServers: [{ enable: true, port: 39980 }], websocketServers: [] } });
  const r = await stopNapcatProcessesAsync({ dir, ports: [39980] });
  for (const key of ['ids', 'roots', 'killed', 'matched', 'ports', 'sources', 'errors']) {
    assert.ok(Array.isArray(r[key]), `${key} 必须是数组`);
  }
  assert.strictEqual(typeof r.stopped, 'boolean');
  assert.deepStrictEqual(r.ports, [39980]);
  console.log('[3] 结果结构 OK');
}

// ── ④ 非法目录不抛异常 ─────────────────────────────────────────────────
{
  const r = await stopNapcatProcessesAsync({ dir: path.join(os.tmpdir(), '不存在的目录-qqagent-8f3d'), ports: [39981] });
  assert.ok(Array.isArray(r.errors), '坏目录也要返回 errors 数组');
  assert.strictEqual(r.stopped, false);
  console.log('[4] 非法目录容错 OK');
}

console.log('test-napcat-async: OK');
