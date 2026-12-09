// 等待与合并自测（P1-6）。
//
// 这一层的判据全是"要等多久"，最容易被写成魔法数字散在调用点。
// 断言的重点不是"等得准不准"，而是**边界**：0、空、已超时、有上限。
import assert from 'node:assert';
import { mergeWindowMs, typingExtraMs, shouldHold, describeWait, retriggerWindowMs, MERGE_DEFAULTS } from '../src/waiting.js';
import { firstSendDelayMs, readingDelayMs, isNightHour, READING_DEFAULTS } from '../src/rhythm.js';

let pass = 0;
function ok(name, fn) { fn(); pass += 1; console.log('  ✓', name); }

console.log('[waiting]');

ok('合并窗口：被叫到走直通，否则等一个句子说完', () => {
  assert.strictEqual(mergeWindowMs({ urgent: true, normalMs: 1800, directMs: 500 }), 500);
  assert.strictEqual(mergeWindowMs({ urgent: false, normalMs: 1800, directMs: 500 }), 1800);
});

ok('合并窗口：directMs 比 normalMs 还大时取小（urgent 永远不该更慢）', () => {
  assert.strictEqual(mergeWindowMs({ urgent: true, normalMs: 500, directMs: 1800 }), 500);
});

ok('合并窗口：0 合法（用户就是想立刻唤醒，不能被 || 兜回默认值）', () => {
  assert.strictEqual(mergeWindowMs({ urgent: false, normalMs: 0, directMs: 500 }), 0);
  assert.strictEqual(mergeWindowMs({ urgent: true, normalMs: 1800, directMs: 0 }), 0);
});

ok('按字数附加：空文本不附加', () => {
  assert.strictEqual(typingExtraMs(''), 0);
  assert.strictEqual(typingExtraMs(null), 0);
});

ok('按字数附加：短文本线性，长文本撞上限', () => {
  assert.strictEqual(typingExtraMs('在吗', { perCharMs: 15, maxExtraMs: 1200 }), 30);
  const long = 'x'.repeat(500);
  assert.strictEqual(typingExtraMs(long, { perCharMs: 15, maxExtraMs: 1200 }), 1200, '长消息不该让人等更久');
});

ok('首条延迟 = 目标总延迟 + 按字数附加 − 已耗时，且不为负', () => {
  const rng = () => 0;                       // 取区间下界
  const noText = firstSendDelayMs('direct', 0, rng);
  const withText = firstSendDelayMs('direct', 0, rng, { text: '这是一句比较长的话' });
  assert.ok(withText > noText, '有正文时应该多等一点');
  assert.strictEqual(firstSendDelayMs('direct', 999999, rng), 0, '模型已经花掉的时间要扣掉，不能倒扣成负数');
});

ok('首条延迟：按字数附加也有上限（不会因为长消息等到十几秒）', () => {
  const a = firstSendDelayMs('direct', 0, () => 0, { text: 'x'.repeat(200) });
  const b = firstSendDelayMs('direct', 0, () => 0, { text: 'x'.repeat(4000) });
  assert.strictEqual(a, b, '超过上限后不再增加');
  assert.ok(a < 1200 + 2000 + 10);
});

ok('阅读基量：空触发文本=0 字但仍有固定基量；字数越多读得越久', () => {
  const empty = readingDelayMs('');
  const short = readingDelayMs('在吗');
  const long = readingDelayMs('x'.repeat(60));
  assert.ok(empty > 0, '再短的也要先看一眼（基量>0）');
  assert.ok(short > empty && long > short);
  assert.strictEqual(empty, READING_DEFAULTS.baseMs + 0 * READING_DEFAULTS.perCharMs);
});

ok('阅读基量：撞上限后不再增长（长文不该让人干等）', () => {
  const a = readingDelayMs('x'.repeat(400));
  const b = readingDelayMs('x'.repeat(4000));
  assert.strictEqual(a, READING_DEFAULTS.maxMs);
  assert.strictEqual(b, READING_DEFAULTS.maxMs);
});

ok('首条延迟：对方写了三行就比我方单句时更慢（以前两种完全一样）', () => {
  const rng = () => 0;
  const oneLine = firstSendDelayMs('direct', 0, rng, { trigger: '嗯' });
  const threeLines = firstSendDelayMs('direct', 0, rng, { trigger: 'x'.repeat(80) });
  assert.ok(threeLines > oneLine, `实际 ${threeLines} vs ${oneLine}`);
});

ok('首条延迟：不传 trigger（主动发言/错误回执）时不加阅读基量', () => {
  const rng = () => 0;
  assert.strictEqual(
    firstSendDelayMs('direct', 0, rng, { trigger: undefined }),
    firstSendDelayMs('direct', 0, rng)
  );
});

ok('夜里区间跨零点：23 点到次日 7 点', () => {
  assert.strictEqual(isNightHour(23), true);
  assert.strictEqual(isNightHour(0), true);
  assert.strictEqual(isNightHour(6), true);
  assert.strictEqual(isNightHour(7), false);
  assert.strictEqual(isNightHour(15), false);
  assert.strictEqual(isNightHour(22), false);
});

