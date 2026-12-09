// paren-action.js 单测：出站括号动作剥除。
// 与 test-space-split.mjs 同一个形态：坏样本必须改、好样本必须原样放行。
import assert from 'node:assert/strict';
import { stripParenActions, scanParenActions } from '../src/paren-action.js';

let pass = 0;
const ok = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log('  ✓', name);
  } catch (error) {
    console.error('  ✗', name, '\n    ', error?.message ?? error);
    process.exitCode = 1;
  }
};

console.log('[paren-action]');

// ── 该摘的 ──────────────────────────────────────────────────────────────
ok('（笑）单独摘掉，正文保留', () => {
  const r = stripParenActions('（笑）困了');
  assert.ok(r.changed);
  assert.equal(r.stripped, 1);
  assert.equal(r.text, '困了');
});

ok('正文中间的动作描写摘掉且不留双空格', () => {
  const r = stripParenActions('好吧（叹气）随便你');
  assert.ok(r.changed);
  assert.equal(r.text, '好吧随便你');
});

ok('半角括号也管：(笑)', () => {
  const r = stripParenActions('还行(小声)吧');
  assert.ok(r.changed);
  assert.equal(r.text, '还行吧');
});

ok('多条动作一次摘干净', () => {
  const r = stripParenActions('（伸了个懒腰）困了（打哈欠）');
  assert.equal(r.stripped, 2);
  assert.equal(r.text, '困了');
});

ok('句尾动作摘掉不留尾空格', () => {
  const r = stripParenActions('真的假的（惊讶）');
  assert.ok(r.changed);
  assert.equal(r.text, '真的假的');
});

ok('多行文本：动作行整行消失，剩余行保留', () => {
  const r = stripParenActions('（挠头）\n你说的对\n（点头）确实');
  assert.ok(r.changed);
  assert.equal(r.text, '你说的对\n确实');
});

// ── 不该碰的 ────────────────────────────────────────────────────────────
ok('颜文字括号放行（括号里无汉字）', () => {
  const s = '还行吧(≧▽≦)';
  const r = stripParenActions(s);
  assert.equal(r.changed, false);
  assert.ok(r.text === s, '没改时返回原引用');
});

ok('英文括号注释放行：(qq)', () => {
  const r = stripParenActions('加我(qq)123');
  assert.equal(r.changed, false);
});

ok('数字括号放行：(2026)', () => {
  const r = stripParenActions('这是(2026)年的事');
  assert.equal(r.changed, false);
});

ok('代码块整段跳过', () => {
  const s = '```js\nconst x = 1; // （注释）\n```';
  const r = stripParenActions(s);
  assert.equal(r.changed, false);
});

ok('链接整段跳过', () => {
  const r = stripParenActions('看这个 https://example.com/a（转）');
  assert.equal(r.changed, false);
});

ok('方括号占位符不碰：[叹气] 是系统标记形态', () => {
  const r = stripParenActions('[叹气] 好吧');
  assert.equal(r.changed, false);
});

ok('空串安全', () => {
  const r = stripParenActions('');
  assert.equal(r.changed, false);
});

ok('整条只有括号动作 → 不摘（发空消息比发动作更糟）', () => {
  const r = stripParenActions('（笑）');
  assert.equal(r.changed, false);
});

ok('嵌套括号不碰', () => {
  const r = stripParenActions('（笑（内层））');
  assert.equal(r.changed, false);
});

ok('超长文本（>400 字）跳过', () => {
  const s = '字'.repeat(401) + '（笑）';
  assert.equal(stripParenActions(s).changed, false);
});

// ── 探测模式（strip=false 只数不改）────────────────────────────────────
ok('探测模式返回命中数但不修改', () => {
  const s = '（笑）好吧（叹气）(qq)';
  const r = stripParenActions(s, { strip: false });
  assert.equal(r.stripped, 2);
  assert.equal(r.changed, false);
  assert.equal(r.text, s);
});

ok('scanParenActions 列出位置与 token', () => {
  const s = '好吧（叹气）随便';
  const scan = scanParenActions(s);
  assert.equal(scan.count, 1);
  assert.equal(scan.hits[0].token, '（叹气）');
  assert.equal(scan.hits[0].at, 2);
});

// ── rule-audit 检出器口径对齐 ───────────────────────────────────────────
ok('与 rule-audit paren-aside 同判据：括号内含汉字才算动作', () => {
  // rule-audit 的判据：括号里含中文 = 违规；纯符号 = 放行
  // 闸门摘的恰好就是检出器命中的 —— 两边不会互相打架
  const bad = stripParenActions('困了（伸了个懒腰）');
  const good = stripParenActions('困了(≧▽≦)');
  assert.ok(bad.changed);
  assert.equal(good.changed, false);
});

console.log(`[paren-action] ${pass} 项通过`);
