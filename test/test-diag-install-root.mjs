/**
 * diag 的安装根反推（单测）—— 版本化安装后 diag 自己住在
 * <安装根>/versions/<v>/app/scripts/ 里，若把 ROOT 当安装根，每台装好的机器都会
 * 看到三句假话：「指针读不到」「没有 versions/」「开发树运行」，data/ 也会指到
 * 版本目录里那个不存在的 data/。假红灯稀释真红灯，这条测试就是钉住它。
 *
 * 覆盖：
 *   · 版本化安装树 → 认出安装根，指针/版本目录/共享运行时都读对。
 *   · 开发树 → 老实说"开发树（程序目录就是根）"，不假装成装机树。
 *   · 目录名与 package.json 版本不一致（安装中断的残骸）→ 不认成装机树。
 *   · 没有 runtime/electron → 不认成装机树（缺共享运行时根本起不来）。
 *   · diag 只读：跑完 current.json 一个字节都没变。
 *
 * 运行：node test/test-diag-install-root.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log('  ✓ ' + name);
  } else {
    failed += 1;
    console.log('  x ' + name + (extra ? '  —— ' + extra : ''));
  }
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

/**
 * 造一棵"像装机树"的目录。diag 只需要 src/（verify-payload.js、install-layout.js、
 * update-pubkey.js 都在里面），所以复制整个 src/ 最省事也最接近真实。
 */
function makeInstallRoot({ version = PKG_VERSION, dirName = null, withRuntime = true, nameInPkg = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-diag-'));
  const verDir = path.join(root, 'versions', dirName || version);
  const app = path.join(verDir, 'app');
  fs.mkdirSync(app, { recursive: true });
  copyDir(path.join(ROOT, 'src'), path.join(app, 'src'));
  fs.mkdirSync(path.join(app, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'diag.mjs'), path.join(app, 'scripts', 'diag.mjs'));
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({
    name: 'qq-agent', version: nameInPkg || version, appId: 'com.qqagent.desktop',
  }, null, 2));
  if (withRuntime) {
    // diag 判「共享运行时在不在」看的是 exe 本身，不是目录 —— 造个占位 exe，
    // 不然测试会以为 diag 判错了（实际是这个 fixture 少造了关键文件）。
    fs.mkdirSync(path.join(root, 'runtime', 'electron'), { recursive: true });
    fs.writeFileSync(path.join(root, 'runtime', 'electron', 'QQ Agent.exe'), 'MZ placeholder');
  }
  // BUILD-INFO.txt 在安装根（不是版本程序目录）—— 装机的权威构建信息。
  fs.writeFileSync(path.join(root, 'BUILD-INFO.txt'), 'schema=1\nversion=' + version + '\nlayout=versioned\n');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'launcher'), { recursive: true });
  fs.writeFileSync(path.join(root, 'current.json'), JSON.stringify({
    schema: 1, current: version, previous: null, health: 'ok', failures: 0,
    updatedAt: '2026-11-02T14:00:00.000Z',
  }, null, 2));
  fs.writeFileSync(path.join(root, 'install.json'), JSON.stringify({
    schema: 1, appId: 'com.qqagent.desktop', layout: 'versioned', version,
  }, null, 2));
  return { root, app };
}

function runDiag(diagFile, { env = {} } = {}) {
  const out = path.join(os.tmpdir(), 'diag-test-' + process.pid + '-' + Math.random().toString(16).slice(2) + '.txt');
  const r = spawnSync(process.execPath, [diagFile, '--out', out], {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, ...env },
  });
  let report = '';
  try { report = fs.readFileSync(out, 'utf8'); fs.rmSync(out, { force: true }); } catch { /* 没写出来就是空 */ }
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', report };
}

function pick(report, label) {
  const line = report.split(/\r?\n/).find((l) => l.startsWith(label));
  return line ? line.slice(label.length).trim() : '';
}

