// src/napcat-scan-native.js 的判据测试。
//
// 为什么必须离线测：这条路的判据决定"哪些 QQ 进程会被杀掉"。
// 真机上造不出"注入态 QQ"（要有 NapCat hook 住在 QQ 里），
// 也造不出"端口被注入态占着"的稳定场景，所以判据只能靠喂构造输出验证。
//
// 三个解析函数（parseWmicList / parseTasklistModules / parseListeningOwners）
// 和合成函数（buildNativeScan）都是纯函数，输入就是三个原生命令的原始 stdout ——
// 下面这些都是真机上抓下来的真实格式（含缩进、\r\r\n、本地化提示语）。
import assert from 'node:assert/strict';
import {
  parseWmicList,
  parseTasklistModules,
  parseListeningOwners,
  buildNativeScan
} from '../src/napcat-scan-native.js';

let pass = 0;
function ok(name, fn) {
  fn();
  pass += 1;
  console.log(`  ✓ ${name}`);
}

// ── parseWmicList ────────────────────────────────────────────────────
const WMIC_REAL = [
  '',
  '',
  'CommandLine="C:\\Program Files\\Tencent\\QQNT\\QQ.exe" ',
  'ExecutablePath=C:\\Program Files\\Tencent\\QQNT\\QQ.exe',
  'Name=QQ.exe',
  'ParentProcessId=9572',
  'ProcessId=38484',
  '',
  '',
  'CommandLine="C:\\Program Files\\Tencent\\QQNT\\QQ.exe" --type=renderer --user-data-dir="C:\\Users\\x\\AppData\\Roaming\\QQ"',
  'ExecutablePath=C:\\Program Files\\Tencent\\QQNT\\QQ.exe',
  'Name=QQ.exe',
  'ParentProcessId=38484',
  'ProcessId=42776',
  '',
  ''
].join('\r\r\n');

ok('wmic list：记录之间按空行切，命令行里的逗号引号不破坏解析', () => {
  const rows = parseWmicList(WMIC_REAL);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    pid: 38484,
    ppid: 9572,
    name: 'QQ',
    exe: 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe',
    commandLine: '"C:\\Program Files\\Tencent\\QQNT\\QQ.exe"'
  });
  assert.equal(rows[1].pid, 42776);
  assert.match(rows[1].commandLine, /--type=renderer/);
  assert.match(rows[1].commandLine, /--user-data-dir=/);   // 逗号/引号都得原样留下
});

ok('wmic list：空输出 / 只有表头时不生产记录', () => {
  assert.deepEqual(parseWmicList(''), []);
  assert.deepEqual(parseWmicList('\r\r\n\r\r\n'), []);
});

ok('wmic list：pid 缺失或为 0 的记录丢弃（不能把 0 当成候选去 taskkill）', () => {
  const rows = parseWmicList('Name=QQ.exe\r\r\nExecutablePath=C:\\x\\QQ.exe\r\r\n\r\r\n');
  assert.deepEqual(rows, []);
});

// ── parseTasklistModules ─────────────────────────────────────────────
ok('tasklist /M：只认 CSV 行，取 PID 列', () => {
  const out = [
    '"QQ.exe","38484","NapCatWinBootHook.dll"',
    '"QQ.exe","42776","NapCatWinBootHook.dll"',
    ''
  ].join('\r\n');
  const pids = parseTasklistModules(out);
  assert.deepEqual([...pids].sort((a, b) => a - b), [38484, 42776]);
});

ok('tasklist /M：查不到的本地化提示语不能当成进程', () => {
  // 真机输出（GBK 被按 utf8 读会变乱码，但结构不变：不是 CSV）
  assert.equal(parseTasklistModules('信息: 没有运行的任务匹配指定标准。\r\n').size, 0);
  assert.equal(parseTasklistModules('INFO: No tasks are running which match the specified criteria.\r\n').size, 0);
  assert.equal(parseTasklistModules('').size, 0);
});

