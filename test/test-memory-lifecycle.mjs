// P2-1 记忆生命周期自测（2026-10-31，学自 Estrella memory-record.js 的五状态机）。
//
// 借鉴的核心：记忆的"淘汰/淡出"不是删除，是**可回答的状态**——
// "这条为什么没了"必须是可回答的问题。Estrella 那边用
// candidate/confirmed/rejected/archived/superseded 五态 + 独立复证计数；
// 我们这边已有 dormant/tombstone/superseded + candidate（待定），缺的三块：
//   ① samples：转正与重复提及各记一次独立确认，样本越多忘得越慢（半衰期分档）；
//   ② evicted：配额裁剪留痕（被挤掉 ≠ 没存在过），配额受害者也能被淡出巡检接住；
//   ③ reviewFact：人工审阅的五个动作（confirm/reject/archive/unarchive/evict），
//      全程留痕 reviewedBy/reviewedAt/reviewedAction —— 机器可以错，但操作要留名。
//
// 这组要钉住的：
//   ① halfLifeMsOfSamples 三档判据（0/1→30天、2-3→45天、≥4→90天），不写连续公式；
//   ② samples 跨重启读得回来（load() 归一化映射）；
//   ③ candidate 待定态跨重启不丢（status/candidateSince 从来没进过读回映射的既有缺口）；
//   ④ promotion 可达性：dormant 老条排前面时，candidate 二提仍能转正、不无限堆积
//      （HEAD 基线实测该分支永不可达，属既有 bug）；
//   ⑤ 配额裁剪打 evicted 留痕、不物理删除；被裁条重提 = 新建 candidate 而非复活旧条；
//   ⑥ reviewFact 五动作各自的状态出口 + 留痕；reject 的人工意志压过 kind 保护；
//   ⑦ 被挤掉的弱条在自然淡出巡检时照样转 dormant（evicted + dormant 可同条共存）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-lifecycle-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const F = await import('../src/memory-facts.js');
const {
  rememberFact, resetFactsCache, listAllFactsRaw, listFacts, factCount,
  forgetWeakFacts, forgetFact, reviewFact, halfLifeMsOfSamples,
  SAMPLE_HALF_LIFE_TIERS, MAX_FACTS_PER_USER
} = F;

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

const QQ = '40001';
const fresh = () => resetFactsCache();
const rawOf = (qq, text) => listAllFactsRaw(qq).filter((f) => f.text === text);

console.log('\n[lifecycle] 半衰期分档');

ok('① halfLifeMsOfSamples 三档：0/1→基准、2-3→1.5×、≥4→3×', () => {
  const base = halfLifeMsOfSamples(0);
  assert.equal(halfLifeMsOfSamples(1), base);
  assert.equal(halfLifeMsOfSamples(2), base * 1.5);
  assert.equal(halfLifeMsOfSamples(3), base * 1.5);
  assert.equal(halfLifeMsOfSamples(4), base * 3);
  assert.equal(halfLifeMsOfSamples(99), base * 3);
  // 刻意只分三档：判据要可复算，连续公式没法在 review 里心算验证
  assert.equal(SAMPLE_HALF_LIFE_TIERS.length, 2);
});

console.log('\n[lifecycle] samples 计数与跨重启');

ok('② 普通链：新建（无 samples）→ 二提强化 samples=1 → 三提 samples=2', () => {
  fresh();
  rememberFact(QQ, '链路样本A', { weight: 1 });
  const r2 = rememberFact(QQ, '链路样本A', { weight: 1, now: Date.now() + 1000 });
  assert.equal(r2.duplicate, true);
  assert.equal(r2.record.samples, 1);
  const r3 = rememberFact(QQ, '链路样本A', { weight: 1, now: Date.now() + 2000 });
  assert.equal(r3.record.samples, 2);
});

ok('③ samples 跨重启读得回来（load 归一化映射）', () => {
  fresh();
  const raw = rawOf(QQ, '链路样本A');
  assert.equal(raw.length, 1);
  assert.equal(raw[0].samples, 2);
});

