// 引擎根目录（ENGINE_ROOT）自检（2026-11-04）
//
// 背景：版本化安装的程序目录是 versions/<v>/app，**升级一版就换一个目录**。
// 引擎（rvc / diffsinger-env / gpt-sovits-app …，合计 47GB）如果跟着版本目录走，
// 每次升级都要人工补一遍 junction —— 忘了就是「重启后语音、唱歌全哑」，
// 而日志里只写「找不到 Python」，看着像引擎坏了。真机事故：1.2.3 修好，
// 升到 1.2.5 / 1.2.6 后引擎没跟过去，语音又哑了。
//
// 现在的契约（src/config.js 的 resolveEngineRoot）：
//   ① QQAGENT_ENGINE_ROOT 存在 → 用它（launcher 注入，最权威）
//   ② <安装根>/engines 真的存在 → 用它（安装根来自 QQAGENT_INSTALL_ROOT，
//      或从 ROOT 形状反推 <安装根>/versions/<版本>/app）
//   ③ 都不满足 → 回退 ROOT（开发树行为完全不变）
//
// 这里用**子进程真跑**，因为 ENGINE_ROOT 是模块加载期算出来的常量，
// 在同一个进程里改环境变量不生效。
//
// 用法：node test/test-engine-root.mjs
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-engine-root-'));

/**
 * 造一个版本化安装的目录骨架：<install>/versions/<v>/app/{src,engines?}
 * 把真实的 src/config.js 拷进去 —— 测的是真代码，不是复刻的假实现。
 */
function makeInstall({ version = '9.9.9', withEngines = true } = {}) {
  const installRoot = path.join(tmp, 'install-' + version + '-' + (withEngines ? 'ai' : 'noai'));
  const app = path.join(installRoot, 'versions', version, 'app');
  fs.mkdirSync(path.join(app, 'src'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'src', 'config.js'), path.join(app, 'src', 'config.js'));
  for (const dep of ['personas.js', 'json-store.js', 'atomic-write.js']) {
    const src = path.join(ROOT, 'src', dep);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(app, 'src', dep));
  }
  if (withEngines) fs.mkdirSync(path.join(installRoot, 'engines'), { recursive: true });
  return { installRoot, app };
}

/** 在子进程里加载指定 config.js，回读 ROOT / ENGINE_ROOT。 */
function probe(configFile, env = {}) {
  const script = `
    const c = await import(${JSON.stringify('file:///' + configFile.replace(/\\/g, '/'))});
    console.log(JSON.stringify({ root: c.ROOT, engineRoot: c.ENGINE_ROOT }));
  `;
  const base = { ...process.env };
  // 先把两个引擎变量清掉，避免外层 shell 的残留污染判定
  delete base.QQAGENT_ENGINE_ROOT;
  delete base.QQAGENT_INSTALL_ROOT;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...base, ...env },
  });
  const line = out.trim().split('\n').pop();
  return JSON.parse(line);
}

const p = (...s) => path.join(...s);

// ① launcher 显式注入 → 直接用它，哪怕装的是别的目录
check('① QQAGENT_ENGINE_ROOT 优先于一切', () => {
  const { installRoot } = makeInstall({ version: '9.9.1' });
  const custom = p(installRoot, 'some-other-engines');
  const r = probe(p(installRoot, 'versions', '9.9.1', 'app', 'src', 'config.js'), {
    QQAGENT_ENGINE_ROOT: custom,
    QQAGENT_INSTALL_ROOT: installRoot,
  });
  assert.equal(r.engineRoot, custom);
  assert.notEqual(r.root, custom);
});

// ② 只有 QQAGENT_INSTALL_ROOT、<安装根>/engines 存在 → 走共享目录
check('② QQAGENT_INSTALL_ROOT + engines 存在 → 用共享目录', () => {
  const { installRoot, app } = makeInstall({ version: '9.9.2', withEngines: true });
  const r = probe(p(app, 'src', 'config.js'), { QQAGENT_INSTALL_ROOT: installRoot });
  assert.equal(r.engineRoot, p(installRoot, 'engines'));
  assert.equal(r.root, app);
});

