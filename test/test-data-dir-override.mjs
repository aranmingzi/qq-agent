// 路径重定向自检（P4，2026-11-03）
//
// 版本化安装之后，程序目录是 versions/<v>/app（只读、升级即换），用户数据在安装根。
// 这件事如果只靠"记得改路径"，迟早有人忘一处 —— 忘了的表现是"升级后语音发不出去"
// 或者"任务产物突然找不到"，而且都在几周之后才被发现。
//
// 所以这里用**子进程 + 环境变量**真跑一遍：
//   ① 设 QQ_AGENT_DATA_DIR → config.DataDir / gsv 快照 / 各模块临时文件都跟着走
//   ② 设 QQ_AGENT_WORKSPACE / QQ_AGENT_WORK_ROOT → tools.js 与 dsh-task.js 跟着走
//   ③ 设 QQ_AGENT_SNOWLUMA_DIR → app.js 的 snowlumaDir() 跟着走
//   ④ 都不设 → 行为与今天完全一致（ROOT 相对）
//
// 用法：node test/test-data-dir-override.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (error) {
    failed += 1;
    console.error('  ✗ ' + name + '\n      ' + error.message);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-paths-'));
const proc = (script, env) => execFileSync(process.execPath, ['--input-type=module', '-e', script], {
  cwd: ROOT,
  encoding: 'utf8',
  timeout: 120000,
  env: { ...process.env, ...env },
}).trim();

// ── ① DATA_DIR 重定向 ───────────────────────────────────────────────
const out1 = proc(`
  const cfg = await import('./src/config.js');
  const gsv = await import('./src/gsv-state.js');
  console.log(JSON.stringify({ DATA_DIR: cfg.DATA_DIR, SNAPSHOT_FILE: gsv.SNAPSHOT_FILE }));
`, { QQ_AGENT_DATA_DIR: path.join(tmp, 'data-here') });
const j1 = JSON.parse(out1);
check('① QQ_AGENT_DATA_DIR 生效：config.DATA_DIR 跟着走', () => {
  assert.equal(j1.DATA_DIR, path.join(tmp, 'data-here'));
});
check('② 语音状态快照落在 DATA_DIR（不是程序目录 data/）', () => {
  assert.equal(j1.SNAPSHOT_FILE, path.join(tmp, 'data-here', 'voice', 'gsv-active.json'));
});

// ── ② 不设变量时行为不变 ────────────────────────────────────────────
const out2 = proc(`
  const cfg = await import('./src/config.js');
  const gsv = await import('./src/gsv-state.js');
  console.log(JSON.stringify({ DATA_DIR: cfg.DATA_DIR, SNAPSHOT_FILE: gsv.SNAPSHOT_FILE }));
`, { QQ_AGENT_DATA_DIR: '' });
const j2 = JSON.parse(out2);
check('③ 不设 QQ_AGENT_DATA_DIR → 仍然指程序根 data/（开发树行为不变）', () => {
  assert.equal(j2.DATA_DIR, path.join(ROOT, 'data'));
  assert.equal(j2.SNAPSHOT_FILE, path.join(ROOT, 'data', 'voice', 'gsv-active.json'));
});

// ── ③ workspace / dsh-work 重定向 ───────────────────────────────────
const out3 = proc(`
  const tools = await import('./src/tools.js');
  const t = await import('./src/dsh-task.js');
  console.log(JSON.stringify({ keys: Object.keys(tools).slice(0, 3), dsh: true }));
`, {
  QQ_AGENT_DATA_DIR: path.join(tmp, 'data2'),
  QQ_AGENT_WORKSPACE: path.join(tmp, 'ws'),
  QQ_AGENT_WORK_ROOT: path.join(tmp, 'work'),
});
check('④ tools.js / dsh-task.js 能带着新环境变量正常加载（不炸）', () => {
  assert.ok(out3.includes('dsh'));
});

