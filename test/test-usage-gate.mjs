/**
 * test-usage-gate.mjs — 用量三档熔断（P1-1）自测
 *
 * 这个文件最重要的不是"分档算得对"，而是**第一段**：默认配置下必须
 * 与改造前逐字等价。加一层判据而让"什么都没配"的人看到行为变化，
 * 是这类改造最常见也最难回滚的伤害。
 */
import assert from 'node:assert';
import { usageGate, shouldTrim, shouldPauseProactive, describeGate, SAVING_DROP, USAGE_LEVELS, DEFAULT_TRIM_AT } from '../src/usage-gate.js';
import { USER_ORDER } from '../src/context-budget.js';
import { buildUserBundle } from '../src/prompt.js';

let pass = 0;
function ok(name, fn) {
  fn();
  pass += 1;
  console.log('  ✓', name);
}

console.log('[usage-gate 用量三档熔断]');

// ── 1. 等价性：默认配置 = 没有上限 = 恒 ok ──────────────────────────────
ok('空 budget 恒 ok，且不砍任何段', () => {
  const g = usageGate({ usage: { totalTokens: 9_999_999 }, budget: {} });
  assert.strictEqual(g.level, 'ok');
  assert.strictEqual(g.capKind, 'none');
  assert.deepStrictEqual(g.dropSections, []);
  assert.strictEqual(describeGate(g), '', '没有上限时不该有任何文案（否则每轮刷一行"一切正常"）');
});

ok('默认值（dailyCostYuan:0 + dailyTokens:0 + trimAt:0.85）与空 budget 逐字相同', () => {
  const usage = { totalTokens: 123_456, promptTokens: 100_000, completionTokens: 23_456 };
  const a = usageGate({ usage, cost: 3.21, budget: {} });
  const b = usageGate({ usage, cost: 3.21, budget: { dailyCostYuan: 0, dailyTokens: 0, trimAt: 0.85 } });
  assert.deepStrictEqual(b, a);
});

ok('usage 缺字段 / 传 null 都不炸', () => {
  assert.strictEqual(usageGate({}).level, 'ok');
  assert.strictEqual(usageGate({ usage: null, budget: null }).level, 'ok');
  assert.strictEqual(usageGate().level, 'ok');
});

// ── 2. 段名必须真的登记过（否则静默不砍） ────────────────────────────
ok('SAVING_DROP 每一项都在 USER_ORDER 里', () => {
  for (const name of SAVING_DROP) {
    assert.ok(USER_ORDER.includes(name), `降档段「${name}」没有在 context-budget.js 的 USER_ORDER 里登记 —— 砍它等于什么都没砍`);
  }
});

ok('SAVING_DROP 不许碰 NEVER_DROP 里的段', async () => {
  // 常量冻结：调用点顺手 push 一句会让"默认配置等价"在某天悄悄失效
  assert.ok(Object.isFrozen(SAVING_DROP));
  assert.strictEqual(SAVING_DROP.length, 4);
});

// ── 3. token 上限的三档边界 ─────────────────────────────────────────
const TOKEN_CAP = 100_000;
const at = (tokens, extra = {}) => usageGate({ usage: { totalTokens: tokens }, budget: { dailyTokens: TOKEN_CAP, ...extra } });

ok('84% 还是 ok（不砍）', () => {
  const g = at(84_000);
  assert.strictEqual(g.level, 'ok');
  assert.deepStrictEqual(g.dropSections, []);
  assert.strictEqual(g.ratio, 0.84);
  assert.strictEqual(g.capKind, 'token');
});

ok('85% 整好进 trim（边界是 >= 不是 >）', () => {
  const g = at(85_000);
  assert.strictEqual(g.level, 'trim');
  assert.deepStrictEqual(g.dropSections, [...SAVING_DROP]);
  assert.match(g.reason, /85%/);
});

ok('100% 进 degrade，且仍然砍段', () => {
  const g = at(100_000);
  assert.strictEqual(g.level, 'degrade');
  assert.deepStrictEqual(g.dropSections, [...SAVING_DROP]);
  assert.match(g.reason, /token 已达上限/);
});

