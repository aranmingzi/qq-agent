// 注入清单（qqnt.json）与本机 QQ 版本的对齐（单元测试；不碰真 QQ 安装目录）
//
// 钉的是这个事故：面板显示"协议端已启动"、`NapCatWinBootHook.dll` 确实注入进去了，
// 但 3003 永远没人听，日志停在 `[FFmpeg]` 就断。成因是清单里写的是 9.9.22-40990，
// 而机器上的 QQ 早已是 9.9.36-53644。
//
// 上游 NapCatQQ 停更后，这条对齐没有任何版本能帮你做 —— 所以它必须是启动前自动动作，
// 而不是文档里那句"记得重生成 qqnt.json"。这个测试守的就是"自动"这两个字。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectQQVersion,
  buildPatchManifest,
  manifestStatus,
  ensurePatchManifest,
  noteQQVersion,
  listQQVersionDirs,
  qqInstallRoot,
} from '../src/napcat-manifest.js';

const mkRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-qqnt-'));

/** 造一份假的 QQ 安装：<root>/QQ.exe + versions/<ver>/resources/app/package.json */
function fakeQQ({ versions, ledger }) {
  const root = mkRoot();
  fs.writeFileSync(path.join(root, 'QQ.exe'), 'MZ');
  for (const [name, pkg] of Object.entries(versions)) {
    const app = path.join(root, 'versions', name, 'resources', 'app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8');
  }
  if (ledger !== undefined) {
    fs.writeFileSync(path.join(root, 'versions', 'config.json'), JSON.stringify(ledger, null, 2), 'utf8');
  }
  return path.join(root, 'QQ.exe');
}

// 9.9.36 的真实形状：main 指向 asar 启动器、isByteCodeShell、**没有 verHash**
const PKG_9936 = {
  name: 'qq-chat',
  version: '9.9.36-53644',
  private: true,
  main: './application.asar/app_launcher/index.js',
  buildVersion: '53644',
  isPureShell: true,
  isByteCodeShell: true,
  platform: 'win32',
  eleArch: 'x64',
};

// ── ① 版本目录按 build 号排序，不是字典序 ────────────────────────────────
{
  const exe = fakeQQ({ versions: { '9.9.9-999': PKG_9936, '9.9.36-53644': PKG_9936, '9.9.100-100000': PKG_9936 } });
  const dirs = listQQVersionDirs(qqInstallRoot(exe));
  assert.deepStrictEqual(dirs.map((d) => d.name), ['9.9.100-100000', '9.9.36-53644', '9.9.9-999'],
    '字典序会把 9.9.100 排到 9.9.36 后面，那就会一直读到旧版本');
}

// ── ② 有账本时以账本为准（热更新切换版本的瞬间，目录比账本新） ─────────────
{
  const exe = fakeQQ({
    versions: { '9.9.36-53644': PKG_9936, '9.9.37-54395': { ...PKG_9936, version: '9.9.37-54395' } },
    ledger: { curVersion: '9.9.36-53644' },
  });
  const d = detectQQVersion(exe);
  assert.strictEqual(d.version, '9.9.36-53644');
  assert.strictEqual(d.source, 'versions/config.json');
  // 账本落后于目录时必须说出来：下次 QQ 启动会切到新的，那时候清单又得过期一次
  assert.ok(d.notes.some((n) => n.includes('9.9.37-54395')), '没提醒"磁盘上有更新版本"');
}

// ── ③ 账本写了但目录不存在 → 退回最高 build，并且要说清楚 ─────────────────
{
  const exe = fakeQQ({
    versions: { '9.9.36-53644': PKG_9936 },
    ledger: { curVersion: '9.9.40-60000' },
  });
  const d = detectQQVersion(exe);
  assert.strictEqual(d.version, '9.9.36-53644', '账本指向不存在的版本时应退回磁盘实际存在的');
  assert.ok(d.notes.some((n) => n.includes('9.9.40-60000')), '没说明为什么没用账本');
}

// ── ④ 没有账本、没有 exe 路径、没有版本目录：返回 error，不抛异常 ──────────
{
  assert.ok(detectQQVersion('').error, 'qqExe 为空应返回 error');
  assert.ok(detectQQVersion(path.join(mkRoot(), 'nope', 'QQ.exe')).error, '目录不存在应返回 error');
  const empty = fakeQQ({ versions: {} });
  assert.ok(detectQQVersion(empty).error, '没有任何版本目录应返回 error');
}

