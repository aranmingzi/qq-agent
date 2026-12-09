// 版本化安装布局判据（2026-11-03，P1）
//
// install-layout.js 是「启动器」与「安装器」共用的判据叶子：它只读不写、
// 只 import node: 内置。本测试钉四件事：
//   ① 路径拼接（programRootOf 等）—— 拼错一个字符，启动器就会去错目录找程序
//   ② validateCurrent 对坏指针的六种拒绝 —— 判据松一格 = 回滚挑到半成品
//   ③ effectiveProgram 的 current → previous 回退（必须带 fallback:true）
//   ④ listVersions / pruneVersions —— 安装中断残骸不许被列成「可启动」
//
// 用法：node test/test-install-layout.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-layout-'));

const {
  LAYOUT_SCHEMA, DEFAULT_APP_ID,
  versionsDirOf, versionDirOf, programRootOf, currentFileOf, installFileOf, runtimeExeOf,
  readJsonFile, readCurrentInfo, readInstallInfo, readPackageInfo,
  compareVersions, pathInside, pathEq,
  listVersions, validateCurrent, effectiveProgram, pruneVersions,
} = await import('../src/install-layout.js');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

const ROOT = path.join(tmp, 'install');
fs.mkdirSync(ROOT, { recursive: true });

// 造一个「像真的」版本目录：versions/<v>/app/package.json
function makeVersion(version, { pkgVersion = version, appId = DEFAULT_APP_ID } = {}) {
  const dir = programRootOf(ROOT, version);
  fs.mkdirSync(dir, { recursive: true });
  const pkg = { name: 'qq-agent', version: pkgVersion };
  if (appId) pkg.appId = appId;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg), 'utf8');
  return dir;
}

// ── ① 路径拼接 ──────────────────────────────────────────────────────
check('① versionsDirOf 指向 <root>/versions',
  versionsDirOf(ROOT) === path.join(ROOT, 'versions'), versionsDirOf(ROOT));
check('② programRootOf 指向 versions/<v>/app',
  programRootOf(ROOT, '1.2.0') === path.join(ROOT, 'versions', '1.2.0', 'app'),
  programRootOf(ROOT, '1.2.0'));
check('③ 指针与运行时路径',
  currentFileOf(ROOT) === path.join(ROOT, 'current.json')
  && installFileOf(ROOT) === path.join(ROOT, 'install.json')
  && runtimeExeOf(ROOT) === path.join(ROOT, 'runtime', 'electron', 'QQ Agent.exe'),
  runtimeExeOf(ROOT));

// ── ② 版本号比较 ────────────────────────────────────────────────────
check('④ 版本号比较：升序 / 相等 / 预发布低于正式 / 非法返回 null',
  compareVersions('1.1.0', '1.2.0') === -1
  && compareVersions('1.2.0', '1.1.9') === 1
  && compareVersions('1.2.0', '1.2.0') === 0
  && compareVersions('1.2.0-beta.1', '1.2.0') === -1
  && compareVersions('1.2.0', '1.2.0-beta.1') === 1
  && compareVersions('v1.2.0', '1.2.0') === null
  && compareVersions('', '1.0.0') === null);

// ── ③ 路径包含判定 ──────────────────────────────────────────────────
check('⑤ pathInside：子目录在父内为真、相等为假、反向为假',
  pathInside(path.join(ROOT, 'data', 'x.json'), path.join(ROOT, 'data')) === true
  && pathInside(path.join(ROOT, 'data'), path.join(ROOT, 'data')) === false
  && pathInside(ROOT, path.join(ROOT, 'data')) === false);
check('⑥ pathEq：Windows 大小写不敏感，盘符大小写不影响',
  pathEq(ROOT, ROOT.toUpperCase(), { platform: 'win32' }) === true
  && pathEq(ROOT, ROOT.toUpperCase(), { platform: 'linux' }) === false);

// ── ④ 读写指针文件 ──────────────────────────────────────────────────
check('⑦ readCurrentInfo：文件不存在返回 null（不是抛错）',
  readCurrentInfo(ROOT) === null);

fs.writeFileSync(currentFileOf(ROOT), '{ 这不是 JSON', 'utf8');
let threw = '';
try { readCurrentInfo(ROOT); } catch (err) { threw = String(err && err.message); }
check('⑧ readCurrentInfo：文件坏掉必须抛错（不许静默当没有）', threw !== '', threw);

// BOM 要能吃掉：Windows 编辑器写的 UTF-8 BOM 会让 JSON.parse 直接失败
fs.writeFileSync(currentFileOf(ROOT), '\uFEFF{"schema":1,"current":"1.2.0"}', 'utf8');
check('⑨ readJsonFile 去 BOM 后能解析',
  readCurrentInfo(ROOT)?.current === '1.2.0', JSON.stringify(readCurrentInfo(ROOT)));

fs.writeFileSync(installFileOf(ROOT), JSON.stringify({ schema: 1, appId: DEFAULT_APP_ID, layout: 'versioned' }), 'utf8');
check('⑩ readInstallInfo 能读 install.json',
  readInstallInfo(ROOT)?.layout === 'versioned', JSON.stringify(readInstallInfo(ROOT)));

// ── ⑤ validateCurrent：坏指针六种拒绝 + 一种通过 ────────────────────
makeVersion('1.1.0');
makeVersion('1.2.0');

