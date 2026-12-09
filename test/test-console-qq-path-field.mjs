// 「QQ 程序路径」与「远程协议端」在控制台里的接线（源码级断言，不需要构建）
//
// 为什么测源码而不是跑浏览器：这两个字段的失效方式是"存下去了但没人读"，或者
// "读到了但界面不告诉用户"，都会在打包后静默发生，只有盯住接线才知道。
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (rel) => fs.readFileSync(new URL(`../console/src/${rel}`, import.meta.url), 'utf8');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push([true, name]);
  } catch (error) {
    results.push([false, name, error?.message]);
  }
}

const settings = read('features/settings/onebot/onebot-settings-page.tsx');
const page = read('features/snowluma/snowluma-page.tsx');
const api = read('lib/api.ts');
const types = read('types/index.ts');
const demo = read('lib/demo-settings.ts');

check('设置页有 QQ 程序路径输入框', () => {
  assert.match(settings, /id="onebot-qqpath"/);
  assert.match(settings, /draft\.qqPath/);
});

check('设置页保存时把 qqPath 一起提交', () => {
  assert.match(settings, /qqPath:\s*\(draft\.qqPath \?\? ''\)\.trim\(\)/);
});

check('设置页对远程地址给出"本机不注入"的警示', () => {
  assert.match(settings, /remoteHost/);
  assert.match(settings, /本机不会注入 QQ/);
});

check('状态类型带上 remote / endpoint', () => {
  assert.match(types, /remote\?: boolean;/);
  assert.match(types, /endpoint\?: string;/);
  assert.match(types, /qqPath: string;/);
});

check('api 解析 status.snowluma 的 remote / endpoint', () => {
  assert.match(api, /remote: Boolean\(snowluma\.remote\)/);
  assert.match(api, /endpoint: asString\(snowluma\.endpoint\)/);
});

check('演示数据补齐 qqPath（否则设置页会读到 undefined）', () => {
  assert.match(demo, /qqPath: ''/);
});

check('协议端页显示协议端位置', () => {
  assert.match(page, /协议端位置/);
  assert.match(page, /status\.snowluma\.remote/);
});

check('远程时本机的启动/关闭按钮被禁用', () => {
  assert.match(page, /disabled=\{running \|\| actionPending \|\| remote\}/);
  assert.match(page, /disabled=\{!running \|\| actionPending \|\| remote\}/);
});

for (const [ok, name, message] of results) {
  console.log(`${ok ? '✓' : '✗'} ${name}${!ok && message ? `\n    ${message}` : ''}`);
}
const failed = results.filter(([ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);