// ── ⑤ 清单 = 原 package.json 逐字段照抄 + main/version/buildVersion 三处改 ──
{
  const exe = fakeQQ({ versions: { '9.9.36-53644': PKG_9936 }, ledger: { curVersion: '9.9.36-53644' } });
  const built = buildPatchManifest(detectQQVersion(exe));
  assert.strictEqual(built.json.main, './loadNapCat.js');
  assert.strictEqual(built.json.version, '9.9.36-53644');
  assert.strictEqual(built.json.buildVersion, '53644');
  // 这几个字段参与 Electron 启动决策，少一个就是另一种崩法
  assert.strictEqual(built.json.isByteCodeShell, true);
  assert.strictEqual(built.json.isPureShell, true);
  assert.strictEqual(built.json.eleArch, 'x64');
  assert.strictEqual(built.json.name, 'qq-chat');
}

// ── ⑥ 旧清单里的 verHash / linux* 必须被清掉 ─────────────────────────────
{
  const legacy = { ...PKG_9936, version: '9.9.22-40990', verHash: '2c9d3f6c', linuxVersion: '3.2.20-40990', linuxVerHash: 'ec800879' };
  const exe = fakeQQ({ versions: { '9.9.22-40990': legacy }, ledger: { curVersion: '9.9.22-40990' } });
  const built = buildPatchManifest(detectQQVersion(exe));
  assert.ok(!('verHash' in built.json), 'verHash 必须清掉：新版 QQ 没有这个字段，带着会让版本比对不过');
  assert.ok(!('linuxVersion' in built.json));
  assert.ok(!('linuxVerHash' in built.json));
}

// ── ⑦ 已对齐时一个字节都不写（幂等） ─────────────────────────────────────
{
  const exe = fakeQQ({ versions: { '9.9.36-53644': PKG_9936 }, ledger: { curVersion: '9.9.36-53644' } });
  const dir = mkRoot();
  // 先从一份旧清单开始，这样"第一次写"才有备份可谈
  fs.writeFileSync(path.join(dir, 'qqnt.json'), JSON.stringify({ main: './old.js', version: '9.9.22-40990' }, null, 2));
  const detected = detectQQVersion(exe);
  const first = ensurePatchManifest(dir, detected);
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.changed, true, '第一次应该写');

  const before = fs.readFileSync(path.join(dir, 'qqnt.json'), 'utf8');
  const second = ensurePatchManifest(dir, detected);
  assert.strictEqual(second.changed, false, '第二次不该再写');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'qqnt.json'), 'utf8'), before, '内容被改动了');

  // 备份只该有一份（第一次那份），重复调用不该堆一堆 .bak
  const baks = fs.readdirSync(dir).filter((f) => f.startsWith('qqnt.json.bak-'));
  assert.strictEqual(baks.length, 1, `备份文件被重复创建：${baks.join(', ')}`);
}

// ── ⑦b 首次启动（目录里压根没有 qqnt.json）要能写成功 ────────────────────
{
  const exe = fakeQQ({ versions: { '9.9.36-53644': PKG_9936 }, ledger: { curVersion: '9.9.36-53644' } });
  const dir = mkRoot();
  const r = ensurePatchManifest(dir, detectQQVersion(exe));
  assert.strictEqual(r.ok, true, '没有 qqnt.json 不是错误，是"该写一份"');
  assert.strictEqual(r.changed, true);
  assert.ok(fs.existsSync(path.join(dir, 'qqnt.json')));
  assert.strictEqual(fs.readdirSync(dir).filter((f) => f.includes('.bak-')).length, 0,
    '没东西可备份时不该造出一个空备份');
}

// ── ⑧ 版本变了 → 自动重建并留备份；旧文件内容要能原样找回 ─────────────────
{
  const dir = mkRoot();
  const oldExe = fakeQQ({ versions: { '9.9.22-40990': { ...PKG_9936, version: '9.9.22-40990' } }, ledger: { curVersion: '9.9.22-40990' } });
  ensurePatchManifest(dir, detectQQVersion(oldExe));
  const oldText = fs.readFileSync(path.join(dir, 'qqnt.json'), 'utf8');
  assert.ok(oldText.includes('9.9.22-40990'));

  const newExe = fakeQQ({ versions: { '9.9.37-54395': { ...PKG_9936, version: '9.9.37-54395', buildVersion: '54395' } }, ledger: { curVersion: '9.9.37-54395' } });
  const r = ensurePatchManifest(dir, detectQQVersion(newExe));
  assert.strictEqual(r.changed, true);
  assert.strictEqual(r.from, '9.9.22-40990');
  assert.strictEqual(r.to, '9.9.37-54395');
  assert.ok(fs.existsSync(r.backup), '没留备份，出问题就回不去了');
  assert.strictEqual(fs.readFileSync(r.backup, 'utf8'), oldText, '备份内容不是改动前那一份');
  assert.ok(fs.readFileSync(path.join(dir, 'qqnt.json'), 'utf8').includes('9.9.37-54395'));
}

