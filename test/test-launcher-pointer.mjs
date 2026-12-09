// 启动器判据（P2，2026-11-03）
//
// launcher.mjs 里会改变用户命运的三段逻辑，本测试逐条钉住：
//   ① decideAfterFailure 的三条出口（count / rollback / terminal）—— 判错就是"该退不退"或"该起不敢起"
//   ② buildChildEnv：必须删掉 ELECTRON_RUN_AS_NODE（不删 electron 以 node 跑、不开窗，实测踩过）
//   ③ resolveProgram：指针可用就用、坏了退上一版、再坏就扫目录取最高、全坏才报错
// 附带：启动锁的幂等、指针原子写不留 tmp、旧版本清理只留三份。
//
// 用法：node test/test-launcher-pointer.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-launcher-'));

const {
  decideAfterFailure, buildChildEnv, resolveProgram, pruneOldVersions,
  acquireLock, releaseLock, writeCurrentAtomic, readBasePort, EXIT, pidAlive,
  wakeRunningInstance,
} = await import('../launcher/launcher.mjs');

const lib = await import('../src/install-layout.js');
const { DEFAULT_APP_ID, programRootOf, versionDirOf, currentFileOf } = lib;

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const ROOT = path.join(tmp, 'install');
fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });

function makeVersion(version, { appId = DEFAULT_APP_ID } = {}) {
  const dir = programRootOf(ROOT, version);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'qq-agent', version, appId }), 'utf8');
  return dir;
}

// ── ① 失败判据三条出口 ──────────────────────────────────────────────
check('① 第一次失败 → count（给抖动一次机会）',
  decideAfterFailure({ current: '1.2.0', previous: '1.1.0', failures: 0 }).action === 'count');

check('② 第二次失败 → rollback，并给出退到哪一版',
  (() => { const d = decideAfterFailure({ current: '1.2.0', previous: '1.1.0', failures: 1 });
    return d.action === 'rollback' && d.previous === '1.1.0' && d.failures === 2; })());

check('③ 上一版目录也不可用 → terminal（不假装回退）',
  decideAfterFailure({ current: '1.2.0', previous: '1.1.0', failures: 1, previousValid: false }).action === 'terminal');

check('④ 没有 previous：第一次 count，第二次 terminal',
  decideAfterFailure({ current: '1.2.0', previous: null, failures: 0 }).action === 'count'
  && decideAfterFailure({ current: '1.2.0', previous: null, failures: 1 }).action === 'terminal');

check('⑤ current 为空 → terminal（指针没了就别猜）',
  decideAfterFailure({ current: '', previous: '1.1.0', failures: 0 }).action === 'terminal');

check('⑥ previous 与 current 相同 → 当作没有上一版',
  decideAfterFailure({ current: '1.2.0', previous: '1.2.0', failures: 1 }).action === 'terminal');

// ── ② 子进程环境 ────────────────────────────────────────────────────
const env = buildChildEnv({
  baseEnv: { ELECTRON_RUN_AS_NODE: '1', QQ_AGENT_DATA_DIR: 'C:\\somewhere\\else', PATH: 'x' },
  installRoot: ROOT,
  programRoot: programRootOf(ROOT, '1.2.0'),
});
check('⑦ buildChildEnv 删掉 ELECTRON_RUN_AS_NODE（不删就不开窗）',
  env.ELECTRON_RUN_AS_NODE === undefined);
check('⑧ buildChildEnv 把五个路径显式指到安装根',
  env.QQ_AGENT_DATA_DIR === path.join(ROOT, 'data')
  && env.QQ_AGENT_WORK_ROOT === path.join(ROOT, 'dsh-work')
  && env.QQ_AGENT_WORKSPACE === path.join(ROOT, 'workspace')
  && env.QQ_AGENT_SNOWLUMA_DIR === path.join(ROOT, 'snowluma')
  && env.QQAGENT_INSTALL_ROOT === ROOT,
  JSON.stringify(env));
check('⑨ buildChildEnv 保留无关环境变量（PATH 等）',
  env.PATH === 'x');

// ── ③ 版本解析 ──────────────────────────────────────────────────────
makeVersion('1.1.0');
makeVersion('1.2.0');
makeVersion('1.3.0');

check('⑩ 没有 current.json → 扫目录取最高版本，标记 fallback',
  (() => { const p = resolveProgram(ROOT);
    return p.ok && p.version === '1.3.0' && p.fallback === true; })());

writeCurrentAtomic(currentFileOf(ROOT), { schema: 1, current: '1.2.0', previous: '1.1.0', health: 'ok', failures: 0 });
check('⑪ 指针可用 → 就用指针那一版，不回退',
  (() => { const p = resolveProgram(ROOT);
    return p.ok && p.version === '1.2.0' && p.fallback === false; })());

