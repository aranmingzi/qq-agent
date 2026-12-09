// 回复率闭环（src/reply-budget.js）自检 —— 全离线，rng/now 全注入。
//
// 断言锁的是「控制行为」，不是实现细节：
// 每条都对应一个用户能直接感知的后果（这个群话太多 / 那个群永远不回 / 重启后突然变哑）。
import assert from 'node:assert';

import {
  FORCED_EXPECTED_REPLIES, MIN_WINDOW_SAMPLES, ReplyBudget, STATIC_KEEP_RATIO_THRESHOLDS,
  estimateReplies, keepRatioOf, quantile, staticThreshold
} from '../src/reply-budget.js';

const NOW = 1792500000000;
let n = 0;
const ok = (msg) => { n += 1; console.log(`  ok ${msg}`); };

/** 造一个时钟可控的实例（state 走入参，不碰磁盘）。 */
function mk(opts = {}) {
  let t = NOW;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const b = new ReplyBudget({ now: clock.now, ...opts });
  return { b, clock };
}

const seqRng = (...vals) => { let i = 0; return () => (i < vals.length ? vals[i++] : 0); };

// 1. 静态表：形状与两端
assert.strictEqual(STATIC_KEEP_RATIO_THRESHOLDS.length, 11, '表必须是 11 档');
for (let i = 1; i < STATIC_KEEP_RATIO_THRESHOLDS.length; i += 1) {
  const [x0, y0] = STATIC_KEEP_RATIO_THRESHOLDS[i - 1];
  const [x1, y1] = STATIC_KEEP_RATIO_THRESHOLDS[i];
  assert.ok(x1 > x0, 'x 必须递增');
  assert.ok(y1 <= y0, `y 必须单调不增（${x0} 到 ${x1}）`);
}
assert.strictEqual(staticThreshold(0), 1, '保留 0% 时阈值顶格（一个都不放）');
assert.strictEqual(staticThreshold(1), 0, '保留 100% 时阈值 0（一个都不挡）');
assert.strictEqual(staticThreshold(-5), 1, '越界按 0 处理');
assert.strictEqual(staticThreshold(9), 0, '越界按 1 处理');
ok('静态表 11 档、x 递增 y 单调不增、两端语义正确');

// 插值：0.15 落在 0.1(0.605) 与 0.2(0.482) 正中 → 0.5435
assert.ok(Math.abs(staticThreshold(0.15) - 0.5435) < 1e-6, `插值应为 0.5435，实际 ${staticThreshold(0.15)}`);
assert.strictEqual(staticThreshold(0.3), 0.430, '表上的点必须原样返回，不许被插值改掉');
for (let r = 0; r <= 1.0001; r += 0.02) {
  const a = staticThreshold(r);
  const b2 = staticThreshold(Math.min(1, r + 0.02));
  assert.ok(b2 <= a + 1e-9, `保留比例升高时阈值必须不升（${r.toFixed(2)}: ${a.toFixed(3)} 到 ${b2.toFixed(3)}）`);
}
ok('插值正确、表上的点原样返回、整体单调');

// 2. 分位数
assert.strictEqual(quantile([], 0.5), null, '空数组返回 null（样本不够的信号）');
assert.strictEqual(quantile([0.4], 0.9), 0.4, '单点返回它自己');
assert.strictEqual(quantile([0.1, 0.2, 0.3], 0), 0.1);
assert.strictEqual(quantile([0.1, 0.2, 0.3], 1), 0.3);
assert.ok(Math.abs(quantile([0.1, 0.2, 0.3], 0.5) - 0.2) < 1e-9, '中位数');
assert.ok(Math.abs(quantile([0, 1, 2, 3, 4], 0.25) - 1) < 1e-9, '四分位线性插值');
assert.strictEqual(quantile([0.5, 'x', NaN, null], 0.5), 0.5, '脏值被过滤，不返回 NaN');
ok('分位数：空/单点/端点/中位/线性插值/脏值过滤');

// 3. 预计回复数与保留比例
assert.strictEqual(estimateReplies({ demand: 0, forced: 0, used: 0 }), 0);
assert.ok(Math.abs(estimateReplies({ demand: 0, forced: 1, used: 0 }) - FORCED_EXPECTED_REPLIES) < 1e-9, '一次强制轮折算 0.91');
assert.strictEqual(estimateReplies({ demand: 2, used: 5 }), 5, '预计数不得小于已发生事实');
assert.strictEqual(estimateReplies({ demand: -3, forced: -1 }), 0, '负数收成 0');
ok('预计数：强制轮折算、不小于已回、负数收敛');

