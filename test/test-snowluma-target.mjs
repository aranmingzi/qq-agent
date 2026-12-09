// 协议端地址（本机/远程）+ QQ 安装路径 + 电脑版 QQ 预检（单元测试，不起任何进程）
//
// 钉的是「QQagent 登录 QQ 和电脑版 QQ 不能同时登录」这条线路上最贵的三个坑：
//   ① 地址填了远程，本机还去注入 QQ —— 用户以为在连另一台机器，实际本机又开了一个客户端互顶；
//   ② QQ 路径填错时静默回落到注册表那份安装 —— 注入成功、账号登错，最难查；
//   ③ 电脑版 QQ 占着同一份安装时照样启动 —— 面板显示"已启动"，账号永远离线。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isLoopbackHost, parseEndpoint, resolveSnowlumaTarget, describeSnowlumaTarget,
  buildDesktopQQScript, desktopQQConflict, sameQQInstall
} from '../src/snowluma-target.js';
import { findQQExecutable, listQQInstalls } from '../src/napcat-process.js';

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push([true, name]);
  } catch (error) {
    results.push([false, name, error?.message]);
  }
}

// ── ① 本机判定：localhost / [::1] 也算本机 ────────────────────────────
check('本机主机名', () => {
  for (const host of ['127.0.0.1', 'localhost', 'LOCALHOST', '::1', '[::1]', '0.0.0.0', 'localhost.']) {
    assert.equal(isLoopbackHost(host), true, `${host} 应判为本机`);
  }
  for (const host of ['192.168.1.5', '10.0.0.2', 'nas.local', '']) {
    assert.equal(isLoopbackHost(host), false, `${host} 不该判成本机`);
  }
});

// ── ② 空配置 = 本机默认端口；坏地址不抛异常 ───────────────────────────
check('缺省地址', () => {
  const ws = parseEndpoint('', { protocol: 'ws:', port: 3001 });
  assert.equal(ws.host, '127.0.0.1');
  assert.equal(ws.port, 3001);
  assert.equal(ws.loopback, true);
  assert.equal(ws.error, '');
});

check('显式端口与坏地址', () => {
  const ws = parseEndpoint('ws://192.168.1.9:4001', { protocol: 'ws:', port: 3001 });
  assert.equal(ws.host, '192.168.1.9');
  assert.equal(ws.port, 4001);
  assert.equal(ws.loopback, false);

  const bad = parseEndpoint('不是地址', { protocol: 'ws:', port: 3001 });
  assert.equal(bad.loopback, true, '解析失败按本机处理，不能让一句话法错误把协议端判成远程');
  assert.match(bad.error, /地址格式不对/);
});

