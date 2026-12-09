// launchSnowluma 必须"启动前自动对齐注入清单"（源码级契约测试；不联网、不起进程）
//
// 钉的是这轮事故：上游 NapCatQQ 撤库后，NapCat 版本永远停在本地这一份，
// 而 QQ 每次自动升级都会单独把 qqnt.json 变成过期状态。以前这件事靠
// docs/协议端-9.9.36-2026-11-13.md 里那句"记得重生成 qqnt.json"，
// 也就是靠人记得 —— 记不住的时候表现是：面板显示"协议端已启动"、
// NapCatWinBootHook.dll 确实注入进去了，但 3003 永远没人听，
// 日志停在 `[FFmpeg]` 就断。
//
// 这个测试守两件事：
//   ① 对齐调用必须真的在 launchSnowluma 里、且在 spawn 引导器之前；
//   ② 对齐失败不能拦启动（探测可能错，但拦下去会让人连"试一下"都做不到）。
//
// 用法：node test/test-napcat-manifest-wire.mjs
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const APP = path.join(ROOT, 'src', 'app.js');

const src = fs.readFileSync(APP, 'utf8');
const lines = src.split(/\r?\n/);
const idxOf = (needle) => {
  const i = lines.findIndex((l) => l.includes(needle));
  assert.ok(i >= 0, `src/app.js 里找不到：${needle}`);
  return i;
};

// ── ① 模块被真的 import 了 ───────────────────────────────────────────────
assert.match(src, /from '\.\/napcat-manifest\.js'/, 'app.js 没 import napcat-manifest.js');
for (const name of ['detectQQVersion', 'ensurePatchManifest']) {
  assert.ok(src.includes(name), `没用到 ${name}：等于没接`);
}

// ── ② 对齐在 launchSnowluma 之内 ──────────────────────────────────────────
const launchIdx = idxOf('async function launchSnowluma');
const manifestIdx = idxOf('ensurePatchManifest(dir');
assert.ok(manifestIdx > launchIdx, 'ensurePatchManifest 不在 launchSnowluma 里（放外面就没人调）');

// ── ③ 必须在 spawn 引导器**之前**：注入用的是清单，spawn 之后再改已经晚了 ──
const spawnIdx = idxOf("spawn(launcherExe, launchArgs");
assert.ok(manifestIdx < spawnIdx,
  '对齐发生在 spawn 之后：清单在注入那一刻还是旧的，等于没对齐');

// ── ④ 用的是这次真正要启动的那份 QQ（qqExe），不是硬编码路径 ──────────────
assert.match(src, /detectQQVersion\(qqExe\)/,
  'detectQQVersion 必须吃 launchSnowluma 解析出的 qqExe：硬编码路径在"第二份 QQ 安装"场景下会读错版本');

// ── ⑤ 失败不拦启动 ────────────────────────────────────────────────────────
// 探测失败只写日志，continue 往下走。拦下去会变成"点了没反应"。
{
  const block = lines.slice(manifestIdx - 2, manifestIdx + 20).join('\n');
  assert.ok(!/return\s*\{\s*ok:\s*false/.test(block),
    '对齐失败竟然 return {ok:false}：探测错（QQ 装在非默认盘等）会让人连启动都做不到');
  assert.ok(/pushSnowlumaLog\(/.test(block), '对齐失败连日志都不写，出了问题没法查');
}

// ── ⑥ 整段被 try 包住：文件系统异常不能把启动路径带崩 ────────────────────
{
  // 从 ensurePatchManifest 往上找最近的 try {
  let depthOk = false;
  for (let i = manifestIdx; i >= Math.max(0, manifestIdx - 20); i--) {
    if (/^\s*try\s*\{/.test(lines[i])) { depthOk = true; break; }
  }
  assert.ok(depthOk, '对齐没有 try 包裹：读 QQ 目录抛异常会直接让 launchSnowluma 挂掉');
}

// ── ⑦ 版本探测必须读"账本"，而不是自己 glob 目录 ─────────────────────────
// 热更新切换版本的瞬间，目录比账本新；以目录为准会读到还没生效的版本。
const manifestSrc = fs.readFileSync(path.join(ROOT, 'src', 'napcat-manifest.js'), 'utf8');
assert.ok(manifestSrc.includes("'config.json'"), '没读 versions/config.json 的 curVersion');
assert.ok(/curVersion/.test(manifestSrc), '没取 curVersion 字段');

console.log('✔ 注入清单自动对齐接线（7 条）通过');
