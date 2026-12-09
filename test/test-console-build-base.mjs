// 控制台构建产物基路径判据（2026-11-13，白屏复发第 2 次）
//
// 背景：ui-console 是 `vite build --base=/console/ --outDir=../ui-console` 的产物，
// 由 src/app.js 以 /console/ 前缀静态托管，Electron 载入的也是 /console/。
// 一旦某次构建把 base 写成别的绝对路径（历史上出现过 macOS 的
// /Users/<user>/.dsh/profiles/.../console/），index.html 的 <script src> 与
// bundle 里内联的 modulepreload base 都会指向一个 404 的地址：
//   · <script> 404 → 入口永不执行 → #root 永远空 → 白屏
//   · modulepreload 404 → 控制台刷一整屏请求失败（哪怕入口侥幸命中）
// 这类错误在真实浏览器里是「一片空白」，靠肉眼看不出来，所以在这里钉死。
//
// 用法：node test/test-console-build-base.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONSOLE_DIR = path.join(ROOT, 'ui-console');
const INDEX = path.join(CONSOLE_DIR, 'index.html');
const BASE = '/console/';

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

// ── 0. 产物存在性 ───────────────────────────────────────────────────────────
// 没构建过（开发树首次 clone）就跳过，不算失败；构建过就必须自洽。
if (!fs.existsSync(INDEX)) {
  console.log('· ui-console/index.html 不存在（未构建），跳过');
  process.exit(0);
}

const html = fs.readFileSync(INDEX, 'utf8');

// ── 1. index.html 里每条资源引用都必须落在 /console/ 下 ─────────────────────
// 相对路径（./assets/）也算通过：由 /console/ 页面解析后同样落在 /console/assets/。
// 只拒绝「绝对但不是 /console/」的引用。
const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
const assetRefs = refs.filter((ref) => /(?:^|\/)assets\//.test(ref) || ref.endsWith('.js') || ref.endsWith('.css'));
check('index.html 至少引用一个入口资源', assetRefs.length > 0, `refs=${refs.length}`);

const badRefs = assetRefs.filter((ref) => {
  if (/^data:|^https?:\/\//.test(ref)) return false;
  if (ref.startsWith('./') || ref.startsWith('assets/')) return false;
  return !ref.startsWith(BASE);
});
check(
  'index.html 资源引用全部基于 /console/（无外机绝对路径）',
  badRefs.length === 0,
  badRefs.join(', ')
);

// ── 2. 入口脚本必须真的存在 ─────────────────────────────────────────────────
// 这一条是白屏的直接判据：src 指向的文件不在 = 入口不执行 = 白屏。
const entryRef = (html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/) || [])[1] || '';
check('index.html 有 module 入口脚本', Boolean(entryRef), '未找到 <script type="module" src=...>');
if (entryRef) {
  const entryName = entryRef.split('/').pop();
  check('入口脚本文件存在于 ui-console/assets', fs.existsSync(path.join(CONSOLE_DIR, 'assets', entryName)), entryName);
}

// ── 3. modulepreload / stylesheet 指向的文件也要在 ──────────────────────────
const linkRefs = [...html.matchAll(/<link[^>]+href="([^"]+)"/g)]
  .map((m) => m[1])
  .filter((ref) => ref.startsWith(BASE));
const missingLinks = linkRefs.filter((ref) => {
  const name = ref.slice(BASE.length);
  return !fs.existsSync(path.join(CONSOLE_DIR, name));
});
check('modulepreload / stylesheet 目标全部存在', missingLinks.length === 0, missingLinks.join(', '));

// ── 4. bundle 内联的 base 常量不能是外机绝对路径 ────────────────────────────
// Vite 会把 base 内联进 __vitePreload 的 base 函数。这里出现过
// "/Users/10000/.dsh/profiles/desktop/node_modules/@dsh-ops/.../console/" + e。
// 只要资产目录里还有外机绝对路径前缀，懒加载分包就会整片 404（首屏可能不白，但点哪都空）。
const assetsDir = path.join(CONSOLE_DIR, 'assets');
const jsFiles = fs.existsSync(assetsDir)
  ? fs.readdirSync(assetsDir).filter((name) => name.endsWith('.js'))
  : [];
check('assets 目录有 js 产物', jsFiles.length > 0, `count=${jsFiles.length}`);

// 判据：出现「绝对路径 + /console/」这种外机前缀即违规。
// 允许的形态只有 "/console/"（本机基路径）与相对 "./"。
const FOREIGN_BASE = /["'`](\/(?:Users|home|root|opt|var|private)\/[^"'`]*\/console\/)/;
const offenders = [];
for (const name of jsFiles) {
  const text = fs.readFileSync(path.join(assetsDir, name), 'utf8');
  const hit = text.match(FOREIGN_BASE);
  if (hit) offenders.push(`${name}: ${hit[1]}`);
}
check(
  'bundle 内联 base 无外机绝对路径（/Users ・ /home ・ /root …）',
  offenders.length === 0,
  offenders.slice(0, 3).join(' | ')
);

// ── 5. Windows 盘符绝对路径同样不许出现 ────────────────────────────────────
const WIN_BASE = /["'`]([A-Za-z]:[\\/][^"'`]*[\\/]console[\\/])/;
const winOffenders = [];
for (const name of jsFiles) {
  const text = fs.readFileSync(path.join(assetsDir, name), 'utf8');
  const hit = text.match(WIN_BASE);
  if (hit) winOffenders.push(`${name}: ${hit[1]}`);
}
check('bundle 内联 base 无本机盘符绝对路径', winOffenders.length === 0, winOffenders.slice(0, 3).join(' | '));

// ── 6. 懒加载分包引用的每个 chunk 都要在磁盘上 ──────────────────────────────
// index-*.js 里 import("./xxx-page-HASH.js") 是全量写死的，少一个就点不开那一页。
const entryFile = entryRef ? entryRef.split('/').pop() : '';
if (entryFile && fs.existsSync(path.join(assetsDir, entryFile))) {
  const entryText = fs.readFileSync(path.join(assetsDir, entryFile), 'utf8');
  const lazyRefs = [...entryText.matchAll(/import\("\.\/([A-Za-z0-9_.-]+\.js)"\)/g)].map((m) => m[1]);
  const missingLazy = lazyRefs.filter((ref) => !fs.existsSync(path.join(assetsDir, ref)));
  check(
    `懒加载分包全部存在（${lazyRefs.length} 个）`,
    lazyRefs.length > 0 && missingLazy.length === 0,
    missingLazy.slice(0, 5).join(', ')
  );
}

const failed = checks.filter((item) => !item.ok);
if (failed.length) {
  console.error(`\nFAIL: ${failed.length} 项`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
