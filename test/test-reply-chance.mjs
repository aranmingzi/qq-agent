// 随机回复几率 · 像人（src/reply-chance.js）自检。
// 全离线：rng / 时钟全注入；落盘指到临时目录（QQ_AGENT_DATA_DIR），不碰真实 data/。
//
// 断言锁的是「用户能感知的后果」，不是内部算式：
//   深夜比晚上话少；连着回会越聊越想说；连着跳过会慢慢安静下来；
//   刚说完一句不会马上抢下一句；憋久了会回温；被 @ 到不受兴致影响。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 落盘目录必须在 import 之前定死（reply-chance.js 的 FILE 是模块级常量）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-chance-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const {
  HOUR_CURVE, DEFAULTS, CHANCE_REASONS,
  chanceCfgOf, hourFactor, humanMul, nextDrift, describeHuman,
  chanceOf, recordChance, saveChanceState, resetChanceStateForTest, chanceSnapshot
} = await import('../src/reply-chance.js');
const { decideWake, describeWake } = await import('../src/reply-gate.js');

const NOW = Date.now();   // 用真实时钟：落盘那几条要过 STALE_MS(12h) 的新鲜度检查
const HOUR = 3600 * 1000;
let n = 0;
const ok = (msg) => { n += 1; console.log(`  ok ${msg}`); };
const near = (a, b, eps = 0.002) => Math.abs(a - b) <= eps;

// 1. 作息曲线：均值归一 —— 调曲线只改"什么时候说"，不改"一天说多少"
{
  const mean = Array.from({ length: 24 }, (_, h) => hourFactor(h)).reduce((a, b) => a + b, 0) / 24;
  assert.ok(near(mean, 1), `24 小时平均乘数必须归一（实测 ${mean}）`);
  assert.strictEqual(HOUR_CURVE.length, 24, '默认曲线必须是 24 档');
  ok('作息曲线均值归一（24 小时平均 ×1.00）');
}

// 2. 深夜低、晚上高 —— 这是"像人"最直观的一条
{
  const night = hourFactor(3, HOUR_CURVE);
  const evening = hourFactor(21, HOUR_CURVE);
  const noon = hourFactor(12, HOUR_CURVE);
  assert.ok(night < 0.6, `凌晨 3 点该明显偏低（实测 ${night}）`);
  assert.ok(evening > 1.1, `晚上 21 点该偏高（实测 ${evening}）`);
  assert.ok(noon > night, '午休要比凌晨高');
  ok(`凌晨 ${night} < 午休 ${noon} < 晚上 ${evening}`);
}

// 3. 曲线换一套也照样归一（用户手改绝对值不该改变总量）
{
  const flat = Array(24).fill(3);
  assert.strictEqual(hourFactor(9, flat), 1, '常数曲线归一后处处为 1');
  const noisy = Array.from({ length: 24 }, (_, h) => (h < 12 ? 1 : 3));
  const mean = Array.from({ length: 24 }, (_, h) => hourFactor(h, noisy)).reduce((a, b) => a + b, 0) / 24;
  assert.ok(near(mean, 1, 0.01), `自定义曲线也要归一（实测 ${mean}）`);
  // 写坏的曲线（长度不对 / 非数字）回落默认，不该让概率变 NaN
  assert.ok(Number.isFinite(hourFactor(5, [1, 2, 3])), '长度不对的曲线回落默认值');
  assert.ok(Number.isFinite(hourFactor(5, ['x', null])), '写坏的曲线不产生 NaN');
  ok('曲线可换、可写坏，乘数永远有限且均值归一');
}

// 4. 兴致漂移：连着回 → 越聊越想聊；连着跳过 → 慢慢安静
{
  const rngMid = () => 0.5;   // rng=0.5 → 噪声为 0，只看 up/down
  let up = 1;
  for (let i = 0; i < 4; i += 1) up = nextDrift(up, { hit: true, now: NOW, updatedAt: 0, rng: rngMid });
  assert.ok(up > 1.25, `连续回 4 句该明显上扬（实测 ${up}）`);
  let dn = 1;
  for (let i = 0; i < 4; i += 1) dn = nextDrift(dn, { hit: false, now: NOW, updatedAt: 0, rng: rngMid });
  assert.ok(dn < 0.85, `连续跳过 4 批该回落（实测 ${dn}）`);
  assert.ok(up > 1 && dn < 1 && up > dn, '回应与跳过必须走相反方向');
  ok(`连回 ×${up} / 连跳 ×${dn}（同一份基线，方向相反）`);
}