// ③ 没有任何环境变量 → 从目录形状反推（绕过 launcher 双击 exe 的场景）
check('③ 无环境变量时从 versions/<v>/app 形状反推安装根', () => {
  const { installRoot, app } = makeInstall({ version: '9.9.3', withEngines: true });
  const r = probe(p(app, 'src', 'config.js'));
  assert.equal(r.engineRoot, p(installRoot, 'engines'), '引擎没跟着版本目录走才算对');
  assert.equal(r.root, app);
});

// ④ 有安装根 env 但没建 engines → 回退程序目录（不能瞎拼一个不存在的路径）
check('④ 安装根没有 engines 目录 → 回退 ROOT', () => {
  const { installRoot, app } = makeInstall({ version: '9.9.4', withEngines: false });
  const byEnv = probe(p(app, 'src', 'config.js'), { QQAGENT_INSTALL_ROOT: installRoot });
  assert.equal(byEnv.engineRoot, app);
  const byShape = probe(p(app, 'src', 'config.js'));
  assert.equal(byShape.engineRoot, app);
});

// ⑤ 开发树（不是 versions/<v>/app 形状）→ ENGINE_ROOT === ROOT，行为不变
check('⑤ 开发树不设变量时 ENGINE_ROOT === ROOT', () => {
  const r = probe(p(ROOT, 'src', 'config.js'));
  assert.equal(r.engineRoot, r.root);
  assert.equal(r.root, ROOT);
});

// ⑥ 形状反推只认精确形状：目录名叫 app 但上层不是 versions 时不许乱认
check('⑥ 上层不叫 versions 时不做形状反推', () => {
  const odd = p(tmp, 'weird', 'app');
  fs.mkdirSync(p(odd, 'src'), { recursive: true });
  fs.copyFileSync(p(ROOT, 'src', 'config.js'), p(odd, 'src', 'config.js'));
  for (const dep of ['personas.js', 'json-store.js', 'atomic-write.js']) {
    const src = p(ROOT, 'src', dep);
    if (fs.existsSync(src)) fs.copyFileSync(src, p(odd, 'src', dep));
  }
  // 旁边放一个假的 engines，如果误判就会被选走
  fs.mkdirSync(p(tmp, 'weird', 'engines'), { recursive: true });
  const r = probe(p(odd, 'src', 'config.js'));
  assert.equal(r.engineRoot, odd, '形状不对时必须回退 ROOT');
});

// ⑦ 契约：引擎模块里不该再有 path.join(ROOT, '<引擎>')
//    （漏一处就是「升级后这个功能哑了」，而且只在真机上才暴露）
check('⑦ 引擎路径全部走 ENGINE_ROOT，没有残留 path.join(ROOT, 引擎)', () => {
  const ENGINE_DIRS = ['rvc', 'svc', 'ddsp-svc', 'diffsinger-hutao', 'diffsinger-env', 'gpt-sovits-app', 'gpt-sovits-models', 'seed-vc', 'songs', 'background_music'];
  const dir = p(ROOT, 'src');
  const left = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.js')) continue;
    const text = fs.readFileSync(p(dir, name), 'utf8');
    for (const d of ENGINE_DIRS) {
      if (new RegExp("path\\.join\\(ROOT,\\s*'" + d + "'").test(text)) left.push(name + ' → ' + d);
    }
  }
  assert.deepEqual(left, [], '这些地方还挂在版本目录上：' + left.join(', '));
});

// ⑧ 契约：不改引擎的路径必须留在 ROOT（cache / out / workspace 是用户产物）
check('⑧ 用户产物仍留在 ROOT（没被顺手改成 ENGINE_ROOT）', () => {
  const mustStay = [
    ['tools.js', "path.join(ROOT, 'cache'"],
    ['cover-song.js', "path.join(ROOT, 'cache'"],
    ['melody-auto.js', "path.join(ROOT, 'cache'"],
  ];
  for (const [file, needle] of mustStay) {
    const text = fs.readFileSync(p(ROOT, 'src', file), 'utf8');
    assert.ok(text.includes(needle), file + ' 里的 ' + needle + ' 不见了');
  }
});

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch { /* 清理失败不影响结论 */ }

console.log('');
if (failed) {
  console.error('[engine-root] 结果 ' + passed + ' 通过 / ' + failed + ' 失败');
  process.exit(1);
}
console.log('[engine-root] 结果 ' + passed + ' 通过 / 0 失败');