// ── parseListeningOwners ─────────────────────────────────────────────
const NETSTAT_REAL = [
  '',
  '活动连接',
  '',
  '  协议  本地地址          外部地址        状态           PID',
  '  TCP    127.0.0.1:3002         0.0.0.0:0              LISTENING       40640',
  '  TCP    127.0.0.1:3003         0.0.0.0:0              LISTENING       40640',
  '  TCP    127.0.0.1:3210         0.0.0.0:0              LISTENING       2400',
  '  TCP    127.0.0.1:6099         0.0.0.0:0              LISTENING       40640',
  '  TCP    192.168.1.5:52344      1.1.1.1:443            ESTABLISHED     12000',
  ''
].join('\r\n');

ok('netstat：只收 LISTENING 且端口在关注列表里的行', () => {
  const owners = parseListeningOwners(NETSTAT_REAL, [3002, 3003, 6099, 3000, 3001]);
  assert.deepEqual(owners, [
    { port: 3002, pid: 40640 },
    { port: 3003, pid: 40640 },
    { port: 6099, pid: 40640 }
  ]);
});

ok('netstat：ports 为空时一条都不收（没端口可判时不能瞎认）', () => {
  assert.deepEqual(parseListeningOwners(NETSTAT_REAL, []), []);
});

ok('netstat：IPv6 形式的本地地址也能取到端口', () => {
  const out = '  TCP    [::1]:3003             [::]:0                 LISTENING       999\r\n';
  assert.deepEqual(parseListeningOwners(out, [3003]), [{ port: 3003, pid: 999 }]);
});

// ── buildNativeScan：核心判据 ────────────────────────────────────────
const QQ_MAIN = {
  pid: 38484,
  ppid: 9572,
  name: 'QQ',
  exe: 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe',
  commandLine: '"C:\\Program Files\\Tencent\\QQNT\\QQ.exe"'
};
const QQ_RENDERER = {
  pid: 42776,
  ppid: 38484,
  name: 'QQ',
  exe: 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe',
  commandLine: '"C:\\Program Files\\Tencent\\QQNT\\QQ.exe" --type=renderer'
};
const QQ_GPU = {
  pid: 44804,
  ppid: 38484,
  name: 'QQ',
  exe: 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe',
  commandLine: '"C:\\Program Files\\Tencent\\QQNT\\QQ.exe" --type=gpu-process'
};
const BASE = { launcherExe: 'C:\\QQAgent\\snowluma\\NapCatWinBootMain.exe' };

ok('干净机器：没有 QQ、没有端口 → 空结果，且不产 desktop', () => {
  const r = buildNativeScan({ ...BASE, processes: [], ports: [3002, 3003] });
  assert.deepEqual(r.ids, []);
  assert.deepEqual(r.roots, []);
  assert.deepEqual(r.desktop, []);
  assert.deepEqual(r.ports, [3002, 3003]);
});