// 5. 漂移有记忆但不永久：隔久了要衰减回中性
{
  const rngMid = () => 0.5;
  const hot = 1.9;
  const oneHalfLife = nextDrift(hot, { hit: false, now: NOW, updatedAt: NOW - 90 * 60000, rng: rngMid });
  // 半衰期 90 分钟：差距减半后再乘 down(0.945)
  assert.ok(near(oneHalfLife, (1 + (hot - 1) * 0.5) * 0.945, 0.01), `90 分钟后应衰减到一半（实测 ${oneHalfLife}）`);
  const longGap = nextDrift(hot, { hit: true, now: NOW, updatedAt: NOW - 24 * HOUR, rng: rngMid });
  assert.ok(near(longGap, 1.09, 0.02), `隔一天兴致该回到中性（实测 ${longGap}）`);
  ok('漂移会衰减：90 分钟减半，隔一天回到中性');
}

// 6. 漂移有上下界（既不能永久装死，也不能变成刷屏）
{
  const rngMid = () => 0.5;
  let v = 1;
  for (let i = 0; i < 60; i += 1) v = nextDrift(v, { hit: false, now: NOW, updatedAt: 0, rng: rngMid });
  assert.ok(v >= DEFAULTS.drift.min, `连跳 60 次不低于下限（实测 ${v}）`);
  let w = 1;
  for (let i = 0; i < 60; i += 1) w = nextDrift(w, { hit: true, now: NOW, updatedAt: 0, rng: rngMid });
  assert.ok(w <= DEFAULTS.drift.max, `连回 60 次不高于上限（实测 ${w}）`);
  ok(`漂移夹在 [${DEFAULTS.drift.min}, ${DEFAULTS.drift.max}]`);
}

// 7. 刚说完话的短冷却：45 秒内主动抢话的意愿打折
{
  const justNow = humanMul({ hour: 10, now: NOW, lastSelfAt: NOW - 5000, drift: 1, skips: 0 });
  const longAgo = humanMul({ hour: 10, now: NOW, lastSelfAt: NOW - 10 * 60000, drift: 1, skips: 0 });
  assert.strictEqual(justNow.refractoryMul, 0.4, '刚说过 → 冷却乘数 0.4');
  assert.strictEqual(longAgo.refractoryMul, 1, '十分钟前说过 → 不冷却');
  assert.ok(near(justNow.mul / longAgo.mul, 0.4, 0.01), '两个乘数之比应正好是冷却因子');
  const never = humanMul({ hour: 10, now: NOW, lastSelfAt: 0, drift: 1, skips: 0 });
  assert.strictEqual(never.refractoryMul, 1, '从没说过 → 不冷却');
  ok('刚说完 45 秒内 ×0.4，之后恢复');
}

// 8. 憋久了回温：连续跳过会慢慢把意愿抬回来，且有上限
{
  const s0 = humanMul({ hour: 10, now: NOW, lastSelfAt: 0, drift: 1, skips: 0 });
  const s3 = humanMul({ hour: 10, now: NOW, lastSelfAt: 0, drift: 1, skips: 3 });
  const s99 = humanMul({ hour: 10, now: NOW, lastSelfAt: 0, drift: 1, skips: 99 });
  assert.strictEqual(s0.recoverMul, 1, '没连跳 → 不回温');
  assert.ok(s3.recoverMul > 1, '连跳 3 批 → 回温');
  assert.ok(s99.mul <= DEFAULTS.maxMul, `回温封顶（实测 ${s99.mul}）`);
  ok(`连跳回温 ×${s3.recoverMul}，封顶在 ×${DEFAULTS.maxMul}`);
}

// 9. 总乘数夹紧：坏配置也压不死、也放不飞
{
  const dead = humanMul({ hour: 3, now: NOW, lastSelfAt: NOW - 1000, drift: 0.55, skips: 0 }, { minMul: 0.15, maxMul: 2.6 });
  assert.ok(dead.mul >= 0.15 - 1e-9, `最低不低于 minMul（实测 ${dead.mul}）`);
  const flying = humanMul({ hour: 20, now: NOW, lastSelfAt: 0, drift: 1.9, skips: 50 }, { minMul: 0.15, maxMul: 2.6 });
  assert.ok(flying.mul <= 2.6 + 1e-9, `最高不超过 maxMul（实测 ${flying.mul}）`);
  assert.strictEqual(chanceCfgOf({}).enabled, true, '缺省开启');
  assert.strictEqual(chanceCfgOf({ enabled: false }).enabled, false, '能关');
  ok('总乘数夹在 [minMul, maxMul]');
}

