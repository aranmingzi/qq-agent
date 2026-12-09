// 控制台人设页的主人号入口（2026-11-03）
//
// 背景：装上之后「谁是主人」这件事在界面上根本没法回答——persona.masterQQ 只存在
// config.json 里，控制台的人设页没有输入框。用户要么去翻文档手改 JSON，要么永远
// 让身份闸报「persona.masterQQ 为空 —— 主人识别会失效」。
//
// 这个测试守三件事：
//   ① 类型与出厂配置里真的有这个字段（少了它 draft 里读不到，输入框永远是空）
//   ② 人设页有输入且会写回配置（onChange → update('masterQQ')）
//   ③ 只收数字（手滑粘贴一个带空格的号，后端 identity 会当成另一个人）
//
// 为什么用源码断言：这条链路唯一的失败形态是"界面上根本没有这个框"或
// "改了但没提交"，跑 HTTP 接口测试永远是绿的（接口本来就支持）。
//
// 跑法：node test/test-console-masterqq-field.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

const types = read('console/src/types/index.ts');
const demo = read('console/src/lib/demo-settings.ts');
const page = read('console/src/features/settings/persona/persona-page.tsx');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push([true, name]);
  } catch (error) {
    results.push([false, name, error?.message]);
  }
}

check('PersonaConfig 里有 masterQQ', () => {
  const block = types.slice(types.indexOf('export interface PersonaConfig'), types.indexOf('export interface PersonaTemplate'));
  assert.ok(block.length > 40, '找不到 PersonaConfig，锚点失效');
  assert.match(block, /masterQQ:\s*string/, 'PersonaConfig 缺少 masterQQ: string');
});

check('demo 配置带 masterQQ（否则 demo 模式下 draft.masterQQ 是 undefined）', () => {
  const block = demo.slice(demo.indexOf('persona: {'), demo.indexOf('allow: {'));
  assert.ok(block.length > 20, '找不到 demo persona，锚点失效');
  assert.match(block, /masterQQ:/, 'demo persona 缺少 masterQQ');
});

check('人设页有主人号输入框', () => {
  assert.ok(page.includes('id="persona-masterqq"'), '找不到 persona-masterqq 输入框');
  assert.match(page, /value=\{masterQQ\}/, '输入框没有绑定 masterQQ');
});

check('改了就进 draft（否则点保存也写不回去）', () => {
  assert.match(page, /update\('masterQQ'/, "缺少 update('masterQQ', ...)");
});

check('输入只收数字', () => {
  // 号码里混进空格/横线时后端不会报错，只会静默认不出主人——比报错更贵
  assert.match(page, /replace\(\/\[\^0-9\]\/g, ''\)/, 'masterQQ 输入没有过滤非数字');
});

check('主人号为空时给提示，不静默通过', () => {
  assert.ok(page.includes('masterQQError'), '缺少 masterQQError —— 填错了没人拦');
  const block = page.slice(page.indexOf('const masterQQError'), page.indexOf('const masterQQError') + 220);
  assert.match(block, /length < 5/, '校验没有位数判据');
});

check('保存仍走整块 persona（masterQQ 跟着 draft 一起提交）', () => {
  assert.match(page, /settings\.save\(\{ persona: draft \}\)/, '保存路径变了，masterQQ 可能不再随 persona 提交');
});

check('主人识别区块有独立的「保存主人号」按钮（不依赖右上角保存人设）', () => {
  assert.ok(page.includes('保存主人号'), '缺少「保存主人号」按钮文案');
  assert.match(page, /const saveMasterQQ\s*=/, '缺少 saveMasterQQ 回调');
});

check('独立保存只提交 masterQQ 一个字段（不连带重传整块 persona）', () => {
  const block = page.slice(page.indexOf('const saveMasterQQ'), page.indexOf('const saveMasterQQ') + 420);
  assert.match(block, /persona:\s*\{\s*masterQQ\s*\}/, 'saveMasterQQ 没有只提交 { persona: { masterQQ } }');
});

const failed = results.filter(([ok]) => !ok);
for (const [ok, name, message] of results) {
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` —— ${message}`}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