assert.strictEqual(keepRatioOf({ target: 6, forced: 0, expected: 0 }), 1, '没人在说话时不收紧');
assert.ok(Math.abs(keepRatioOf({ target: 6, forced: 0, expected: 12 }) - 0.5) < 1e-9, '目标 6 预计 12 时保留一半');
assert.strictEqual(keepRatioOf({ target: 1, forced: 5, expected: 10 }), 0, '强制轮已经吃光额度时保留 0');
assert.strictEqual(keepRatioOf({ target: 99, forced: 0, expected: 10 }), 1, '目标超出预计时夹到 1');
ok('保留比例：无需求不收紧、超额夹到 0/1、强制轮先预扣');

// 4. 虚拟轮去重：一次刷屏只记一次需求
{
  const { b, clock } = mk();
  assert.strictEqual(b.recordDemand('g1', { messageIds: ['a1'] }), true, '第一条要计');
  assert.strictEqual(b.recordDemand('g1', { messageIds: ['a2'] }), false, '同一虚拟轮里的第二条不再计');
  clock.advance(41000);
  assert.strictEqual(b.recordDemand('g1', { messageIds: ['a3'] }), true, '过了 40 秒就是新的一轮');
  const d = b.describe('g1');
  assert.strictEqual(d.demand, 2, `需求数应为 2，实际 ${d.demand}`);
  ok('虚拟轮 40 秒：刷屏只计一次，过了窗口重新计');
}

{
  const { b } = mk();
  b.recordDemand('g2', { messageIds: ['x1', 'x2'] });
  assert.strictEqual(b.describe('g2').demand, 1, '同一批多个 id 只算一个虚拟轮');
  assert.strictEqual(b.recordDemand('g2', { messageIds: ['x1', 'x2'] }), false, '同批重复投递不再计');
  ok('同批多 id 只计一次；重复投递被 id 去重挡下');
}

// 5. 纪律①：只收紧不放宽（本模块最容易被改坏的一条）
{
  const { b, clock } = mk({ perHourTarget: 2 });
  for (let i = 0; i < 20; i += 1) {
    b.recordDemand('hot', { messageIds: [`h${i}`] });
    clock.advance(41000);
  }
  const first = b.describe('hot');
  assert.ok(first.keepRatio <= 0.2, `预计 20 条目标 2 条，保留比例应不超过 0.2，实际 ${first.keepRatio}`);
  const t1 = first.threshold;
  const st = b.chats.get('hot');
  st.demand = 1;
  const second = b.describe('hot');
  assert.ok(second.keepRatio > first.keepRatio, '前提：保留比例确实回升了（否则这条断言没意义）');
  assert.ok(second.threshold >= t1 - 1e-9, `阈值松了：${t1.toFixed(3)} 到 ${second.threshold.toFixed(3)}`);
  assert.strictEqual(second.threshold, t1, '阈值必须原地不动（只收紧）');
  ok('只收紧不放宽：需求回落时阈值不跟着松');
}

// 6. 窗口滚动之后额度恢复
{
  const { b, clock } = mk({ perHourTarget: 1, windowSec: 3600 });
  for (let i = 0; i < 10; i += 1) {
    b.recordDemand('c1', { messageIds: [`c${i}`] });
    clock.advance(41000);
  }
  const tight = b.describe('c1');
  assert.ok(tight.threshold > 0.5, `撑满时阈值应该很高，实际 ${tight.threshold}`);
  clock.advance(3600 * 1000 + 1000);
  const fresh = b.describe('c1');
  assert.strictEqual(fresh.used, 0, '新窗口已回数归零');
  assert.strictEqual(fresh.demand, 0, '新窗口需求归零');
  assert.strictEqual(fresh.threshold, 0, '新窗口阈值归零（不然它永远哑着）');
  ok('滑窗滚动后额度与阈值一起恢复');
}

