// 好感度（src/affinity.js）自检 —— 全离线，now 全注入，磁盘走临时目录。
//
// 断言锁的是「这个数字会不会变成一个噪音」，不是实现细节：
// 每一条都对应一个用户能看出来的坏结果（全群顶格 / 记仇记一年 / 好感记到别人头上 /
// 提示词里蹦出个 0.63）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AFFINITY_DELTAS, AffinityStore, DEFAULT_SETTINGS, LEVELS, behaviorOf, blankRecord,
  clampScore, decayField, decayValue, describeAffinity, describeLevel, formatAffinityForPrompt,
  levelOf, localDelta, scoreOf
} from '../src/affinity.js';

const NOW = 1792500000000;
const DAY = 86400000;
let n = 0;
const ok = (msg) => { n += 1; console.log(`  ok ${msg}`); };

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-')), 'affinity.json');
const mkStore = (settings = {}, file = tmp()) => new AffinityStore(file, settings);

// 1. 十档、边界
assert.strictEqual(LEVELS.length, 10, '必须是十档');
assert.strictEqual(levelOf(-1), 0, '-1 是最低档');
assert.strictEqual(levelOf(1), LEVELS.length - 1, '1 是最高档');
assert.strictEqual(levelOf(0), 3, '0 落在「说不上熟」');
for (let i = 1; i < LEVELS.length; i += 1) {
  assert.ok(LEVELS[i].max > LEVELS[i - 1].max, '档次必须单调递增');
}
// 每一档的 max 都必须落在自己这一档里（边界不许互相穿过）
for (let i = 0; i < LEVELS.length - 1; i += 1) {
  assert.strictEqual(levelOf(LEVELS[i].max), i, `${LEVELS[i].max} 应该正好是本档的上界`);
}
ok('十档、边界单调、每档上界落在本档');

// 2. 半衰期：一个半衰期剩一半
assert.ok(Math.abs(decayValue(0.8, DAY * 30, DAY * 30) - 0.4) < 1e-9, '过了一个半衰期必须剩一半');
assert.ok(Math.abs(decayValue(0.8, 0, DAY * 30) - 0.8) < 1e-9, '没过时间不掉');
assert.strictEqual(decayValue(0, DAY * 999, DAY), 0, '0 衰减还是 0');
assert.ok(decayValue(0.8, -5, DAY) > 0.8 - 1e-9, '时间倒流不许放大（按 0 算）');
ok('半衰期语义正确、0 与负时间都稳');

// 3. 衰减朝向 0，不是朝向「普通」
{
  const rec = { qq: '1', explicit: -0.6, local: 0, updatedAt: NOW - DAY * 90, samples: 3, log: [] };
  const s = scoreOf(rec, DEFAULT_SETTINGS, NOW);
  assert.ok(s > -0.2 && s < 0, `记了 90 天的仇应该淡到 -0.2 以内，实际 ${s}`);
  // 反向：好感也会淡
  const rec2 = { qq: '1', explicit: 0.9, local: 0, updatedAt: NOW - DAY * 90, samples: 3, log: [] };
  const s2 = scoreOf(rec2, DEFAULT_SETTINGS, NOW);
  assert.ok(s2 < 0.2, `攒了 90 天的好感也该淡下去，实际 ${s2}`);
}
ok('两个方向都淡（不记仇记一年，也不念旧念一年）');

// 4. 夹取
assert.strictEqual(clampScore(5), 1, '上界 1');
assert.strictEqual(clampScore(-5), -1, '下界 -1');
assert.strictEqual(clampScore('x'), 0, '非数字按 0');
assert.strictEqual(clampScore(0.123456), 0.123, '保留三位');
ok('分数夹取到 [-1,1] 且三位小数');

// 5. 日常信号：被怼优先于「他连着说了好几条」
assert.strictEqual(localDelta({ hostile: 2, towardMe: true, hisCount: 5 }).delta, -0.06, '连着两句冲 → 挨骂优先');
assert.strictEqual(localDelta({ hostile: 1 }).delta, -0.03, '一句冲 → -0.03');
assert.strictEqual(localDelta({ towardMe: true, hisCount: 3 }).delta, 0.02, '连着找我 → +0.02');
assert.strictEqual(localDelta({ towardMe: true }).delta, 0.01, '找我一次 → +0.01');
assert.strictEqual(localDelta({ lowMoodLevel: 2, hisCount: 1 }).delta, 0.01, '状态不好还在这儿说 → +0.01');
assert.strictEqual(localDelta({ lowMoodLevel: 2 }).delta, 0, '只有情绪标记、没有他说话，不算一次相处');
assert.strictEqual(localDelta({}).delta, 0, '什么都没发生 → 0');
// 关键：既被怼又连着找我，必须是负的（别互相抵消成 0）
assert.ok(localDelta({ hostile: 1, towardMe: true, hisCount: 4 }).delta < 0, '被怼不许被「他说得多」抵消');
ok('日常信号优先级正确、负数优先、空信号不产生噪音');