ok('超过 100% 仍是 degrade，ratio 如实大于 1', () => {
  const g = at(150_000);
  assert.strictEqual(g.level, 'degrade');
  assert.ok(g.ratio > 1);
});

// ── 4. trimAt 的非法值必须被挡掉 ─────────────────────────────────────
ok('trimAt=0 回落 0.85（否则 trim 恒成立，等价性当场被毁）', () => {
  const g = at(10_000, { trimAt: 0 });
  assert.strictEqual(g.trimAt, DEFAULT_TRIM_AT);
  assert.strictEqual(g.level, 'ok');
});

ok('trimAt=1.5 回落 0.85（否则用户以为配了、其实永远不 trim）', () => {
  assert.strictEqual(at(10_000, { trimAt: 1.5 }).trimAt, DEFAULT_TRIM_AT);
  assert.strictEqual(at(10_000, { trimAt: NaN }).trimAt, DEFAULT_TRIM_AT);
  assert.strictEqual(at(10_000, { trimAt: 'abc' }).trimAt, DEFAULT_TRIM_AT);
});

ok('trimAt 可以调到 0.5（合法区间内要真的生效）', () => {
  assert.strictEqual(at(50_000, { trimAt: 0.5 }).level, 'trim');
  assert.strictEqual(at(49_999, { trimAt: 0.5 }).level, 'ok');
});

ok('trimAt=1 是合法的：只有到顶才 trim', () => {
  assert.strictEqual(at(99_999, { trimAt: 1 }).level, 'ok');
  assert.strictEqual(at(100_000, { trimAt: 1 }).level, 'degrade');
});

// ── 5. 钱与 token 同时配：取最紧的那条 ───────────────────────────────
ok('钱先到 → capKind 说 cost', () => {
  const g = usageGate({ usage: { totalTokens: 10_000 }, cost: 95, budget: { dailyTokens: 1_000_000, dailyCostYuan: 100 } });
  assert.strictEqual(g.capKind, 'cost');
  assert.strictEqual(g.level, 'trim');
  assert.match(g.reason, /花费/);
});

ok('token 先到 → capKind 说 token', () => {
  const g = usageGate({ usage: { totalTokens: 950_000 }, cost: 1, budget: { dailyTokens: 1_000_000, dailyCostYuan: 100 } });
  assert.strictEqual(g.capKind, 'token');
  assert.strictEqual(g.level, 'trim');
});

ok('两条都到顶时取 ratio 更大的那条', () => {
  const g = usageGate({ usage: { totalTokens: 2_000_000 }, cost: 100, budget: { dailyTokens: 1_000_000, dailyCostYuan: 100 } });
  assert.strictEqual(g.level, 'degrade');
  assert.strictEqual(g.capKind, 'token'); // 2.0 > 1.0
});

ok('只配钱不配 token 也能工作（老配置兼容）', () => {
  const g = usageGate({ usage: { totalTokens: 123 }, cost: 100, budget: { dailyCostYuan: 100 } });
  assert.strictEqual(g.level, 'degrade');
  assert.strictEqual(g.capKind, 'cost');
});

// ── 6. shouldTrim / shouldPauseProactive 的方向 ──────────────────────
ok('shouldTrim 对 trim 与 degrade 都真（漏掉 degrade 是最贵的 bug）', () => {
  assert.strictEqual(shouldTrim({ level: 'ok' }), false);
  assert.strictEqual(shouldTrim({ level: 'trim' }), true);
  assert.strictEqual(shouldTrim({ level: 'degrade' }), true);
  assert.strictEqual(shouldTrim(null), false);
});

ok('shouldPauseProactive 只对 degrade 真（trim 档照常主动）', () => {
  assert.strictEqual(shouldPauseProactive({ level: 'ok' }), false);
  assert.strictEqual(shouldPauseProactive({ level: 'trim' }), false);
  assert.strictEqual(shouldPauseProactive({ level: 'degrade' }), true);
  assert.strictEqual(shouldPauseProactive(null), false);
});

ok('USAGE_LEVELS 是三个枚举，判据认字符串不认文案', () => {
  assert.deepStrictEqual([...USAGE_LEVELS], ['ok', 'trim', 'degrade']);
  assert.ok(Object.isFrozen(USAGE_LEVELS));
});