writeCurrentAtomic(currentFileOf(ROOT), { schema: 1, current: '9.9.9', previous: '1.1.0', health: 'failed', failures: 1 });
check('⑫ 指针指到不存在的版本 → 退到 previous',
  (() => { const p = resolveProgram(ROOT);
    return p.ok && p.version === '1.1.0' && p.fallback === true; })());

writeCurrentAtomic(currentFileOf(ROOT), { schema: 1, current: '9.9.9', previous: '8.8.8', health: 'failed', failures: 1 });
check('⑬ 指针两个版本都坏 → 改用目录里最高的（升级中断在写指针之前）',
  (() => { const p = resolveProgram(ROOT);
    return p.ok && p.version === '1.3.0' && p.fallback === true; })());

// 指针坏成非 JSON：必须靠目录扫出来，不能直接崩
fs.writeFileSync(currentFileOf(ROOT), '{ 坏掉的 JSON', 'utf8');
check('⑭ current.json 坏成非 JSON → 扫目录取最高，不崩',
  (() => { const p = resolveProgram(ROOT);
    return p.ok && p.version === '1.3.0' && /读不出来/.test(String(p.reason)); })());

const emptyRoot = path.join(tmp, 'empty');
fs.mkdirSync(emptyRoot, { recursive: true });
check('⑮ 目录里一个版本都没有 → 明确失败（不是起个空壳）',
  resolveProgram(emptyRoot).ok === false);

// ── ④ 原子写与锁 ────────────────────────────────────────────────────
check('⑯ 指针原子写：内容正确、不留 .tmp 残file',
  (() => {
    const f = path.join(tmp, 'probe', 'current.json');
    writeCurrentAtomic(f, { schema: 1, current: '1.2.0' });
    const back = JSON.parse(fs.readFileSync(f, 'utf8'));
    const leftovers = fs.readdirSync(path.dirname(f)).filter((n) => n.includes('.tmp-'));
    return back.current === '1.2.0' && leftovers.length === 0;
  })());

check('⑰ 启动锁：第二次抢不到（连点两下图标不该起两个进程）',
  (() => {
    const dir = path.join(tmp, 'lockprobe');
    const a = acquireLock(dir);
    const b = acquireLock(dir);
    releaseLock(a.file);
    return a.ok && a.held === true && b.ok === true && b.held === false;
  })());

check('⑱ 启动锁：陈旧锁（进程已死）能被接管',
  (() => {
    const dir = path.join(tmp, 'lockstale');
    fs.mkdirSync(dir, { recursive: true });
    // pid 999999 几乎不可能存在 + 时间戳很旧 → 必须判为死锁并接管
    fs.writeFileSync(path.join(dir, 'launcher.lock'), JSON.stringify({ pid: 999999, at: 1 }), 'utf8');
    const got = acquireLock(dir);
    const ok = got.ok === true && got.held === true && got.recovered === true;
    releaseLock(got.file);
    return ok;
  })());

check('⑲ pidAlive 对自己的 pid 为真、对 0 为假',
  pidAlive(process.pid) === true && pidAlive(0) === false);

// ── ⑤ 双击入口 VBS ──────────────────────────────────────────────────
// 这一段不是"风格检查"，是三个真踩过的坑：
//   ① VBS 由 wscript 按系统码页解释，文件里出现中文 → 提示乱码（所以 ASCII-only）
//   ② 混合 CRLF/LF 在某些编辑器里会把 Dim 行吃掉（所以 LF-only）
//   ③ 命令行少一层外层引号 → cmd /c 把 log 路径的闭合引号当成首尾配对，
//      整条命令被切坏，wscript 拿到 exit 1 且一个日志文件都不生成（查了半天）
check('⑳ 双击入口 QQAgent.vbs：ASCII-only + LF-only',
  (() => {
    const buf = fs.readFileSync(path.join(ROOT_DIR, 'launcher', 'QQAgent.vbs'));
    const nonAscii = [...buf].filter((b) => b > 127).length;
    const cr = [...buf].filter((b) => b === 13).length;
    if (nonAscii === 0 && cr === 0) return true;
    return '非 ASCII ' + nonAscii + ' 字节 / CR ' + cr + ' 个（VBS 必须 ASCII+LF）';
  })() === true);