ok('电脑版 QQ（主进程没加载 Hook）→ 进 desktop，不进候选', () => {
  const r = buildNativeScan({
    ...BASE,
    processes: [QQ_MAIN, QQ_RENDERER, QQ_GPU],
    hookedPids: new Set(),
    ports: [3002, 3003],
    wantDesktop: true
  });
  assert.deepEqual(r.ids, []);
  assert.deepEqual(r.desktop, [{ pid: 38484, path: 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe' }]);
});

ok('注入态 QQ（主进程加载了 Hook）→ 进候选，且不算电脑版', () => {
  const r = buildNativeScan({
    ...BASE,
    processes: [QQ_MAIN, QQ_RENDERER],
    hookedPids: new Set([38484]),
    ports: [3002, 3003],
    wantDesktop: true
  });
  assert.equal(r.matched.length, 1);
  assert.deepEqual(r.matched[0], { pid: 38484, port: 0, name: 'QQ', root: 38484, via: 'hook' });
  assert.deepEqual(r.ids, [38484]);
  assert.deepEqual(r.desktop, []);   // 注入了就不能当成电脑版，否则会误报冲突
});

ok('Hook 只在主进程里认：子进程加载了 Hook 不能把整棵树当注入态', () => {
  // 现实里 hook 是所有 QQ 进程都注入的，判据必须锚在主进程上，
  // 否则一个残留的 --type=renderer 就能让"电脑版 QQ"看起来像"注入态"。
  const r = buildNativeScan({
    ...BASE,
    processes: [QQ_MAIN, QQ_RENDERER],
    hookedPids: new Set([42776]),      // 只有子进程在集合里
    ports: [3002, 3003],
    wantDesktop: true
  });
  assert.deepEqual(r.ids, []);
  assert.deepEqual(r.desktop, [{ pid: 38484, path: 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe' }]);
});

ok('候选是子进程时，roots 沿父链上溯到主进程（杀树要杀对根）', () => {
  const r = buildNativeScan({
    ...BASE,
    processes: [QQ_MAIN, QQ_RENDERER],
    hookedPids: new Set(),
    listening: [{ port: 3003, pid: 42776 }],   // 端口被子进程占着
    ports: [3002, 3003]
  });
  assert.deepEqual(r.ids, [42776]);
  assert.deepEqual(r.roots, [38484]);
  assert.equal(r.matched[0].via, 'port');
  assert.equal(r.matched[0].root, 38484);
});

ok('端口 owner 不是 QQ 家族（比如 electron 占着 3210）→ 不认', () => {
  const other = { pid: 2400, ppid: 1, name: 'electron', exe: 'C:\\x\\electron.exe', commandLine: 'electron' };
  const r = buildNativeScan({
    ...BASE,
    processes: [QQ_MAIN, other],
    hookedPids: new Set(),
    listening: [{ port: 3210, pid: 2400 }],
    ports: [3210]
  });
  assert.deepEqual(r.ids, []);
  assert.deepEqual(r.roots, []);
});

ok('NapCatWinBootMain 只有路径等于本目录启动器时才算（别的副本别乱杀）', () => {
  const mine = { pid: 900, ppid: 1, name: 'NapCatWinBootMain', exe: 'C:\\QQAgent\\snowluma\\NapCatWinBootMain.exe', commandLine: '' };
  const theirs = { pid: 901, ppid: 1, name: 'NapCatWinBootMain', exe: 'C:\\Other\\NapCat\\NapCatWinBootMain.exe', commandLine: '' };
  const r = buildNativeScan({ ...BASE, processes: [mine, theirs], ports: [] });
  assert.deepEqual(r.ids, [900]);
  assert.equal(r.matched[0].via, 'process');
});

ok('embeddedPid（内置模式已知 PID）直接进候选', () => {
  const r = buildNativeScan({ ...BASE, processes: [], ports: [], embeddedPid: 1234 });
  assert.deepEqual(r.ids, [1234]);
  assert.deepEqual(r.roots, [1234]);   // 没有父链信息时 root 就是自己
});

ok('输入不是数组 → 返回 null（调用方据此回落 PowerShell）', () => {
  assert.equal(buildNativeScan({ ...BASE, processes: null }), null);
  assert.equal(buildNativeScan({ ...BASE, processes: 'nope' }), null);
});

ok('多个候选共用同一个 root 时 roots 去重', () => {
  const r = buildNativeScan({
    ...BASE,
    processes: [QQ_MAIN, QQ_RENDERER, QQ_GPU],
    listening: [{ port: 3002, pid: 42776 }, { port: 3003, pid: 44804 }],
    ports: [3002, 3003]
  });
  assert.deepEqual(r.ids, [42776, 44804]);
  assert.deepEqual(r.roots, [38484]);
});

console.log(`\n[napcat-scan-native] ${pass} 项全部通过`);
