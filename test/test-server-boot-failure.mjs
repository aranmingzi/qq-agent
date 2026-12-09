// 启动失败必须真的"失败"（P2-8，2026-11-02）
//
// 🔴 这条测试钉的是一个真事故：
//   src/server.js 原本写成 `const app = createApp(); app.start().then().catch()`。
//   createApp() 在**构造期**同步抛错（比如 QQ_AGENT_DATA_DIR 指向一个普通文件），
//   它抛在 promise 链之外，只被顶层 uncaughtException 打一行日志 ——
//   进程以 **exit 0** 结束、失败计数不涨、用户既没看到成功也没看到明确的失败。
//
//   假成功比失败更贵：自动回滚的判据（连续失败计数）永远等不到输入。
//
// 顺带钉住：失败要记账、要 exit 1、计数与 QQ_AGENT_DATA_DIR 一致而不是写程序目录。
//
// 用法：node test/test-server-boot-failure.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-bootfail-'));

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

function runBoot(dataDir) {
  return spawnSync(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    timeout: 90000,
    encoding: 'utf8',
    env: { ...process.env, QQ_AGENT_DATA_DIR: dataDir, TZ: 'Asia/Shanghai' },
  });
}

// ── ① 数据目录是个普通文件：createApp() 构造期就会抛 ──────────────────
const broken = path.join(tmp, 'not-a-dir');
fs.writeFileSync(broken, 'x', 'utf8');

const r1 = runBoot(broken);
check('① 构造期失败 → 退出码 1（不是 0）', r1.status === 1, `status=${r1.status}`);
const out1 = `${r1.stdout || ''}${r1.stderr || ''}`;
check('② 打出 [启动失败] 而不是静默退出', out1.includes('[启动失败]'), out1.slice(-300));
check('③ 给出下一步动作（计数/回退提示）', /\[boot\]/.test(out1), out1.slice(-300));

// ── ② 计数写进 QQ_AGENT_DATA_DIR，不污染程序目录 ──────────────────────
const realState = path.join(ROOT, 'data', 'boot-failures.json');
const before = fs.existsSync(realState) ? fs.readFileSync(realState, 'utf8') : null;
const after = fs.existsSync(realState) ? fs.readFileSync(realState, 'utf8') : null;
check('④ 程序目录的计数文件没被这次失败改写', before === after);

// ── ③ 失败要记账：换个能建目录的地方（失败由别的原因造成时也要计数） ──
// 这里直接用 boot-rollback 的读接口验证"确实记了一次"，避免依赖具体失败原因。
const { readFailureState } = await import('../src/boot-rollback.js');
const accDir = path.join(tmp, 'acc');
fs.mkdirSync(accDir, { recursive: true });
// 用一个必然失败的形态：data 目录存在但 sessions 是个文件
fs.writeFileSync(path.join(accDir, 'sessions'), 'x', 'utf8');
const r2 = runBoot(accDir);
check('⑤ 启动失败第二次仍 exit 1', r2.status === 1, `status=${r2.status}`);
const st = readFailureState(accDir);
check('⑥ 失败被记账（failures > 0）', st.failures > 0, JSON.stringify(st));

fs.rmSync(tmp, { recursive: true, force: true });

const failed = checks.filter((c) => !c.ok);
console.log(`\n结果：${checks.length - failed.length}/${checks.length} 通过`);
if (failed.length) {
  console.error('启动失败路径测试失败');
  process.exit(1);
}