// 6. 单次步长夹取
{
  const st = mkStore();
  const r = st.observe('1001', { delta: 9, cause: '夸张', now: NOW });
  assert.ok(r.ok, '第一次应该记成功');
  assert.ok(Math.abs(r.after - DEFAULT_SETTINGS.maxStep) < 1e-9, `单次必须夹到 ${DEFAULT_SETTINGS.maxStep}，实际 ${r.after}`);
  const r2 = st.observe('1001', { delta: -9, cause: '反向夸张', now: NOW });
  assert.ok(Math.abs(r2.after) < 1e-9, '负向也要夹，且正负抵消回 0');
}
ok('单次显式变化夹到 ±0.15');

// 7. 枚举只给四个档
assert.deepStrictEqual(Object.keys(AFFINITY_DELTAS).sort(), ['negative', 'positive', 'strong_negative', 'strong_positive']);
assert.ok(Object.values(AFFINITY_DELTAS).every((v) => Math.abs(Math.abs(v) - 0.05) < 1e-9 || Math.abs(Math.abs(v) - 0.15) < 1e-9), '只允许 ±0.05 / ±0.15');
ok('枚举只有四档、量级和 MumuBot 对齐');

// 8. 日常那条腿有封顶：能攒到「挺熟」，到不了「自己人」
{
  const st = mkStore();
  for (let i = 0; i < 40; i += 1) st.observe('2002', { delta: 0.06, cause: '聊得来', source: 'local', now: NOW });
  const rec = st.get('2002', NOW);
  assert.ok(Math.abs(rec.local - DEFAULT_SETTINGS.localCap) < 1e-6, `日常封顶应为 ${DEFAULT_SETTINGS.localCap}，实际 ${rec.local}`);
  assert.ok(rec.score <= DEFAULT_SETTINGS.localCap + 1e-9, '日常攒不出「自己人」');
  assert.ok(describeLevel(rec.score).index < LEVELS.length - 1, '日常攒不到最高档');
}
ok('日常信号有封顶，攒不出「自己人」');

// 9. 每日笔数上限（防模型把工具当按钮按）
{
  const st = mkStore();
  let okCount = 0;
  for (let i = 0; i < 20; i += 1) {
    const r = st.observe('3003', { delta: 0.15, cause: `第 ${i} 笔`, now: NOW });
    if (r.ok) okCount += 1;
  }
  assert.strictEqual(okCount, DEFAULT_SETTINGS.dailyCap, `一天最多 ${DEFAULT_SETTINGS.dailyCap} 笔，实际 ${okCount}`);
  const r = st.observe('3003', { delta: 0.15, cause: '超了', now: NOW });
  assert.ok(!r.ok && /够多了/.test(r.reason), '超了要明确说够多了，不许静默');
}
ok('每日笔数有上限，超了有明确理由');

// 10. 变化太小就不记（防止流水被 0.001 刷满）
{
  const st = mkStore();
  st.observe('4004', { delta: 0.15, now: NOW });
  const r = st.observe('4004', { delta: 1e-9, now: NOW });
  assert.ok(!r.ok, '变化小于 0.005 应该拒绝');
  assert.ok(/到这儿/.test(r.reason), '理由要说人话');
}
ok('过小的变化不记账');

// 11. 拿不到 QQ 就不记（宁可不记，不记错人）
{
  const st = mkStore();
  const r = st.observe('', { delta: 0.15, now: NOW });
  assert.ok(!r.ok && /QQ/.test(r.reason), '没 QQ 必须拒绝');
  const r2 = st.observe('   ', { delta: 0.15, now: NOW });
  assert.ok(!r2.ok, '空白也算没有');
}
ok('拿不到 speakerId 就不记账');

// 12. 关掉这一层就彻底不动
{
  const st = mkStore({ enabled: false });
  const r = st.observe('5005', { delta: 0.15, now: NOW });
  assert.ok(!r.ok, '关掉后不许写');
  assert.strictEqual(formatAffinityForPrompt(st.get('5005', NOW), { settings: { enabled: false }, now: NOW }), '', '关掉后提示词段必须为空');
}
ok('enabled:false 时既不写也不注入');