// 7. 样本不足回落静态表，样本够了走分位数
{
  const { b, clock } = mk({ perHourTarget: 3 });
  for (let i = 0; i < 6; i += 1) {
    b.recordDemand('s1', { messageIds: [`s${i}`] });
    clock.advance(41000);
  }
  for (let i = 0; i < MIN_WINDOW_SAMPLES - 1; i += 1) b.recordScore('s1', 0.05 + i * 0.001);
  const few = b.describe('s1');
  assert.strictEqual(few.source, 'static', `样本不足应回落静态表，实际 ${few.source}`);
  b.recordScore('s1', 0.10);
  const enough = b.describe('s1');
  assert.strictEqual(enough.source, 'quantile', `样本够了应走分位数，实际 ${enough.source}`);
  assert.ok(enough.threshold <= few.threshold + 1e-9, '这批样本偏低，分位数阈值不该比静态表更高');
  ok(`样本少于 ${MIN_WINDOW_SAMPLES} 回落静态表，够了改走分位数`);
}

// 8. allow()：概率、阈值、掷骰三者对齐
{
  const { b } = mk({ perHourTarget: 100 });
  const r1 = b.allow('a', { p: 0.5, rng: seqRng(0.1) });
  assert.strictEqual(r1.allow, true, 'p=0.5 掷到 0.1 应放行');
  const r2 = b.allow('a', { p: 0.5, rng: seqRng(0.9) });
  assert.strictEqual(r2.allow, false, 'p=0.5 掷到 0.9 应挡下');
  assert.ok(/概率=0\.50/.test(r2.detail), `detail 要能直接读：${r2.detail}`);
  const r3 = b.allow('a', { p: 0, rng: seqRng(0) });
  assert.strictEqual(r3.allow, false, 'p=0 即使掷到 0 也不放行');
  ok('allow()：概率与掷骰都满足才放行；detail 可读');
}

{
  const { b, clock } = mk({ perHourTarget: 1 });
  for (let i = 0; i < 30; i += 1) {
    b.recordDemand('z', { messageIds: [`z${i}`] });
    clock.advance(41000);
  }
  // 紧预算把门槛抬到阈值 0.87：中等概率的批次被挡，真正强的信号仍然过得去。
  // 这不是漏洞 —— p 接近 1 的批次本来就该说，预算不该把它也一起闷掉。
  assert.strictEqual(b.allow('z', { p: 0.5, rng: seqRng(0.001) }).allow, false, '中等概率在紧预算下要被挡');
  assert.strictEqual(b.allow('z', { p: 0.99, rng: seqRng(0.001) }).allow, true, '极强信号在紧预算下仍放行');
  ok('紧预算抬高门槛：中等概率被挡，极强信号保留');
}

{
  // 额度**彻底**耗尽（强制轮吃光）→ 阈值顶到 1.0 → 连 p=1 都不放。
  const { b } = mk({ perHourTarget: 1 });
  for (let i = 0; i < 3; i += 1) b.recordForced('hard');
  assert.strictEqual(b.describe('hard').threshold, 1, '前提：阈值已顶格');
  assert.strictEqual(b.allow('hard', { p: 1, rng: seqRng(0) }).allow, false, '阈值 1.0 是硬闸，prob=1 也不许过');
  ok('额度彻底耗尽时是硬闸，prob=1 也挡');
}

// 9. recordReply 兑现需求
{
  const { b } = mk();
  b.recordDemand('r', { messageIds: ['m1'] });
  b.recordDemand('r', { messageIds: ['m2'] });
  assert.strictEqual(b.describe('r').demand, 1, '同虚拟轮只一个需求');
  b.recordReply('r');
  const d = b.describe('r');
  assert.strictEqual(d.used, 1, '已回数 +1');
  assert.strictEqual(d.demand, 0, '兑现后需求不能还挂着');
  b.recordReply('r');
  assert.strictEqual(b.describe('r').used, 2, '强制轮也消耗额度');
  ok('recordReply 消耗额度并兑现需求，需求不转负');
}

// 10. 强制轮预扣：必回说得多时主动额度自动让位
{
  const { b } = mk({ perHourTarget: 3 });
  for (let i = 0; i < 4; i += 1) b.recordForced('f');
  const d = b.describe('f');
  assert.strictEqual(d.forced, 4);
  assert.strictEqual(d.keepRatio, 0, `强制轮吃光额度时保留比例应为 0，实际 ${d.keepRatio}`);
  assert.strictEqual(d.threshold, 1, '阈值顶格');
  ok('强制轮先占额度：@ 多的时候主动插话自动让位');
}