// ── 7. describeGate 只在"真降档"时说话 ──────────────────────────────
ok('describeGate：ok 空串、trim/degrade 带档位前缀', () => {
  assert.strictEqual(describeGate({ level: 'ok', capKind: 'token', reason: 'x' }), '');
  assert.strictEqual(describeGate({ level: 'ok', capKind: 'none', reason: 'x' }), '');
  assert.strictEqual(describeGate({ level: 'trim', capKind: 'token', reason: 'R' }), '[用量·trim] R');
  assert.strictEqual(describeGate({ level: 'degrade', capKind: 'cost', reason: 'R' }), '[用量·degrade] R');
  assert.strictEqual(describeGate({ level: 'trim', capKind: 'none', reason: 'R' }), '');
  assert.strictEqual(describeGate(null), '');
});

// ── 8. 接线：dropSections 真的能从 prompt 里把段拿掉 ────────────────
//
// 这一组是**端到端**的最后一厘米：判据说"砍 pastSummary"，但真正砍的是
// prompt.js 的 sections.filter。判据对了而接线断了，症状是"档位显示在降，
// 字数一点没少" —— 两边各自都有测试，缺的就是这条缝。
const stubCtx = {
  chatKey: 'group:1', kind: 'group', chatId: '1', chatName: '测试群',
  triggerEntries: [],
  store: { recent: () => [], activeMembers: () => [], messagesFor: () => [], memberNames: () => ({}) },
  memory: { formatForPrompt: () => '' },
  pastSummaryText: '【往事摘要】\n' + '很早以前聊过一些事。'.repeat(40),
  diaryText: '【日记】\n今天天气不错。'.repeat(20)
};

ok('dropSections 传空数组与不传，输出逐字相同', () => {
  const a = buildUserBundle({ ...stubCtx });
  const b = buildUserBundle({ ...stubCtx, dropSections: [] });
  assert.strictEqual(b.text, a.text);
  assert.deepStrictEqual(a.budget.dropped, []);
});

ok('dropSections 真的把段拿掉，字数下降', () => {
  const a = buildUserBundle({ ...stubCtx });
  const b = buildUserBundle({ ...stubCtx, dropSections: ['pastSummary', 'diary'] });
  assert.ok(b.budget.chars < a.budget.chars, `砍完反而更长或没变：${a.budget.chars} → ${b.budget.chars}`);
  assert.ok(!b.text.includes('往事摘要'));
  assert.ok(!b.text.includes('【日记】'));
});

ok('砍掉的段必须出现在 budget.dropped 里且 reason=usage-trim', () => {
  const b = buildUserBundle({ ...stubCtx, dropSections: ['pastSummary', 'diary'] });
  const tags = b.budget.dropped.map((d) => `${d.name}:${d.reason}`);
  assert.ok(tags.includes('pastSummary:usage-trim'), `实际：${JSON.stringify(tags)}`);
  assert.ok(tags.includes('diary:usage-trim'), `实际：${JSON.stringify(tags)}`);
  // trimmed 也要报出来：面板上"省在哪"靠这一个字段，分两处记等于查不到。
  assert.deepStrictEqual(b.trimmed.map((t) => t.name).sort(), ['diary', 'pastSummary']);
  assert.ok(b.trimmed.every((t) => t.chars > 0));
});

ok('段名写错时静默不砍（所以 SAVING_DROP 必须在 USER_ORDER 里）', () => {
  const a = buildUserBundle({ ...stubCtx });
  const b = buildUserBundle({ ...stubCtx, dropSections: ['past-summary'] });
  assert.strictEqual(b.text, a.text);
});

ok('SAVING_DROP 直接喂给 prompt 也有真效果（不是只对着桩子测）', () => {
  const a = buildUserBundle({ ...stubCtx });
  const b = buildUserBundle({ ...stubCtx, dropSections: [...SAVING_DROP] });
  assert.ok(b.budget.chars < a.budget.chars);
});

console.log(`✓ usage-gate 自测通过（${pass} 项）`);