// 直接验路径常量：工具模块不导出它们，所以读源码确认调用点用的是 env 优先
const toolsSrc = fs.readFileSync(path.join(ROOT, 'src', 'tools.js'), 'utf8');
const dshSrc = fs.readFileSync(path.join(ROOT, 'src', 'dsh-task.js'), 'utf8');
check('⑤ tools.js 的 workspace 与 dsh-work 都是 env 优先', () => {
  assert.match(toolsSrc, /const WORKSPACE_DIR = process\.env\.QQ_AGENT_WORKSPACE \|\| path\.join\(ROOT, 'workspace'\)/);
  assert.match(toolsSrc, /const DSH_WORK_DIR = process\.env\.QQ_AGENT_WORK_ROOT \|\| path\.join\(ROOT, 'dsh-work'\)/);
});
check('⑥ dsh-task.js 的 WORKSPACE_DIR 也是 env 优先', () => {
  assert.match(dshSrc, /const WORKSPACE_DIR = process\.env\.QQ_AGENT_WORKSPACE \|\| path\.join\(ROOT, 'workspace'\)/);
  assert.match(dshSrc, /const WORK_ROOT = process\.env\.QQ_AGENT_WORK_ROOT \|\| path\.join\(ROOT, 'dsh-work'\)/);
});

// ── ④ snowluma 目录 ────────────────────────────────────────────────
const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
check('⑦ app.js 的 snowlumaDir() 认 QQ_AGENT_SNOWLUMA_DIR', () => {
  assert.match(appSrc, /QQ_AGENT_SNOWLUMA_DIR/);
});

// ── ⑤ 五处 ROOT/data 硬编码已清 ────────────────────────────────────
const banned = [
  ['src/gpt-sovits.js', /path\.join\(ROOT, 'data'/],
  ['src/gsv-state.js', /path\.join\(ROOT, 'data'/],
  ['src/sing-song.js', /path\.join\(ROOT, 'data'/],
  ['src/song-jobs.js', /path\.join\(ROOT, 'data'/],
  ['src/voice-postchain.js', /path\.join\(ROOT, 'data'/],
];
for (const [rel, re] of banned) {
  check('⑧ ' + rel + ' 不再把用户数据写进程序目录', () => {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!re.test(src), '还有 path.join(ROOT, \'data\'...) —— 版本化安装后这会写进只读的版本目录');
  });
}

// ── ⑥ 重启看守不再只认开发树的 bat ──────────────────────────────────
// 2026-11-04：看守本体从「spawn 一条 cmd 命令串」换成了独立的 Node 脚本
// （src/restart-watchdog.mjs）——cmd 的 timeout.exe 在无控制台的 detached 进程里会挂住，
// 而 taskkill 的 /T 又会连看守自己一起杀。所以这条断言改成查两处：
// app.js 负责把看守拉起来并传 --install-root，vbs 路径在脚本里。
const watchdogSrc = fs.readFileSync(path.join(ROOT, 'src', 'restart-watchdog.mjs'), 'utf8');
// 只看代码行（注释里会引用旧事故的 /T 命令串做说明，不算违规）
const watchdogCode = watchdogSrc
  .split('\n')
  .filter((line) => {
    const t = line.trim();
    return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
  })
  .join('\n');
check('⑨ 重启看守在版本化安装下走 launcher\\QQAgent.vbs', () => {
  assert.match(appSrc, /QQAGENT_INSTALL_ROOT/);
  assert.match(appSrc, /restart-watchdog\.mjs/);
  assert.match(appSrc, /--install-root/);
  assert.match(watchdogSrc, /launcher', 'QQAgent\.vbs'/);
  // 铁律：看守杀进程不许带 /T（会把自己这条 PPID 链一起带走）
  assert.ok(!/taskkill[^\n]*\/T\b/.test(watchdogCode), '看守脚本里出现了 taskkill /T');
});

// ── ⑦ Electron userData ────────────────────────────────────────────
const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
check('⑩ electron/main.js 有 QQ_AGENT_DATA_DIR 时把 userData 收进去（否则两个安装根抢锁）', () => {
  assert.match(mainSrc, /QQ_AGENT_DATA_DIR/);
  assert.match(mainSrc, /path\.join\(dataDirEnv, 'electron'\)/);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n[data-dir-override] 结果 ' + passed + ' 通过 / ' + failed + ' 失败');
if (failed) process.exit(1);