// 11. 空会话键与脏输入不炸
{
  const { b } = mk();
  assert.strictEqual(b.recordDemand('', { messageIds: ['a'] }), false, '空会话键不收');
  assert.strictEqual(b.recordDemand('   ', { messageIds: ['a'] }), false, '空白会话键不收');
  assert.strictEqual(b.recordDemand('q', { messageIds: [] }), true, '没有 id 也算一次需求（真实调用可能拿不到 id）');
  assert.strictEqual(b.recordScore('q', 'abc'), false, '脏概率不收');
  const r = b.allow('q', { p: 'x', rng: () => 'bad' });
  assert.strictEqual(typeof r.allow, 'boolean', '脏输入也得给出布尔结论，不能抛');
  ok('空键、脏概率、脏 rng 都不炸');
}

// 12. 落盘往返 + 过期窗口不复活
{
  const { b, clock } = mk({ perHourTarget: 4 });
  b.recordDemand('d1', { messageIds: ['p1'] });
  b.recordForced('d1');
  b.recordScore('d1', 0.3);
  const snap = JSON.parse(JSON.stringify(b.toJSON()));
  assert.ok(snap.chats.d1, '活窗口要写盘');
  const b2 = new ReplyBudget({ now: clock.now, state: snap, perHourTarget: 4 });
  const d = b2.describe('d1');
  assert.strictEqual(d.forced, 1, '强制轮数要能读回来');
  assert.strictEqual(d.samples, 1, '概率样本要能读回来');
  ok('toJSON / hydrate 往返不丢字段');

  clock.advance(3700 * 1000);
  const stale = JSON.parse(JSON.stringify(b.toJSON()));
  assert.ok(!stale.chats.d1, '过期窗口不该被写盘');
  const b3 = new ReplyBudget({ now: () => NOW + 3700 * 1000, state: snap, perHourTarget: 4 });
  assert.strictEqual(b3.describe('d1').threshold, 0, '过期窗口在 hydrate 时就被重置');
  ok('过期窗口不写盘、不在重启后复活');
}

// 13. 会话之间互不影响
{
  const { b, clock } = mk({ perHourTarget: 2 });
  for (let i = 0; i < 20; i += 1) {
    b.recordDemand('busy', { messageIds: [`b${i}`] });
    clock.advance(41000);
  }
  assert.ok(b.describe('busy').threshold > 0.5, '热群被收紧');
  assert.strictEqual(b.describe('quiet').threshold, 0, '冷群不能被热群带着一起哑');
  assert.strictEqual(b.allow('quiet', { p: 0.9, rng: seqRng(0.1) }).allow, true, '冷群照常放行');
  ok('预算按会话隔离：热群收紧不影响冷群');
}

// 14. 配置夹紧
{
  const b = new ReplyBudget({ perHourTarget: -5, windowSec: 1, minWindowSamples: 0, virtualRoundSec: 0, maxCountedIds: 1 });
  assert.strictEqual(b.perHourTarget, 0);
  assert.ok(b.windowMs >= 60000, '窗口下限 1 分钟');
  assert.ok(b.minWindowSamples >= 1);
  assert.ok(b.virtualRoundMs >= 1000, '虚拟轮下限 1 秒');
  assert.ok(b.maxCountedIds >= 10, '去重上限下限 10');
  const c = new ReplyBudget({ perHourTarget: 'abc' });
  assert.strictEqual(c.perHourTarget, 6, '脏值回落默认 6');
  ok('配置夹紧：负数、脏值、过小都被收进安全区间');
}

// 15. 去重表不会无界增长
{
  const { b, clock } = mk({ maxCountedIds: 10 });
  for (let i = 0; i < 40; i += 1) {
    b.recordDemand('big', { messageIds: [`i${i}`] });
    clock.advance(41000);
  }
  const st = b.chats.get('big');
  assert.ok(st.seenIds.length <= 10, `去重表不得超过上限，实际 ${st.seenIds.length}`);
  assert.strictEqual(st.seenIds[st.seenIds.length - 1], 'i39', '必须留下最新的（老的丢掉）');
  ok('去重表按上限滚动，留下最新的 id');
}

console.log(`\n回复率闭环自检通过：${n} 组断言`);