// 13. 人与人互不影响（好感不许串号）
{
  const st = mkStore();
  st.observe('6006', { delta: 0.15, now: NOW });
  st.observe('6006', { delta: 0.15, now: NOW });
  const a = st.get('6006', NOW);
  const b = st.get('7007', NOW);
  assert.ok(a.score > 0.2, 'A 应该攒到了');
  assert.strictEqual(b.score, 0, 'B 必须是 0');
  assert.strictEqual(b.samples, 0, 'B 一次都没被观察过');
}
ok('好感按 QQ 独立记账，不串号');

// 14. 数字绝不进提示词
{
  const st = mkStore();
  for (let i = 0; i < 6; i += 1) st.observe('8008', { delta: 0.15, cause: '一起打游戏', now: NOW });
  const rec = st.get('8008', NOW);
  assert.ok(rec.score > 0.5, '先攒到「挺熟」以上');
  const text = formatAffinityForPrompt(rec, { settings: DEFAULT_SETTINGS, now: NOW });
  assert.ok(text.length > 0, '过了门槛必须有内容');
  assert.ok(!/[\d]/.test(text), `提示词里不许出现数字，实际是「${text}」`);
  assert.ok(!/0\.|好感度|affinity/i.test(text), '不许出现「好感度」这个词或小数');
  ok('提示词只有定性说法，没有数字');
}

// 15. 门槛以下的完全不注入（不占预算）
{
  const st = mkStore();
  st.observe('9009', { delta: 0.05, now: NOW });
  const rec = st.get('9009', NOW);
  assert.ok(rec.score < DEFAULT_SETTINGS.minShow, '这一笔应该在门槛下');
  assert.strictEqual(formatAffinityForPrompt(rec, { settings: DEFAULT_SETTINGS, now: NOW }), '', '门槛下返回空串');
  // 陌生人
  assert.strictEqual(formatAffinityForPrompt(blankRecord('1234'), { settings: DEFAULT_SETTINGS, now: NOW }), '', '没记录也是空串');
  assert.strictEqual(formatAffinityForPrompt(null, { settings: DEFAULT_SETTINGS, now: NOW }), '', 'null 也要安全');
}
ok('门槛以下与陌生人都不注入');

// 16. 负面也进提示词（但不能当众翻旧账）
{
  const st = mkStore();
  for (let i = 0; i < 6; i += 1) st.observe('1111', { delta: -0.15, cause: '一直在阴阳我', now: NOW });
  const rec = st.get('1111', NOW);
  const text = formatAffinityForPrompt(rec, { settings: DEFAULT_SETTINGS, now: NOW });
  assert.ok(text.length > 0 && /过节|芥蒂|别扭|生分/.test(text), `负分要有负面说法，实际「${text}」`);
  assert.ok(!/[\d]/.test(text), '负面段里也不许有数字');
  ok('负分有对应说法、没有数字');
}

// 17. 行为调制单调 + 冷热两端不同
{
  const cold = behaviorOf(-0.5);
  const plain = behaviorOf(0);
  const warm = behaviorOf(0.5);
  const close = behaviorOf(0.9);
  assert.ok(cold.bubbleDelta <= plain.bubbleDelta && plain.bubbleDelta <= close.bubbleDelta, '气泡预算随好感不减');
  assert.ok(cold.delayMul > close.delayMul, '越生分回得越慢');
  assert.strictEqual(cold.teaseOk, false, '生分时不许损人');
  assert.strictEqual(warm.teaseOk, true, '熟了才允许损');
  assert.ok(cold.stickerBias < warm.stickerBias, '生分少发表情');
  assert.strictEqual(close.tag, 'close');
  assert.strictEqual(behaviorOf(-2).tag, 'cold', '越界按最低档');
  ok('behaviorOf 单调、生分不许损人、越界安全');
}

// 18. 落盘 → 读回一致
{
  const file = tmp();
  const st = new AffinityStore(file);
  st.observe('2222', { delta: 0.15, cause: '帮了大忙', now: NOW });
  st.observe('2222', { delta: 0.05, cause: '顺手', now: NOW });
  const before = describeAffinity(st.get('2222', NOW), { now: NOW });
  const back = new AffinityStore(file);
  const after = describeAffinity(back.get('2222', NOW), { now: NOW });
  assert.strictEqual(after.score, before.score, '读回来分数必须一样');
  assert.strictEqual(after.samples, before.samples, '样本数也要一样');
  assert.strictEqual(after.lastCause, '顺手', '最后一条原因要留住');
  assert.ok(fs.existsSync(file), '文件要真的写出来');
}
ok('落盘与读回一致');