check('㉑ 双击入口：cmd /c 整行被一对外层引号包住（少一个就切坏命令行）',
  (() => {
    const src = fs.readFileSync(path.join(ROOT_DIR, 'launcher', 'QQAgent.vbs'), 'utf8');
    const line = src.split('\n').find((l) => l.startsWith('cmd = ')) || '';
    const hasQ = /^Q = Chr\(34\)$/m.test(src);
    const opensOuter = line.includes('cmd /c " & Q & Q &');
    const closesOuter = /& Q\s*$/.test(line.trim());
    const hasRedirect = line.includes('2>&1');
    if (hasQ && opensOuter && closesOuter && hasRedirect) return true;
    return 'cmd 行不合规：Q=' + hasQ + ' 外层开=' + opensOuter + ' 外层闭=' + closesOuter + ' 重定向=' + hasRedirect;
  })() === true);

// ── ⑥ 旧版本清理 ────────────────────────────────────────────────────
check('㉒ pruneOldVersions 只留 current / previous / 最新，其余删掉',
  (() => {
    const r = path.join(tmp, 'prune');
    fs.mkdirSync(r, { recursive: true });
    for (const v of ['1.1.0', '1.2.0', '1.3.0', '1.4.0', '1.5.0']) {
      const d = programRootOf(r, v);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ version: v, appId: DEFAULT_APP_ID }), 'utf8');
    }
    const res = pruneOldVersions(r, { current: '1.5.0', previous: '1.4.0' });
    const left = fs.readdirSync(path.join(r, 'versions')).sort();
    return res.failed.length === 0
      && left.join(',') === '1.3.0,1.4.0,1.5.0';
  })());

check('㉓ readBasePort：没有配置用 3210，配置了用配置',
  (() => {
    const d1 = path.join(tmp, 'port1');
    fs.mkdirSync(d1, { recursive: true });
    const a = readBasePort(d1);
    fs.writeFileSync(path.join(d1, 'config.json'), JSON.stringify({ server: { port: 4567 } }), 'utf8');
    const b = readBasePort(d1);
    return a === 3210 && b === 4567;
  })());

check('㉔ 退出码语义稳定（VBS 按它决定弹什么框）',
  EXIT.OK === 0 && EXIT.LAYOUT_BAD === 2 && EXIT.ALREADY_RUNNING === 3
  && EXIT.START_FAILED === 4 && EXIT.UNHEALTHY === 5);

// ── ⑦ 唤醒已在后台运行的实例（2026-12-09 回归）──────────────────────
check('㉕ wakeRunningInstance：HTTP 快路径成功时不额外 spawn Electron',
  await (async () => {
    let spawned = false;
    let calledUrl = '';
    let calledMethod = '';
    const r = await wakeRunningInstance({
      port: 3210,
      installRoot: ROOT,
      fetchImpl: async (url, init) => {
        calledUrl = url;
        calledMethod = init?.method || '';
        return { status: 200, text: async () => JSON.stringify({ ok: true }) };
      },
      spawnImpl: () => { spawned = true; return { on() {}, unref() {} }; },
    });
    return r.ok === true && r.via === 'http' && !spawned
      && calledUrl === 'http://127.0.0.1:3210/api/window/show' && calledMethod === 'POST';
  })());

check('㉖ wakeRunningInstance：旧实例无 /api/window/show 时降级 second-instance 且传 --focus-only 与 DATA_DIR',
  await (async () => {
    const fakeExe = path.join(ROOT, 'runtime', 'electron', 'QQ Agent.exe');
    fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
    fs.writeFileSync(fakeExe, 'stub', 'utf8');
    writeCurrentAtomic(currentFileOf(ROOT), { schema: 1, current: '1.3.0', previous: '1.2.0', health: 'ok', failures: 0 });
    let captured = null;
    const r = await wakeRunningInstance({
      port: 3210,
      installRoot: ROOT,
      exe: fakeExe,
      fetchImpl: async () => ({ status: 404, text: async () => '{}' }),
      spawnImpl: (cmd, args, opts) => {
        captured = { cmd, args, opts };
        return { on() {}, unref() {} };
      },
    });
    return r.ok === true && r.via === 'second-instance'
      && captured && captured.cmd === fakeExe
      && captured.args[0] === programRootOf(ROOT, '1.3.0')
      && captured.args[1] === '--focus-only'
      && captured.opts.env.QQ_AGENT_DATA_DIR === path.join(ROOT, 'data')
      && captured.opts.env.ELECTRON_RUN_AS_NODE === undefined;
  })());

fs.rmSync(tmp, { recursive: true, force: true });
const bad = checks.filter((c) => !c.ok);
console.log(`\n[launcher] 结果 ${checks.length - bad.length} 通过 / ${bad.length} 失败`);
if (bad.length) { console.log('失败项：' + bad.map((c) => c.name).join('、')); process.exit(1); }