// ── ③ 本机 / 远程 / 混填 ──────────────────────────────────────────────
check('本机协议端', () => {
  const t = resolveSnowlumaTarget({ wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000' });
  assert.equal(t.remote, false);
  assert.equal(t.mixed, false);
  assert.deepEqual(t.errors, []);
});

check('远程协议端', () => {
  const t = resolveSnowlumaTarget({ wsUrl: 'ws://192.168.1.9:3001', httpUrl: 'http://192.168.1.9:3000' });
  assert.equal(t.remote, true);
  assert.match(describeSnowlumaTarget(t), /远程主机/);
});

check('ws 本机 + http 远程：标 mixed，但不判成远程', () => {
  const t = resolveSnowlumaTarget({ wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://192.168.1.9:3000' });
  assert.equal(t.remote, false, 'remote 只跟 wsUrl 走，否则一个手滑的 httpUrl 会让本机永远不启动协议端');
  assert.equal(t.mixed, true);
  assert.ok(t.errors.some((e) => e.includes('不同机器')));
});

// ── ④ QQ 路径：填了就只认它，绝不回落 ─────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-qqpath-'));
const fakeQq = path.join(tmp, 'QQ.exe');
fs.writeFileSync(fakeQq, '', 'utf8');

check('显式路径可用', () => {
  if (process.platform !== 'win32') return; // 路径定位只在 Windows 上有意义
  assert.equal(findQQExecutable(fakeQq), path.resolve(fakeQq));
});

check('显式路径写错时返回空，不回落到注册表那份安装', () => {
  if (process.platform !== 'win32') return;
  const missing = path.join(tmp, 'nope', 'QQ.exe');
  assert.equal(findQQExecutable(missing), '', '回落会让"第二份 QQ 配错了"变成"静默用了第一份"');
});

check('显式路径指向目录不算', () => {
  if (process.platform !== 'win32') return;
  assert.equal(findQQExecutable(tmp), '');
});

// ── ⑤ 电脑版 QQ 检测脚本：排掉渲染子进程、认出被注入的 QQ ─────────────
check('检测脚本的判据', () => {
  const script = buildDesktopQQScript({ hookDll: 'C:\\QQAgent\\snowluma\\NapCatWinBootHook.dll' });
  assert.ok(script.includes("$hookName = 'NapCatWinBootHook.dll'"), '要按 dll 名认"已被注入的 QQ"');
  assert.ok(script.includes("--type="), '渲染子进程也叫 QQ.exe，必须按命令行排掉');
  assert.ok(script.includes('ConvertTo-Json'), '结果要能被子进程读回来');
  assert.ok(script.includes('exit 0'), 'PowerShell 的 exit code 噪声很大，正常路径要显式 exit 0');
  assert.ok(!/taskkill/i.test(script), '这是只读检测，绝不能带杀进程');
});

// ── ⑥ 冲突判定：只有"同一份安装"才拦 ──────────────────────────────────
check('同一份安装 = 冲突', () => {
  const qq = path.join(tmp, 'QQ.exe');
  const c = desktopQQConflict({ desktopQQ: [{ pid: 1234, path: qq }], qqExe: qq });
  assert.ok(c, '电脑版 QQ 占着同一份安装时必须拦');
  assert.equal(c.items[0].pid, 1234);
});

check('两份独立安装 = 放行', () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-qqpath2-'));
  const c = desktopQQConflict({
    desktopQQ: [{ pid: 1234, path: path.join(other, 'QQ.exe') }],
    qqExe: path.join(tmp, 'QQ.exe')
  });
  assert.equal(c, null, '第二个 QQ 安装可以和电脑版共存，不该拦');
});

check('拿不到路径时不拦（宁可不报，也不误拦）', () => {
  assert.equal(desktopQQConflict({ desktopQQ: [{ pid: 9, path: '' }], qqExe: fakeQq }), null);
  assert.equal(desktopQQConflict({ desktopQQ: [], qqExe: fakeQq }), null);
  assert.equal(desktopQQConflict({ desktopQQ: [{ pid: 9, path: fakeQq }], qqExe: '' }), null);
});

// ── ⑦ 同一份安装的不同写法：大小写 / 尾随分隔符 / 正斜杠 / junction / 硬链接 ──
// 这几条曾经把"用户其实只有一份 QQ"判成"两份独立安装"（于是放行 → 注入撞单实例），
// 也是"我明明用的不是同一份"这类反馈的源头：判据必须落在真实路径/真实文件上。
const upper = path.join(tmp, 'QQ.EXE');
check('大小写 + 尾随反斜杠 + 正斜杠写法都算同一份', () => {
  for (const written of [upper, tmp.replace(/\//g, '\\') + '\\QQ.exe', tmp.split(path.sep).join('/') + '/QQ.exe']) {
    const c = desktopQQConflict({ desktopQQ: [{ pid: 1, path: written }], qqExe: fakeQq });
    assert.ok(c, `${written} 应判为同一份安装`);
    assert.equal(c.reason, 'same-dir');
  }
});

check('junction 链过去的目录算同一份（realpath 展开）', () => {
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-link-')), 'linked');
  if (process.platform === 'win32') {
    fs.symlinkSync(tmp, link, 'junction');
  } else {
    fs.symlinkSync(tmp, link);
  }
  const c = desktopQQConflict({ desktopQQ: [{ pid: 2, path: path.join(link, 'QQ.exe') }], qqExe: fakeQq });
  assert.ok(c, 'junction 只是同一份安装的另一种写法，必须拦');
  assert.equal(c.reason, 'same-dir');
});

check('硬链接到同一个 QQ.exe 也算同一份', () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-hard-'));
  const hard = path.join(other, 'QQ.exe');
  try {
    fs.linkSync(fakeQq, hard);
  } catch {
    return; // 跨卷/无权限时跳过，不把环境限制算成失败
  }
  const c = desktopQQConflict({ desktopQQ: [{ pid: 3, path: hard }], qqExe: fakeQq });
  assert.ok(c, '磁盘上是同一个文件，再启动照样只激活旧窗口');
  assert.equal(c.reason, 'same-file');
});

check('sameQQInstall 与冲突判定同口径', () => {
  assert.equal(sameQQInstall(fakeQq, upper), true);
  assert.equal(sameQQInstall(fakeQq, ''), false);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-qqpath3-'));
  const otherExe = path.join(other, 'QQ.exe');
  fs.writeFileSync(otherExe, '', 'utf8');
  assert.equal(sameQQInstall(fakeQq, otherExe), false);
});

// ── ⑧ 本机安装清单：只列真实存在的，并展开 junction/短名去重 ──────────
check('listQQInstalls 只返回存在的 QQ.exe 且去重', () => {
  if (process.platform !== 'win32') return;
  const list = listQQInstalls([fakeQq, upper, path.join(tmp, 'missing', 'QQ.exe')]);
  assert.ok(list.some((p) => p.toLowerCase() === path.resolve(fakeQq).toLowerCase()), '正在跑的那份必须出现在清单里');
  assert.equal(list.filter((p) => p.toLowerCase() === path.resolve(fakeQq).toLowerCase()).length, 1, '同一份安装的多种写法只留一条');
  assert.ok(!list.some((p) => /missing/i.test(p)), '不存在的路径不能进清单');
});

for (const [ok, name, message] of results) {
  console.log(`${ok ? '✓' : '✗'} ${name}${!ok && message ? `\n    ${message}` : ''}`);
}
const failed = results.filter(([ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);