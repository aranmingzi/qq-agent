// 扫码登录的「刷新二维码」必须真的换码（2026-11-03）
//
// 真实反馈：面板右上角那个刷新按钮点了没反应——图标转一下，二维码一个像素都不变。
// 根因不是后端：POST /api/snowluma/login/refresh-qr 一直好使，qrcode.png 的 mtime
// 真的会变。坏在按钮只调了 loadQr()，那是「重读元数据」而不是「让 NapCat 换一张码」。
//
// 这个测试守四件事（用源码断言，因为失败形态是"点了没变化"，HTTP 层全绿）：
//   ① 右上角按钮调的是 refreshQr，不是 loadQr
//   ② refreshQr 真的打了 refresh-qr 接口
//   ③ 图上的缓存破坏值必须随刷新递增（qrBust）——只靠 qrAt 会撞秒显示旧图
//   ④ 4 秒轮询在手动刷新期间让位（否则它把忙碌态提前清掉，看起来"刷新完了"）
//
// 跑法：node test/test-console-qr-refresh.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

const panel = read('console/src/features/snowluma/login-panel.tsx');
const api = read('console/src/lib/api.ts');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push([true, name]);
  } catch (error) {
    results.push([false, name, error?.message]);
  }
}

function section(from, to) {
  const start = panel.indexOf(from);
  assert.ok(start >= 0, '锚点失效：找不到 ' + from);
  const end = to ? panel.indexOf(to, start) : panel.length;
  assert.ok(end > start, '锚点失效：找不到 ' + to);
  return panel.slice(start, end);
}

check('refreshQr 真的调了 refresh-qr 接口', () => {
  const body = section('const refreshQr = useCallback', 'const loadMeta = useCallback');
  assert.ok(body.includes('api.snowlumaRefreshQr()'), 'refreshQr 没有调用 snowlumaRefreshQr()');
  assert.ok(body.includes('await loadQr()'), '刷新后没有重读二维码元数据');
});

check('刷新失败会告诉用户，不静默', () => {
  const body = section('const refreshQr = useCallback', 'const loadMeta = useCallback');
  assert.ok(body.includes('toast('), '刷新失败没有 toast —— 用户只会觉得"点了没反应"');
});

check('刷新忙碌态是独立的，不复用 qrLoading', () => {
  const body = section('const refreshQr = useCallback', 'const loadMeta = useCallback');
  assert.ok(body.includes('setQrRefreshing(true)'), '没有设置 qrRefreshing');
  assert.ok(/finally[\s\S]{0,240}setQrRefreshing\(false\)/.test(body), '没有在 finally 里复位 qrRefreshing');
});

check('图片地址带 qrBust（只靠 qrAt 会撞秒显示旧图）', () => {
  const at = panel.indexOf('/api/snowluma/qr.png?t=');
  assert.ok(at >= 0, '找不到二维码图片地址');
  const expr = panel.slice(at, at + 160);
  assert.ok(expr.includes('qrBust'), 'qr.png 的缓存破坏参数没有并入 qrBust');
  const body = section('const refreshQr = useCallback', 'const loadMeta = useCallback');
  assert.ok(body.includes('setQrBust('), 'refreshQr 没有递增 qrBust');
});

check('轮询在手动刷新期间让位', () => {
  const start = panel.indexOf('const timer = window.setInterval');
  assert.ok(start >= 0, '找不到 4 秒轮询');
  const body = panel.slice(start, panel.indexOf('clearInterval(timer)'));
  assert.ok(body.includes('refreshingRef.current'), '轮询没有检查 refreshingRef —— 会抢同一个 state');
});

check('右上角按钮调的是 refreshQr', () => {
  const start = panel.indexOf('aria-label="刷新登录二维码"');
  assert.ok(start >= 0, '找不到右上角刷新按钮');
  const block = panel.slice(Math.max(0, start - 400), start);
  assert.ok(block.includes('void refreshQr()'), '右上角按钮还在调 loadQr() —— 这就是"刷新没反应"的原样');
});

check('空态那个「刷新二维码」按钮走同一条路径', () => {
  // 锚点要唯一：'刷新二维码' 也出现在 refreshQr 的 toast 标题里，直接 indexOf 会抓错地方
  const start = panel.indexOf('                  刷新二维码\n                </Button>');
  assert.ok(start >= 0, '找不到空态刷新按钮');
  const block = panel.slice(Math.max(0, start - 600), start);
  assert.ok(block.includes('void refreshQr()'), '空态按钮还在自己走一套刷新逻辑');
});

check('api.snowlumaRefreshQr 打的是 POST refresh-qr', () => {
  // 注意：要从 api.ts 里取，不是 panel —— section() 只认 panel
  const start = api.indexOf('async snowlumaRefreshQr()');
  assert.ok(start >= 0, 'api.ts 里找不到 snowlumaRefreshQr');
  const body = api.slice(start, api.indexOf('async snowlumaPasswordLogin(', start));
  assert.ok(body.includes('/api/snowluma/login/refresh-qr'), '接口路径变了');
  assert.ok(body.includes("method: 'POST'"), 'refresh-qr 必须是 POST');
});

const failed = results.filter(([ok]) => !ok);
for (const [ok, name, message] of results) {
  console.log((ok ? '✓' : '✗') + ' ' + name + (ok ? '' : ' —— ' + message));
}
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过');
process.exit(failed.length ? 1 : 0);