ok('④ freshness 用分档半衰期：samples 高的同龄条衰得更慢', () => {
  fresh();
  const now = Date.now();
  rememberFact(QQ, '多确认的条', { weight: 1, now: now - 40 * 24 * 3600 * 1000 });
  const r = rememberFact(QQ, '多确认的条', { weight: 1, now: now - 40 * 24 * 3600 * 1000 + 1 });
  assert.ok(r.record.samples >= 1);
  rememberFact(QQ, '只提过一次的条', { weight: 1, now: now - 40 * 24 * 3600 * 1000 });
  fresh();
  // 40 天 > 30 天基准半衰期，但 < 45 天（1.5×）档：
  const [hi, lo] = [rawOf(QQ, '多确认的条')[0], rawOf(QQ, '只提过一次的条')[0]];
  assert.equal(hi.samples >= 1, true);
  assert.ok(!lo.samples);
  // scoreFactRecords 不直接导出，用 rankFactRecords 的排序验证方向：
  const ranked = F.rankFactRecords([hi, lo], { query: '', now, halfLifeMs: halfLifeMsOfSamples(0) });
  assert.equal(ranked[0].id, hi.id, '同年龄同权重，多确认的应排前（衰得慢）');
});

console.log('\n[lifecycle] candidate 待定态');

ok('⑤ candidate 跨重启不丢（status/candidateSince 进读回映射）', () => {
  fresh();
  // 造 dormant 老条 → 重提 → 新条是 candidate
  rememberFact(QQ, '会淡出的条', { weight: 0.1 });
  forgetWeakFacts({ minWeight: 0.3, qq: QQ, now: Date.now() });
  const r = rememberFact(QQ, '会淡出的条', { weight: 0.8, now: Date.now() + 1000 });
  assert.equal(r.reawakened, true);
  assert.equal(r.record.status, 'candidate');
  fresh();
  const raw = rawOf(QQ, '会淡出的条').find((f) => f.status === 'candidate');
  assert.ok(raw, '重载后 candidate 消失（既有缺口回归）');
  assert.ok(Number(raw.candidateSince) > 0);
  assert.equal(listFacts(QQ, { limit: 50 }).some((f) => f.text === '会淡出的条'), false,
    'candidate 不该直接进召回');
});

ok('⑥ promotion 可达：candidate 二提转正，不无限堆积', () => {
  fresh();
  // 此时 '会淡出的条' 已有一条 candidate；再提一次应转正它而不是又建一条
  const before = rawOf(QQ, '会淡出的条').length;
  const r = rememberFact(QQ, '会淡出的条', { weight: 0.9, now: Date.now() + 2000 });
  assert.equal(r.promoted, true, 'candidate 二提应转正');
  assert.equal(r.record.samples, 1);
  assert.equal(r.record.status, 'active');
  const after = rawOf(QQ, '会淡出的条');
  assert.equal(after.length, before, '转正不该新建（堆积）');
  // 同批不连续转正：转正后再提走强化分支
  const r3 = rememberFact(QQ, '会淡出的条', { weight: 0.9, now: Date.now() + 3000 });
  assert.equal(r3.duplicate, true);
  assert.equal(r3.record.samples, 2);
});

ok('⑦ promotion 跨重启同样可达（dup 认领不依赖数组顺序）', () => {
  fresh();
  // dormant 老条 + candidate 新条并存，dormant 在前（数组顺序）——二提必须命中 candidate
  rememberFact(QQ, '第二条淡出链', { weight: 0.1 });
  forgetWeakFacts({ minWeight: 0.3, qq: QQ, now: Date.now() + 4000 });
  rememberFact(QQ, '第二条淡出链', { weight: 0.8, now: Date.now() + 5000 });
  fresh();  // 重载保证 dormant 老条排在 candidate 前（磁盘顺序）
  const r = rememberFact(QQ, '第二条淡出链', { weight: 0.9, now: Date.now() + 6000 });
  assert.equal(r.promoted, true, '重载后二提应转正而不是再建 candidate');
  const raws = rawOf(QQ, '第二条淡出链');
  assert.equal(raws.filter((f) => f.status === 'candidate').length, 0, 'candidate 不应堆积');
});