ok('夜里只放大"读+打"，不放大目标区间本身', () => {
  const rng = () => 0;                     // 目标区间取下界 1200
  const day = firstSendDelayMs('direct', 0, rng, { trigger: 'x'.repeat(40), hour: 15 });
  const night = firstSendDelayMs('direct', 0, rng, { trigger: 'x'.repeat(40), hour: 2 });
  const bonus = readingDelayMs('x'.repeat(40));
  assert.strictEqual(day, 1200 + bonus, `白天应为 目标 + 阅读（${day}）`);
  assert.strictEqual(night, 1200 + Math.round(bonus * READING_DEFAULTS.nightFactor));
  // 差值只来自"读 + 打"被放大：目标那 1200 一分没动。
  assert.strictEqual(night - day, Math.round(bonus * (READING_DEFAULTS.nightFactor - 1)));
});

ok('夜里可以关掉（night.enabled=false）', () => {
  const rng = () => 0;
  const on = firstSendDelayMs('direct', 0, rng, { trigger: '嗯', hour: 2 });
  const off = firstSendDelayMs('direct', 0, rng, { trigger: '嗯', hour: 2, pace: { night: { enabled: false } } });
  assert.ok(off < on);
  assert.strictEqual(off, firstSendDelayMs('direct', 0, rng, { trigger: '嗯', hour: 15 }));
});

ok('垫话：文案为空 = 关闭（默认关，属于风格决定）', () => {
  assert.strictEqual(shouldHold({ startedAt: 0, now: 999999, text: '' }), false);
  assert.strictEqual(shouldHold({ startedAt: 0, now: 999999, text: '   ' }), false);
});

ok('垫话：没到时间不垫', () => {
  assert.strictEqual(shouldHold({ startedAt: 1000, now: 1000 + 3000, holdMs: 6000, text: '我想想' }), false);
});

ok('垫话：到时间且一句没发 → 垫', () => {
  assert.strictEqual(shouldHold({ startedAt: 1000, now: 1000 + 6000, holdMs: 6000, text: '我想想' }), true);
});

ok('垫话：已经发过就不再垫（否则变刷屏）', () => {
  assert.strictEqual(shouldHold({ startedAt: 1000, now: 1000 + 9000, holdMs: 6000, sentCount: 1, text: '我想想' }), false);
});

ok('垫话：没有开始时间不垫（拿不到时间就不要猜）', () => {
  assert.strictEqual(shouldHold({ startedAt: 0, now: 999999, holdMs: 6000, text: '我想想' }), false);
});

ok('describeWait 只在有附加时多说一句（不刷日志）', () => {
  assert.ok(describeWait({ windowMs: 1800 }).includes('1800ms'));
  assert.ok(describeWait({ windowMs: 500, urgent: true }).includes('直通'));
  assert.ok(describeWait({ windowMs: 1800, charExtraMs: 60 }).includes('60ms'));
  assert.ok(!describeWait({ windowMs: 1800 }).includes('按字数'));
});

// ── 锚点式重触发（改 #4，2026-11-20）───────────────────────────────────
// 这几条断言的是"谁在说"决定窗口要不要重算 —— 也就是 p90 9.62s 里那部分被顺延掉的时间。

ok('锚点式：同一个人续发 → null（按完整窗口重算，等他说完）', () => {
  assert.strictEqual(retriggerWindowMs({ pending: true, sameSpeaker: true }), null);
});

ok('锚点式：换了个人说话 → 短窗（默认 500ms，让这句落进这一批就进场）', () => {
  assert.strictEqual(retriggerWindowMs({ pending: true, sameSpeaker: false }), 500);
  assert.strictEqual(retriggerWindowMs({ pending: true, sameSpeaker: false, otherSpeakerMs: 300 }), 300);
});

ok('锚点式：短窗可以配 0，但关掉锚点 / 没在等 → null（退回旧行为）', () => {
  assert.strictEqual(retriggerWindowMs({ pending: true, sameSpeaker: false, otherSpeakerMs: 0 }), 0);
  assert.strictEqual(retriggerWindowMs({ pending: true, sameSpeaker: false, anchoring: false }), null);
  assert.strictEqual(retriggerWindowMs({ pending: false, sameSpeaker: false }), null);
});

ok('锚点式：坏参数不产生负数窗口（宁可按 0 立刻跑，也不要 setTimeout 负值）', () => {
  assert.strictEqual(retriggerWindowMs({ pending: true, sameSpeaker: false, otherSpeakerMs: -100 }), 0);
  assert.strictEqual(retriggerWindowMs({ pending: true, sameSpeaker: false, otherSpeakerMs: 'x' }), 0);
});

ok('默认值与 config 同源（不另立一套数字）', () => {
  assert.strictEqual(MERGE_DEFAULTS.normalMs, 1800);
  assert.strictEqual(MERGE_DEFAULTS.directMs, 500);
  assert.strictEqual(MERGE_DEFAULTS.holdMs, 6000);
  // 多人并发的两个数字：config.crowd.wakeDelayMs / maxWaitMs 必须与这里一致，
  // 否则"面板上调了 2600，代码里还是 1800"这种事没人发现。
  assert.strictEqual(MERGE_DEFAULTS.crowdMs, 2600);
  assert.strictEqual(MERGE_DEFAULTS.crowdMaxWaitMs, 6000);
});

console.log(`✓ waiting 自测通过（${pass} 项）`);