// 10. 闸门接线：不传 human 与传 null 必须逐位一致（既有行为不许漂）
{
  const entries = [
    { self: false, text: '刚吃完饭，有人在吗', ts: NOW - 20000, name: 'alice', qq: '2' },
    { self: false, text: '今天好热啊', ts: NOW - 10000, name: 'bob', qq: '3' }
  ];
  const cfg = { gate: { enabled: true, dryRun: false, probability: 0.2 } };
  const base = {
    kind: 'group', entries, cfg, aliases: ['小酱'], lastSelfAt: NOW - 10 * 60000,
    lastOtherAt: NOW - 10000, now: NOW, rng: () => 0.99, talk: null, wait: null,
    selfId: '1', selfNickname: '小酱', recent: entries
  };
  const none = decideWake({ ...base });
  const nullish = decideWake({ ...base, human: null });
  assert.deepStrictEqual(nullish, none, '不传 human 与传 null 必须完全一致');
  ok('不传 human → 与旧行为逐位一致（缺省不参与）');
}

// 11. 兴致真的会改概率：同一条消息，深夜 vs 晚上
{
  const entries = [
    { self: false, text: '有人在吗', ts: NOW - 20000, name: 'alice', qq: '2' },
    { self: false, text: '好无聊', ts: NOW - 10000, name: 'bob', qq: '3' }
  ];
  const cfg = { gate: { enabled: true, dryRun: false, probability: 0.2 } };
  const mk = (human) => decideWake({
    kind: 'group', entries, cfg, aliases: ['小酱'], lastSelfAt: NOW - 10 * 60000,
    lastOtherAt: NOW - 10000, now: NOW, rng: () => 0.99, talk: null, wait: null,
    selfId: '1', selfNickname: '小酱', recent: entries, human
  });
  const base = mk(null);
  const night = mk({ hour: 3, drift: 0.7, skips: 0, updatedAt: NOW });
  const eve = mk({ hour: 21, drift: 1.7, skips: 0, updatedAt: NOW });
  assert.ok(night.probability < base.probability, `深夜概率应更低（${night.probability} < ${base.probability}）`);
  assert.ok(eve.probability > base.probability, `晚上概率应更高（${eve.probability} > ${base.probability}）`);
  assert.ok(eve.humanMul > 1 && night.humanMul < 1, '乘数方向要看得见');
  const line = describeWake('g1', eve);
  assert.ok(line.includes('此刻×'), `日志要能读出此刻的兴致：${line}`);
  ok(`深夜 p=${night.probability} / 基线 p=${base.probability} / 晚上 p=${eve.probability}`);
}

// 12. 明确触发不受兴致影响（被叫到就是被叫到）
{
  const at = decideWake({
    kind: 'group',
    entries: [{ self: false, text: '@我 在吗', atSelf: true, ts: NOW - 5000, name: 'alice', qq: '2' }],
    cfg: { gate: { enabled: true, dryRun: false, probability: 0.05 } },
    aliases: ['小酱'], lastSelfAt: NOW - 1000, lastOtherAt: NOW - 5000, now: NOW,
    rng: () => 0.999, talk: null, wait: null, selfId: '1', selfNickname: '小酱',
    recent: [], human: { hour: 3, drift: 0.55, skips: 9, updatedAt: NOW }
  });
  assert.strictEqual(at.wake, true);
  assert.strictEqual(at.reason, 'at', '@ 必须走明确触发这条路');
  assert.strictEqual(at.humanMul, undefined, '明确触发不参与兴致乘数');
  ok('@ 我：即使兴致最低也照回，且不记乘数');
}

// 13. 演练（dry-run）也带乘数、也写日志 —— 演练期正是攒样本的时候
{
  const entries = [{ self: false, text: '随便说说', ts: NOW - 10000, name: 'alice', qq: '2' }];
  const d = decideWake({
    kind: 'group', entries,
    cfg: { gate: { enabled: true, dryRun: true, probability: 0.2 } },
    aliases: ['小酱'], lastSelfAt: NOW - 10 * 60000, lastOtherAt: NOW - 10000, now: NOW,
    rng: () => 0.99, talk: null, wait: null, selfId: '1', selfNickname: '小酱',
    recent: entries, human: { hour: 21, drift: 1.5, skips: 0, updatedAt: NOW }
  });
  assert.strictEqual(d.reason, 'dry-run');
  assert.strictEqual(d.wake, true, '演练放行，真的说不说看 wouldSkip');
  assert.ok(d.humanMul > 1, '演练里同样算兴致');
  ok('dry-run：wake=true、wouldSkip 记录真结论、乘数照算');
}