try {
  // ── ① 版本化安装树：必须认出安装根 ────────────────────────────────
  {
    const { root, app } = makeInstallRoot();
    const diagFile = path.join(app, 'scripts', 'diag.mjs');
    const before = fs.readFileSync(path.join(root, 'current.json'));
    const r = runDiag(diagFile);
    check('diag 在装机树里能跑完（exit 0）', r.status === 0, 'status=' + r.status + ' ' + r.stderr.slice(-300));
    // ① 节与 ⑧ 节都会打「安装根」这一行，① 节带后缀"（版本化安装：…）"。
    const installRootLine = pick(r.report, '安装根').split('（')[0].trim();
    check('安装根 = 安装树根，不是版本程序目录', installRootLine === root, installRootLine);
    check('安装根来源说明是"按结构反推"', /反推/.test(pick(r.report, '安装根来源')), pick(r.report, '安装根来源'));
    check('数据目录落在安装根的 data/（版本目录里没有 data/）',
      pick(r.report, '数据目录').replace('（已重定向，不是程序目录里的 data/）', '').trim() === path.join(root, 'data'),
      pick(r.report, '数据目录'));
    check('指针读到了（current/health/failures 都对）',
      pick(r.report, '指针').includes('current=' + PKG_VERSION) && pick(r.report, '指针').includes('health=ok'),
      pick(r.report, '指针'));
    check('版本目录列表认出了这一版', /1 个/.test(pick(r.report, '版本目录')), pick(r.report, '版本目录'));
    check('共享运行时判为在（不是"缺失"）', !/\*\*缺失\*\*/.test(pick(r.report, '共享运行时')), pick(r.report, '共享运行时'));
    check('BUILD-INFO 从安装根读到（不是"不在"）', /^\s*在（装机包的权威构建信息）/.test(pick(r.report, 'BUILD-INFO')), pick(r.report, 'BUILD-INFO').slice(0, 80));
    const after = fs.readFileSync(path.join(root, 'current.json'));
    check('diag 只读：current.json 一字节未变', Buffer.compare(before, after) === 0);
    fs.rmSync(root, { recursive: true, force: true });
  }

  // ── ② 开发树：老实说自己是开发树 ──────────────────────────────────
  {
    const r = runDiag(path.join(ROOT, 'scripts', 'diag.mjs'));
    check('开发树 diag 跑完（exit 0）', r.status === 0, r.stderr.slice(-300));
    check('开发树安装根 = 工程根', pick(r.report, '安装根').split('（')[0].trim() === ROOT, pick(r.report, '安装根'));
    check('开发树来源标注为"开发树"', /开发树/.test(pick(r.report, '安装根来源')), pick(r.report, '安装根来源'));
  }

  // ── ③ 目录名与 package.json 版本不一致 → 不认成装机树 ─────────────
  {
    const { root, app } = makeInstallRoot({ dirName: '1.3.0', version: '1.3.0', nameInPkg: '1.2.0' });
    const diagFile = path.join(app, 'scripts', 'diag.mjs');
    const r = runDiag(diagFile);
    const installRoot = pick(r.report, '安装根').split('（')[0].trim();
    check('版本对不上的残骸目录不被认成装机树', installRoot === app, '安装根=' + installRoot);
    check('并且明说按开发树处理（不假装有指针）', /开发树/.test(pick(r.report, '安装根来源')), pick(r.report, '安装根来源'));
    fs.rmSync(root, { recursive: true, force: true });
  }

  // ── ④ 缺 runtime/electron → 不认成装机树 ─────────────────────────
  {
    const { root, app } = makeInstallRoot({ withRuntime: false });
    const diagFile = path.join(app, 'scripts', 'diag.mjs');
    const r = runDiag(diagFile);
    const installRoot = pick(r.report, '安装根').split('（')[0].trim();
    check('没有 runtime/electron 的树不被认成装机树', installRoot === app, '安装根=' + installRoot);
    fs.rmSync(root, { recursive: true, force: true });
  }

  // ── ⑤ 不传 --out 时报告落在安装根，不写进版本程序目录 ─────────────
  {
    const { root, app } = makeInstallRoot();
    const diagFile = path.join(app, 'scripts', 'diag.mjs');
    const r = spawnSync(process.execPath, [diagFile], { encoding: 'utf8', timeout: 120000, env: { ...process.env } });
    const stray = fs.readdirSync(app).filter((n) => /^diag-report-/.test(n));
    const placed = fs.readdirSync(root).filter((n) => /^diag-report-/.test(n));
    check('默认输出落在安装根（不是版本程序目录）', r.status === 0 && placed.length === 1 && stray.length === 0,
      'root=' + placed.length + ' programDir=' + stray.length + ' ' + (r.stderr || '').slice(-200));
    fs.rmSync(root, { recursive: true, force: true });
  }

  // ── ⑥ QQAGENT_INSTALL_ROOT 显式指定优先于反推 ────────────────────
  {
    const { root, app } = makeInstallRoot();
    const diagFile = path.join(app, 'scripts', 'diag.mjs');
    const r = runDiag(diagFile, { env: { QQAGENT_INSTALL_ROOT: root } });
    check('显式 env 时来源标为 QQAGENT_INSTALL_ROOT', /QQAGENT_INSTALL_ROOT/.test(pick(r.report, '安装根来源')), pick(r.report, '安装根来源'));
    fs.rmSync(root, { recursive: true, force: true });
  }
} catch (e) {
  failed += 1;
  console.log('  x 测试自身抛错：' + (e && e.stack ? e.stack : e));
}

console.log('');
console.log('[diag 安装根] 结果 ' + passed + ' 通过 / ' + failed + ' 失败');
process.exit(failed === 0 ? 0 : 1);
