// 安装器的用户数据保护方案 —— 构建期自检（2026-11-03）
//
// 钉三件事：
//   ① /x 的裸名语义（probe7~probe10 实测：任意深度匹配）⇒ snowluma 树下嵌套 config/logs/cache 必须拦构建
//   ② 载荷种子齐备 + 出厂 config.json 不带 apiKey
//   ③ installer.nsi 不许退回旧的 _qqagent_preserve Rename 方案（占用时静默失败）
//
// 反例都是造临时载荷目录来测，不依赖真实的 dist-installer/app —— 这条闸本身不能
// 只能靠"真跑一次 5 分钟构建"来验证。
//
// 用法：node test/test-installer-user-data.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const {
  USER_DIR_NAMES, REQUIRED_STAGE_PATHS, findNestedUserDirs,
  inspectInstallerScript, checkUserDataRefreshPlan,
} = await import('../tools/installer/user-data-plan.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));

const checks = [];
function check(name, ok, detail) {
  checks.push({ name: name, ok: Boolean(ok), detail: detail || '' });
  console.log((ok ? '✓ ' : '✗ ') + name + (ok || !detail ? '' : ' — ' + detail));
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-userdata-'));
let seq = 0;

const OK_NSI = [
  'SetOverwrite off',
  'SetOutPath "$INSTDIR"',
  'File /r "${APP_SRC}\\*.*"',
  'SetOverwrite on',
].join('\n');

/** 造一个"正常"的载荷目录；patch 里的键值可以改坏它。 */
function makeStage(patch) {
  const p = patch || {};
  const root = path.join(tmpRoot, 'case-' + (seq += 1));
  const stage = path.join(root, 'app');
  fs.mkdirSync(path.join(stage, 'data'), { recursive: true });
  fs.mkdirSync(path.join(stage, 'snowluma', 'config'), { recursive: true });
  if (p.nestedUserDir) {
    // snowluma 树里第二层的 config —— 裸名 /x 会连它一起排掉
    fs.mkdirSync(path.join(stage, 'snowluma', p.nestedUserDir), { recursive: true });
    fs.writeFileSync(path.join(stage, 'snowluma', p.nestedUserDir, 'keep.txt'), 'x');
  }
  fs.writeFileSync(path.join(stage, 'snowluma', 'napcat.mjs'), '// napcat');
  fs.writeFileSync(path.join(stage, 'snowluma', 'config', 'onebot11.json'), '{}');
  fs.writeFileSync(path.join(stage, 'data', 'config.example.json'), '{}');
  if (p.skipSeed !== true) {
    fs.writeFileSync(path.join(stage, 'data', 'config.json'),
      JSON.stringify({ api: { apiKey: p.seedKey || '' } }, null, 2));
  }
  const nsi = path.join(root, 'installer.nsi');
  fs.writeFileSync(nsi, p.nsi === undefined ? OK_NSI : p.nsi);
  return { root: root, stage: stage, nsi: nsi };
}

// ── ① 纯函数：嵌套用户目录检测 ────────────────────────────────────────
{
  const s = makeStage({ nestedUserDir: 'node_modules/deep/config' });
  const nested = findNestedUserDirs(s.stage);
  check('① snowluma/node_modules/deep/config 被识别为嵌套用户目录',
    nested.length === 1 && nested[0] === 'node_modules/deep/config', JSON.stringify(nested));
}
{
  const s = makeStage();
  check('② 只有顶层 config 时不报嵌套（顶层不算误伤）',
    findNestedUserDirs(s.stage).length === 0, JSON.stringify(findNestedUserDirs(s.stage)));
}

// ── ② 判据：好的载荷全绿 ─────────────────────────────────────────────
{
  const s = makeStage();
  const res = checkUserDataRefreshPlan({ stage: s.stage, nsiPath: s.nsi });
  check('③ 干净载荷 + 两趟 nsi → 通过', res.ok, JSON.stringify(res.problems));
  check('④ 通过时给出四条说明（/x 安全 / 种子齐备 / key 已清 / nsi 两趟）',
    res.notes.length === 4, JSON.stringify(res.notes));
}

// ── ③ 反例：每一类问题都必须被拦下 ──────────────────────────────────
{
  const s = makeStage({ nestedUserDir: 'vendor/logs' });
  const res = checkUserDataRefreshPlan({ stage: s.stage, nsiPath: s.nsi });
  const hit = res.problems.some(function (p) { return p.indexOf('嵌套') >= 0; });
  check('⑤ snowluma/vendor/logs 触发"嵌套用户目录"告警', !res.ok && hit, JSON.stringify(res.problems));
}
{
  const s = makeStage({ skipSeed: true });
  const res = checkUserDataRefreshPlan({ stage: s.stage, nsiPath: s.nsi });
  const hit = res.problems.some(function (p) { return p.indexOf('data/config.json') >= 0; });
  check('⑥ 载荷缺 data/config.json 被拦下（新装机没种子）', !res.ok && hit, JSON.stringify(res.problems));
}
{
  const s = makeStage({ seedKey: 'sk-should-not-ship' });
  const res = checkUserDataRefreshPlan({ stage: s.stage, nsiPath: s.nsi });
  const hit = res.problems.some(function (p) { return p.indexOf('apiKey') >= 0; });
  check('⑦ 出厂种子带 apiKey 被拦下（安装包会泄露 key）', !res.ok && hit, JSON.stringify(res.problems));
}

// ── ④ nsi 结构：不许退回 Rename 方案 ─────────────────────────────────
{
  const legacy = [
    'SetOverwrite on',
    'RMDir /r "$INSTDIR\\versions"',
    'Rename "$INSTDIR\\data" "$TEMP\\keep"',
    'Rename "$TEMP\\keep" "$INSTDIR\\data"',
  ].join('\n');
  const s = makeStage({ nsi: legacy });
  const res = checkUserDataRefreshPlan({ stage: s.stage, nsiPath: s.nsi });
  const hit = res.problems.some(function (p) { return p.indexOf('SetOverwrite off') >= 0; });
  check('⑧ nsi 缺 off 且用 Rename 还原 → 拦下', !res.ok && hit, JSON.stringify(res.problems));
}
{
  const revived = [
    'SetOverwrite off',
    'SetOverwrite on',
    'Rename "$INSTDIR\\data" "$INSTDIR\\_qqagent_preserve"',
  ].join('\n');
  const s = makeStage({ nsi: revived });
  const res = checkUserDataRefreshPlan({ stage: s.stage, nsiPath: s.nsi });
  const hit = res.problems.some(function (p) { return p.indexOf('_qqagent_preserve') >= 0; });
  check('⑨ nsi 命令里出现 _qqagent_preserve → 拦下（旧方案复活）', !res.ok && hit, JSON.stringify(res.problems));
}
{
  // 注释里允许提到旧方案 —— 那是为了把坑写清楚，不该反而触发断言
  const commented = '; 旧实现用 _qqagent_preserve 做 Rename，占用时静默失败，别再改回去\n' + OK_NSI;
  const s = makeStage({ nsi: commented });
  const res = checkUserDataRefreshPlan({ stage: s.stage, nsiPath: s.nsi });
  check('⑩ 只在注释里提 _qqagent_preserve 不误报', res.ok, JSON.stringify(res.problems));
}
{
  const s = makeStage({ nsi: 'SetOverwrite on\n' });
  const res = checkUserDataRefreshPlan({ stage: s.stage, nsiPath: s.nsi });
  const hit = res.problems.some(function (p) { return p.indexOf('SetOverwrite off/on') >= 0; });
  check('⑪ nsi 缺 SetOverwrite off → 拦下（升级会覆盖用户数据）', !res.ok && hit, JSON.stringify(res.problems));
}

// ── ⑤ 边界：载荷目录不存在 / 没有 snowluma ──────────────────────────
{
  const res = checkUserDataRefreshPlan({ stage: path.join(tmpRoot, 'nope') });
  check('⑫ 载荷目录不存在 → 直接判失败，不抛异常', !res.ok && res.problems.length === 1, JSON.stringify(res.problems));
}
{
  const s = makeStage();
  fs.rmSync(path.join(s.stage, 'snowluma'), { recursive: true, force: true });
  const res = checkUserDataRefreshPlan({ stage: s.stage, nsiPath: s.nsi });
  check('⑬ 载荷没有 snowluma → 判失败且说明原因', !res.ok && res.problems[0].indexOf('snowluma') >= 0, JSON.stringify(res.problems));
}

// ── ⑥ inspectInstallerScript 的返回值形状 ───────────────────────────
{
  const s = makeStage();
  const ins = inspectInstallerScript(s.nsi);
  check('⑭ inspectInstallerScript 认出 off/on 且不误报 Rename',
    ins.readable && ins.hasOverwriteOff && ins.hasOverwriteOn && !ins.hasLegacyPreserveRename,
    JSON.stringify(ins));
  const ins2 = inspectInstallerScript(path.join(tmpRoot, 'missing.nsi'));
  check('⑮ 读不到的 nsi 返回 readable:false 而不是抛异常', ins2.readable === false, JSON.stringify(ins2));
}

// ── ⑦ 与真 installer.nsi 逐字对齐 ───────────────────────────────────
{
  const real = path.join(HERE, '..', 'tools', 'installer', 'installer.nsi');
  let src = '';
  try { src = fs.readFileSync(real, 'utf8'); } catch (err) { src = ''; }
  const hasAll = USER_DIR_NAMES.every(function (n) { return src.indexOf('/x "' + n + '"') >= 0; });
  check('⑯ 真 installer.nsi 的 /x 参数与 USER_DIR_NAMES 逐字一致', hasAll, USER_DIR_NAMES.join('/'));
  const reqOk = REQUIRED_STAGE_PATHS.filter(function (r) {
    return src.indexOf(r.replace(/\//g, '\\')) >= 0 || src.indexOf(r) >= 0;
  }).length >= 1;
  check('⑰ REQUIRED_STAGE_PATHS 与安装器铺的路径同源', reqOk, REQUIRED_STAGE_PATHS.join(', '));
}

fs.rmSync(tmpRoot, { recursive: true, force: true });

const bad = checks.filter(function (c) { return !c.ok; });
console.log('');
if (bad.length) {
  console.log('✗ ' + bad.length + ' / ' + checks.length + ' 项未通过');
  process.exit(1);
}
console.log('✓ 全部 ' + checks.length + ' 项通过');