// 14. 记账口径：只有概率路该记
{
  assert.ok(CHANCE_REASONS.includes('probability') && CHANCE_REASONS.includes('skipped'), '概率路要记');
  for (const r of ['at', 'private', 'named', 'keyword', 'continuation', 'poke', 'waiting-mention', 'poke-quiet', 'gate-off']) {
    assert.ok(!CHANCE_REASONS.includes(r), `${r} 是被叫到/被拦，不该记进兴致`);
  }
  ok(`记账只认概率路：${CHANCE_REASONS.join(' / ')}`);
}

// 15. 落盘往返：hit / miss 各自方向正确，读回来还在
{
  resetChanceStateForTest();
  const key = 'group:1001';
  const a = recordChance(key, { hit: true, now: NOW, rng: () => 0.5 });
  assert.ok(a.drift > 1 && a.hits === 1 && a.skips === 0, '回了一句 → 兴致上扬、连跳清零');
  const b = recordChance(key, { hit: false, now: NOW + 1000, rng: () => 0.5 });
  assert.ok(b.skips === 1 && b.hits === 1, '跳过一批 → 连跳 +1，总开口数不变');
  assert.strictEqual(saveChanceState(), true, '落盘成功');
  const onDisk = JSON.parse(fs.readFileSync(path.join(TMP, 'reply-chance.json'), 'utf8'));
  assert.ok(onDisk.chats[key], '文件里要有这个会话');
  resetChanceStateForTest();
  const back = chanceOf(key);
  assert.strictEqual(back.skips, 1, '重读后连跳数还在');
  assert.ok(back.drift > 0.5 && back.drift < 2, '重读后兴致还在合理区间');
  ok(`落盘往返：drift=${back.drift} skips=${back.skips} hits=${back.hits}`);
}

// 16. 陈旧状态会被丢掉（翻出昨天的兴致没有意义）
{
  const key = 'group:2002';
  fs.writeFileSync(path.join(TMP, 'reply-chance.json'), JSON.stringify({
    chats: {
      [key]: { drift: 1.9, skips: 7, hits: 30, updatedAt: NOW - 20 * HOUR },
      'group:3003': { drift: 1.2, skips: 0, hits: 2, updatedAt: NOW }
    }
  }), 'utf8');
  resetChanceStateForTest();
  const stale = chanceOf(key);
  assert.strictEqual(stale.drift, 1, '20 小时前的状态该当没有');
  assert.strictEqual(chanceOf('group:3003').drift, 1.2, '新鲜状态要保留');
  ok('超过 12 小时的会话状态被丢弃，新鲜的保留');
}

// 17. 坏文件不炸（和 reply-budget 同一套纪律）
{
  fs.writeFileSync(path.join(TMP, 'reply-chance.json'), '{ 这不是 JSON', 'utf8');
  resetChanceStateForTest();
  const v = chanceOf('group:4004');
  assert.deepStrictEqual({ drift: v.drift, skips: v.skips }, { drift: 1, skips: 0 }, '坏文件按中性处理');
  const after = recordChance('group:4004', { hit: true, now: NOW, rng: () => 0.5 });
  assert.ok(after.drift > 1, '坏文件之后仍能正常记账');
  ok('配置文件坏掉 → 按中性继续，不抛异常');
}

// 18. 文案：日志里要能一眼看出"为什么此刻话少"
{
  const h = humanMul({ hour: 3, now: NOW, lastSelfAt: NOW - 5000, drift: 0.7, skips: 4 });
  const text = describeHuman(h);
  assert.ok(text.startsWith('此刻×'), `文案开头固定：${text}`);
  assert.ok(text.includes('作息×') && text.includes('兴致×'), '要拆开写清是哪几项');
  assert.ok(text.includes('刚说过×') && text.includes('憋了×'), '冷却与回温也要能看见');
  assert.strictEqual(describeHuman(null), '', '没有兴致时一个字都不加');
  ok(`文案：${text}`);
}

// 19. 快照（面板/排查用）按最近更新排序
{
  resetChanceStateForTest();
  recordChance('a', { hit: true, now: NOW, rng: () => 0.5 });
  recordChance('b', { hit: false, now: NOW + 5000, rng: () => 0.5 });
  const snap = chanceSnapshot();
  assert.ok(snap.length >= 2, '快照要列出现有会话');
  assert.strictEqual(snap[0].chat, 'b', '最近更新的排最前');
  ok(`快照 ${snap.length} 条，最近的排最前`);
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n随机回复几率：${n} 组断言通过`);