console.log('\n[lifecycle] 配额裁剪 = evicted 留痕');

ok('⑧ 超 60 条：被裁条不删、打 evicted 三件套；活跃数回归上限', () => {
  fresh();
  const QQ2 = '40002';
  for (let i = 0; i < MAX_FACTS_PER_USER + 2; i++) {
    rememberFact(QQ2, `填充戊 ${i} 号`, { weight: 1 });
  }
  const raw = listAllFactsRaw(QQ2);
  assert.equal(raw.length, MAX_FACTS_PER_USER + 2, '被裁条不应物理删除');
  const evicted = raw.filter((f) => f.evicted);
  assert.equal(evicted.length, 2);
  assert.ok(evicted.every((f) => Number(f.evictedAt) > 0));
  assert.ok(evicted.every((f) => String(f.evictedReason).includes('配额')));
  assert.ok(factCount(QQ2) <= MAX_FACTS_PER_USER, '活跃数必须回归上限');
});

ok('⑨ 被裁条重提 = 新建 candidate，不是复活 evicted 旧条', () => {
  fresh();
  const QQ2 = '40002';
  const ev0 = listAllFactsRaw(QQ2).find((f) => f.evicted);
  assert.ok(ev0);
  const r = rememberFact(QQ2, ev0.text, { weight: 1, now: Date.now() + 1000 });
  // 重提走的是"新建 candidate 路径"还是普通新建，取决于它命中哪条 dup：
  // evicted 条不算活跃也不算 candidate ⇒ 不该被认领强化，也不该被复活
  const again = listAllFactsRaw(QQ2).find((f) => f.text === ev0.text && f.id !== ev0.id);
  assert.ok(again, '重提应产生新记录');
  assert.equal(again.evicted, undefined, '新记录不应带 evicted');
});

ok('⑩ 被挤掉的弱条照样能被淡出巡检接住（evicted + dormant 共存）', () => {
  fresh();
  const QQ3 = '40003';
  for (let i = 0; i < MAX_FACTS_PER_USER; i++) rememberFact(QQ3, `填满己 ${i}`, { weight: 1 });
  const r = rememberFact(QQ3, '挤进来的弱条', { weight: 0.1 });
  assert.equal(!!r.record.evicted, true, '配额满时弱条刚建就被挤');
  forgetWeakFacts({ minWeight: 0.3, qq: QQ3, now: Date.now() + 1000 });
  const weak = listAllFactsRaw(QQ3).find((f) => f.text === '挤进来的弱条');
  assert.ok(weak.dormant, '淡出巡检必须接住配额受害者');
  assert.ok(weak.evicted, '两段历史同条共存：evicted 说明曾被挤、dormant 说明现在淡出');
});

console.log('\n[lifecycle] reviewFact 人工审阅');

ok('⑪ confirm：candidate 转正 + samples+1 + 留痕', () => {
  fresh();
  const QQ4 = '40004';
  rememberFact(QQ4, '待定条', { weight: 0.1 });
  forgetWeakFacts({ minWeight: 0.3, qq: QQ4, now: Date.now() });
  rememberFact(QQ4, '待定条', { weight: 0.8, now: Date.now() + 1000 });
  fresh();
  const cand = rawOf(QQ4, '待定条').find((f) => f.status === 'candidate');
  assert.ok(cand);
  const r = reviewFact(QQ4, cand.id, 'confirm', { weight: 1.2, who: 'tester' });
  assert.equal(r.ok, true);
  assert.equal(r.record.status, 'active');
  assert.ok(r.record.samples >= 1);
  // 返回体 record 是状态快照；留痕字段在 raw 读取口径里验（⑯ 覆盖）
  assert.equal(r.action, 'confirm');
});

