// 启动失败计数与回滚判定（P2-8，2026-11-02）
//
// 学自 Estrella rollback.mjs 的 decideStartFailure，但我们没有版本化目录，
// 本测试只钉三件事：
//   ① 判据纯函数的四条分支（count / rollback / terminal×2）
//   ② 计数文件读写往返（坏文件不炸、上限保护）
//   ③ recordStartOk 清零并记录 lastGoodVersion —— 未来回滚器的目标来源
//
// 用法：node test/test-boot-rollback.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-bootrb-'));

const {
  FAILURE_THRESHOLD, decideStartFailure, readFailureState,
  recordStartFailure, recordStartOk,
} = await import('../src/boot-rollback.js');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

// ── ① 判据四分支 ────────────────────────────────────────────────────
const d1 = decideStartFailure({ current: '1.0.0', previous: null, failures: 0 });
check('① 首装第一次失败 → count', d1.action === 'count', JSON.stringify(d1));

const d2 = decideStartFailure({ current: '1.0.0', previous: null, failures: 1 });
check('② 首装连续失败到阈值 → terminal（没有可回滚的上一版）',
  d2.action === 'terminal' && d2.failures === FAILURE_THRESHOLD, JSON.stringify(d2));

const d3 = decideStartFailure({ current: '1.1.0', previous: '1.0.0', failures: 0 });
check('③ 升级后第一次失败 → count（给抖动留一次机会）',
  d3.action === 'count' && d3.failures === 1, JSON.stringify(d3));

const d4 = decideStartFailure({ current: '1.1.0', previous: '1.0.0', failures: 1 });
check('④ 升级后第二次失败 → rollback',
  d4.action === 'rollback' && d4.reason.includes('连续 2 次'), JSON.stringify(d4));

const d5 = decideStartFailure({ current: '1.1.0', previous: '1.0.0', failures: 1, previousValid: false });
check('⑤ 上一版不可用 → terminal', d5.action === 'terminal', JSON.stringify(d5));

const d6 = decideStartFailure({ current: '', previous: '1.0.0', failures: 0 });
check('⑥ 没有版本号 → terminal', d6.action === 'terminal', JSON.stringify(d6));

const d7 = decideStartFailure({ current: '1.1.0', previous: '1.1.0', failures: 1 });
check('⑦ 同版本重复失败 → terminal（同版本重装没有回滚目标）', d7.action === 'terminal', JSON.stringify(d7));

const d8 = decideStartFailure({ current: '1.1.0', previous: '1.0.0', failures: -5 });
check('⑧ 非法负计数被钳到 0', d8.failures === 1, JSON.stringify(d8));

// ── ② 计数文件往返 ──────────────────────────────────────────────────
const stateFile = path.join(tmp, 'boot-failures.json');
check('⑨ 空目录读 = 零计数',
  readFailureState(tmp).failures === 0 && readFailureState(tmp).lastVersion === null);

recordStartFailure(tmp, '1.1.0', { now: Date.parse('2026-11-02T10:00:00Z') });
check('⑩ 计一次失败后 failures=1',
  readFailureState(tmp).failures === 1 && readFailureState(tmp).lastVersion === '1.1.0');

recordStartFailure(tmp, '1.1.0', { now: Date.parse('2026-11-02T10:01:00Z') });
check('⑪ 再失败一次 failures=2', readFailureState(tmp).failures === 2);

fs.writeFileSync(stateFile, '不是JSON{{{', 'utf8');
check('⑫ 坏计数文件读作空状态（不炸）',
  readFailureState(tmp).failures === 0 && readFailureState(tmp).lastVersion === null);

fs.writeFileSync(stateFile, 'x'.repeat(64 * 1024), 'utf8');
check('⑬ 超大计数文件读作空状态', readFailureState(tmp).failures === 0);

// ── ③ recordStartOk ────────────────────────────────────────────────
recordStartFailure(tmp, '1.1.0');
recordStartOk(tmp, '1.1.0', { now: Date.parse('2026-11-02T11:00:00Z') });
const st = readFailureState(tmp);
check('⑭ 成功启动清零计数并记录 lastGoodVersion',
  st.failures === 0 && st.lastVersion === '1.1.0',
  JSON.stringify(st));
const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
check('⑮ 落盘记录含 lastGoodVersion 与 history',
  raw.lastGoodVersion === '1.1.0' && Array.isArray(raw.history) && raw.history.includes('1.1.0'),
  JSON.stringify(raw));

fs.rmSync(tmp, { recursive: true, force: true });

const failed = checks.filter((c) => !c.ok);
console.log(`\n结果：${checks.length - failed.length}/${checks.length} 通过`);
if (failed.length) {
  console.error('启动回滚测试失败');
  process.exit(1);
}