const good = { schema: 1, current: '1.2.0', previous: '1.1.0', health: 'pending', failures: 0 };
check('⑪ 合法指针通过，并给出 programRoot',
  validateCurrent({ installRoot: ROOT, record: good }).ok === true
  && validateCurrent({ installRoot: ROOT, record: good }).programRoot === programRootOf(ROOT, '1.2.0'));

check('⑫ schema 不对直接拒',
  validateCurrent({ installRoot: ROOT, record: { ...good, schema: 2 } }).ok === false);
check('⑬ current 为空直接拒',
  validateCurrent({ installRoot: ROOT, record: { ...good, current: '  ' } }).ok === false);
check('⑭ previous 是数字直接拒',
  validateCurrent({ installRoot: ROOT, record: { ...good, previous: 1 } }).ok === false);
check('⑮ health 非法值直接拒',
  validateCurrent({ installRoot: ROOT, record: { ...good, health: 'fine' } }).ok === false);
check('⑯ 指向的版本目录不存在直接拒',
  validateCurrent({ installRoot: ROOT, record: { ...good, current: '9.9.9' } }).ok === false);

// 目录名与 package.json 里的 version 不一致 = 安装中断残骸
const brokenRoot = programRootOf(ROOT, '1.3.0');
fs.mkdirSync(brokenRoot, { recursive: true });
fs.writeFileSync(path.join(brokenRoot, 'package.json'), JSON.stringify({ version: '1.2.9' }), 'utf8');
check('⑰ 目录名与 package.json 版本不一致直接拒（残骸不许当可启动）',
  validateCurrent({ installRoot: ROOT, record: { ...good, current: '1.3.0' } }).ok === false,
  JSON.stringify(validateCurrent({ installRoot: ROOT, record: { ...good, current: '1.3.0' } })));

// appId 不匹配 = 装的不是我们家的东西
makeVersion('1.4.0', { appId: 'com.other.app' });
check('⑱ appId 不匹配直接拒',
  validateCurrent({ installRoot: ROOT, record: { ...good, current: '1.4.0' } }).ok === false);

// ── ⑥ effectiveProgram：current → previous 回退 ──────────────────────
const okNow = effectiveProgram({ installRoot: ROOT, record: good });
check('⑲ current 可用时直接用，不回退',
  okNow.ok === true && okNow.version === '1.2.0' && okNow.fallback === false, JSON.stringify(okNow));

const rolled = effectiveProgram({ installRoot: ROOT, record: { ...good, current: '9.9.9' } });
check('⑳ current 坏掉 → 退到 previous，且带 fallback:true',
  rolled.ok === true && rolled.version === '1.1.0' && rolled.fallback === true && !!rolled.reason,
  JSON.stringify(rolled));

const dead = effectiveProgram({ installRoot: ROOT, record: { ...good, current: '9.9.9', previous: '8.8.8' } });
check('㉑ current 与 previous 都不可用 → 明确失败（不许假装能起）',
  dead.ok === false && !!dead.error, JSON.stringify(dead));

const noPrev = effectiveProgram({ installRoot: ROOT, record: { ...good, current: '9.9.9', previous: null } });
check('㉒ 没有 previous 时失败信息保留 current 的原因',
  noPrev.ok === false && /9\.9\.9|版本目录不存在/.test(noPrev.error), String(noPrev.error));

// ── ⑦ listVersions：只列真的能起的 ──────────────────────────────────
const listed = listVersions(ROOT);
const names = listed.map((v) => v.version);
check('㉓ listVersions 跳过残骸（1.3.0）与坏 appId 之外的正常版本，按升序返回',
  names.join(',') === '1.1.0,1.2.0,1.4.0', names.join(','));

// ── ⑧ pruneVersions：只留 keep，删不掉要如实报 ──────────────────────
const pr = pruneVersions(ROOT, { keep: ['1.2.0', '1.1.0'] });
check('㉔ pruneVersions 只留 keep 里的版本',
  pr.removed.sort().join(',') === '1.3.0,1.4.0'
  && fs.existsSync(versionDirOf(ROOT, '1.2.0'))
  && !fs.existsSync(versionDirOf(ROOT, '1.4.0')),
  JSON.stringify(pr));

makeVersion('2.0.0');
const pr2 = pruneVersions(ROOT, { keep: ['1.2.0'], rm: () => { throw new Error('EPERM: 被占用'); } });
check('㉕ 删不掉时进 failed 而不是谎报删掉了',
  pr2.failed.length > 0 && pr2.failed.some((f) => /EPERM/.test(f.error)) === true,
  JSON.stringify(pr2));
check('㉖ 删不掉时目录还在（"报成功但没删"才是最坏的情况）',
  fs.existsSync(versionDirOf(ROOT, '2.0.0')) === true);

// ── ⑨ 常量面 ────────────────────────────────────────────────────────
check('㉗ 常量与 appId 与 package.json 一致',
  LAYOUT_SCHEMA === 1 && DEFAULT_APP_ID === 'com.qqagent.desktop');

// 收尾
fs.rmSync(tmp, { recursive: true, force: true });
const bad = checks.filter((c) => !c.ok);
console.log(`\n[install-layout] 结果 ${checks.length - bad.length} 通过 / ${bad.length} 失败`);
if (bad.length) { console.log('失败项：' + bad.map((c) => c.name).join('、')); process.exit(1); }