// 19. 坏文件隔离（不静默清零、不阻塞）
{
  const file = tmp();
  fs.writeFileSync(file, '{ 这不是 JSON', 'utf8');
  const st = new AffinityStore(file);
  const rec = st.get('3333', NOW);
  assert.strictEqual(rec.score, 0, '坏文件当空状态继续跑');
  const quarantined = fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.corrupt-'));
  assert.ok(quarantined.length >= 1, `坏文件必须留档，实际目录里有 ${fs.readdirSync(path.dirname(file)).join(',')}`);
  // 继续能写
  const r = st.observe('3333', { delta: 0.15, now: NOW });
  assert.ok(r.ok, '坏文件之后仍要能正常工作');
}
ok('坏文件隔离留档后继续工作');

// 20. dryRun 不落盘
{
  const file = tmp();
  const st = new AffinityStore(file);
  const r = st.observe('4444', { delta: 0.15, dryRun: true, now: NOW });
  assert.ok(r.ok, 'dryRun 也要给出算出来的结果');
  assert.ok(!fs.existsSync(file), `dryRun 不许写盘，实际文件存在`);
  assert.strictEqual(st.get('4444', NOW).score, 0, 'dryRun 之后内存里也不许留');
}
ok('dryRun 只算不写');

// 21. toJSON 不写全零记录（省磁盘、也避免重启后读到一堆空壳）
{
  const st = mkStore();
  st.observe('5555', { delta: 0.15, now: NOW });
  const dump = st.toJSON();
  assert.ok(dump.people['5555'], '有记录的要在');
  assert.ok(!Object.keys(dump.people).some((k) => {
    const r = dump.people[k];
    return !r.explicit && !r.local && !r.samples && !r.log.length;
  }), '全零记录不许写进去');
}
ok('toJSON 跳过全零记录');

// 22. set 人工纠正
{
  const st = mkStore();
  st.observe('6666', { delta: 0.15, now: NOW });
  const r = st.set('6666', -0.5, { cause: '人工纠正', now: NOW });
  assert.ok(r.ok, 'set 要成功');
  assert.ok(Math.abs(st.get('6666', NOW).score - (-0.5)) < 1e-9, '设成什么就是什么');
  const bad = st.set('', 0.1, { now: NOW });
  assert.ok(!bad.ok, '没有 QQ 就拒绝');
}
ok('人工纠正可用、无 QQ 拒绝');

// 23. 配置越界不出事
{
  const st = mkStore({ halfLifeDays: -100, localHalfLifeDays: 1e9, maxStep: 99, dailyCap: -3, dropBelow: 99 });
  assert.ok(st.settings.halfLifeDays >= 0.5, '半衰期被夹回合法区间');
  assert.ok(st.settings.maxStep <= 1, '步长被夹回合法区间');
  assert.ok(st.settings.dropBelow <= 0.5, '归零阈值被夹回合法区间');
  // dailyCap 夹到 0 = 一律不许写，这是"合法但极端"的配置：必须给出理由而不是抛异常
  const r = st.observe('7777', { delta: 0.1, now: NOW });
  assert.ok(!r.ok && typeof r.reason === 'string', '极端配置要给出理由');
  // 正常量级的配置仍然工作，且结果必须是有限数
  const st2 = mkStore({ halfLifeDays: 1000, maxStep: 1, dailyCap: 6, dropBelow: 0 });
  const r2 = st2.observe('7778', { delta: 0.4, now: NOW });
  assert.ok(r2.ok && Number.isFinite(r2.after), '合法极端配置要能算');
  assert.ok(Math.abs(r2.after - 0.4) < 1e-9, '半衰期不参与"第一笔"的数值，应该原样落 0.4');
}
ok('非法配置被夹回合法区间，不炸');

// 24. 流水窗口有上限
{
  const st = mkStore();
  for (let i = 0; i < 12; i += 1) st.observe('8888', { delta: 0.02, now: NOW + i * 1000 });
  const rec = st.get('8888', NOW + 12000);
  assert.ok(rec.log.length <= DEFAULT_SETTINGS.logMax, `流水最多 ${DEFAULT_SETTINGS.logMax} 条，实际 ${rec.log.length}`);
  ok('变化流水有上限');
}

console.log(`好感度自检通过：${n} 组断言`);