// ── ⑨ manifestStatus 的判据只看两个决定启动的字段 ─────────────────────────
{
  const exe = fakeQQ({ versions: { '9.9.36-53644': PKG_9936 }, ledger: { curVersion: '9.9.36-53644' } });
  const dir = mkRoot();
  const detected = detectQQVersion(exe);
  ensurePatchManifest(dir, detected);

  // 别的字段变了不算不对齐（QQ 加了无关字段不该触发重写 + 备份）
  const cur = JSON.parse(fs.readFileSync(path.join(dir, 'qqnt.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'qqnt.json'), JSON.stringify({ ...cur, someNewField: 1 }, null, 2));
  assert.strictEqual(manifestStatus(dir, detected).aligned, true, '无关字段不该判成不对齐');

  // main 被改回去了 → 必须判成不对齐
  fs.writeFileSync(path.join(dir, 'qqnt.json'), JSON.stringify({ ...cur, main: './application.asar/app_launcher/index.js' }, null, 2));
  assert.strictEqual(manifestStatus(dir, detected).aligned, false, 'main 不对必须判成不对齐');
}

// ── ⑩ 待安装的更新包要出现在 notes 里（那是"明天就会哑"的信号） ────────────
{
  const exe = fakeQQ({ versions: { '9.9.36-53644': PKG_9936 }, ledger: { curVersion: '9.9.36-53644' } });
  const versionsRoot = path.join(qqInstallRoot(exe), 'versions');
  fs.writeFileSync(path.join(versionsRoot, '9.9.36-53644-9.9.37-54395.zip'), 'PK');
  const d = detectQQVersion(exe);
  assert.ok(d.notes.some((n) => n.includes('9.9.37-54395.zip')), '待安装更新包没被识别');
  // 但判定版本不能被这个 zip 带偏
  assert.strictEqual(d.version, '9.9.36-53644', 'zip 不该被当成版本目录');
}

// ── ⑪ 版本漂移记录：只在"确认变过"时喊，首次记录不吵 ────────────────────
{
  const stateFile = path.join(mkRoot(), 'napcat-qq-version.json');
  const lines = [];

  // 首次：记下来但不喊（新装机器不该被"升级了"吓一跳）
  const first = noteQQVersion(stateFile, '9.9.36-53644', { log: (l) => lines.push(l) });
  assert.strictEqual(first.changed, true);
  assert.strictEqual(first.from, '');
  assert.strictEqual(lines.length, 0, '首次记录就喊"升级了"，新装机器会被误导');
  assert.ok(fs.existsSync(stateFile));

  // 同版本：什么都不做
  const same = noteQQVersion(stateFile, '9.9.36-53644', { log: (l) => lines.push(l) });
  assert.strictEqual(same.changed, false);
  assert.strictEqual(lines.length, 0);

  // 真的变了：喊一句，且要说清"该回退 QQ 而不是调 NapCat"
  const moved = noteQQVersion(stateFile, '9.9.37-54395', { log: (l) => lines.push(l) });
  assert.strictEqual(moved.changed, true);
  assert.strictEqual(moved.from, '9.9.36-53644');
  assert.strictEqual(moved.to, '9.9.37-54395');
  assert.strictEqual(lines.length, 1);
  assert.ok(lines[0].includes('9.9.36-53644') && lines[0].includes('9.9.37-54395'), '日志里没说清从哪个版本变到哪个');
  assert.ok(lines[0].includes('3003'), '没给出"3003 没人听"这个可观测症状');
  assert.ok(lines[0].includes('回退 QQ'), '没给出该往哪个方向排查');

  // 落盘的是新版本，下次启动不会再重复喊
  assert.strictEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).version, '9.9.37-54395');
  const again = noteQQVersion(stateFile, '9.9.37-54395', { log: (l) => lines.push(l) });
  assert.strictEqual(again.changed, false);
  assert.strictEqual(lines.length, 1, '同一版本被重复喊了');

  // 空版本不写（探测失败时传进来的是空串，不能把记录清成空）
  const empty = noteQQVersion(stateFile, '', { log: (l) => lines.push(l) });
  assert.strictEqual(empty.changed, false);
  assert.strictEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).version, '9.9.37-54395', '空版本把记录覆盖了');
}

// ── ⑫ 状态文件写不进去（目录不可写）时不抛异常，启动路径不能被带崩 ─────────
{
  const blocked = path.join(mkRoot(), 'a-file-not-a-dir');
  fs.writeFileSync(blocked, 'x');            // 让 mkdir 一个"文件下面的目录"必然失败
  const stateFile = path.join(blocked, 'sub', 'napcat-qq-version.json');
  assert.doesNotThrow(() => noteQQVersion(stateFile, '9.9.36-53644', { log: () => {} }),
    '写不进去就抛异常：这条路径在启动流程上，会把整个 launchSnowluma 带崩');
}

console.log('✔ 注入清单对齐（12 条）通过');