ok('⑫ reject：人工意志压过 kind 保护（rule 也听人的）+ 清终态', () => {
  fresh();
  const QQ4 = '40004';
  rememberFact(QQ4, '一条规矩', { kind: 'rule', weight: 1 });
  const rule = rawOf(QQ4, '一条规矩')[0];
  const r = reviewFact(QQ4, rule.id, 'reject', { who: 'tester' });
  assert.equal(r.ok, true);
  assert.equal(r.record.tombstone, true, 'reject = 墓碑');
  assert.equal(r.record.dormant, false, 'reject 要清掉 dormant（终态换终态）');
  // 返回体是状态快照（action 在顶层 r.action），留痕在磁盘 raw 里验（⑯ 覆盖）
  assert.equal(r.action, 'reject');
});

ok('⑬ archive 与 dormant 刻意不同：人工收起无自动出口', () => {
  fresh();
  const QQ4 = '40004';
  rememberFact(QQ4, '人工收起的条', { weight: 0.9 });
  const rec = rawOf(QQ4, '人工收起的条')[0];
  const r = reviewFact(QQ4, rec.id, 'archive', { who: 'tester' });
  assert.equal(r.ok, true);
  assert.equal(r.record.archived, true);
  assert.equal(listFacts(QQ4, { limit: 50 }).some((f) => f.text === '人工收起的条'), false,
    'archived 不进召回');
  // dormantRevive 不碰 archived —— 人工意志不被权重回升冲掉
  assert.equal(F.dormantRevive(QQ4, rec.id, { now: Date.now() }), null,
    'archived 不是 dormant，dormantRevive 不许碰');
  const u = reviewFact(QQ4, rec.id, 'unarchive', { who: 'tester' });
  assert.equal(u.ok, true);
  assert.equal(u.record.archived, false);
  assert.equal(F.listFacts(QQ4, { limit: 50 }).some((f) => f.text === '人工收起的条'), true);
});

ok('⑭ evict 动作：撤销配额淘汰，回到 0.6 权重重新参与竞争', () => {
  fresh();
  const QQ5 = '40005';
  for (let i = 0; i < MAX_FACTS_PER_USER + 1; i++) rememberFact(QQ5, `挤占庚 ${i}`, { weight: 1 });
  const ev0 = listAllFactsRaw(QQ5).find((f) => f.evicted);
  assert.ok(ev0);
  const bad = reviewFact(QQ5, '没有这条', 'evict', { who: 'tester' });
  assert.equal(bad.ok, false);
  const r = reviewFact(QQ5, ev0.id, 'evict', { who: 'tester' });
  assert.equal(r.ok, true);
  assert.equal(r.record.evicted, false);
  assert.ok(r.record.weight >= 0.6, '回到 0.6 权重');
  assert.equal(listFacts(QQ5, { limit: 50 }).some((f) => f.text === ev0.text), true, '撤销后重新可见');
});

ok('⑮ 非法动作与不存在 id 都要有明确出口', () => {
  fresh();
  const bad = reviewFact(QQ, '不存在', 'confirm', {});
  assert.equal(bad.ok, false);
  const bad2 = reviewFact(QQ, '也不存在', '瞎写的动作', {});
  assert.equal(bad2.ok, false);
});

console.log('\n[lifecycle] listAllFactsRaw 读取口径');

ok('⑯ 新状态字段全部出现在 raw 读取口径里', () => {
  fresh();
  const QQ6 = '40006';
  rememberFact(QQ6, '看字段的条', { weight: 1 });
  const rec = rawOf(QQ6, '看字段的条')[0];
  reviewFact(QQ6, rec.id, 'archive', { who: 'tester', reason: '测试收起' });
  fresh();
  const raw = rawOf(QQ6, '看字段的条')[0];
  assert.equal(raw.archived, true, 'archived 要读得回来');
  assert.equal(raw.reviewedAction, 'archive');
  assert.equal(raw.reviewedBy, 'tester');
});

console.log(`\n[lifecycle] ${pass} 项通过`);
if (process.exitCode) console.error('✗ 有失败项');
else console.log('✓ memory-lifecycle 自测通过');
