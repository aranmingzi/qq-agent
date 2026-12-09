// 拟人对话内核 v2 的自检（秒级、不碰网络、不等真实时间）。
// 跑：node test/test-talk-core.mjs
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DATA_DIR } from '../src/config.js';

const {
  startTalk, extendTalk, endTalk, talkOf, talkWindowOf, noteTalkReply,
  notePartnerText, stickerEndsTalk, renewTalkOnPartnerMessage,
  TALK_MAX_TURNS, DEFAULT_WINDOW_MS, DEFAULT_SUSTAIN_MS, resetTalkState, flushTalkState
} = await import('../src/talk-session.js');
const { TIER_OF_KIND, contextLimitsOf, tierOfKind } = await import('../src/tier.js');
const { firstSendDelayMs, sendGapMs, REPLY_TARGET_MS } = await import('../src/rhythm.js');
const facts = await import('../src/memory-facts.js');
const { auditPersona, formatAuditReport, BUILTIN_DIMENSIONS } = await import('../src/persona-audit.js');
const { PERSONAS } = await import('../src/personas.js');
const { decideWake } = await import('../src/reply-gate.js');

let pass = 0;
function ok(name, fn) {
  try { fn(); pass += 1; console.log('  ✓', name); }
  catch (e) { console.error('  ✗', name, '\n    ', e?.message || e); process.exitCode = 1; }
}

// 闸门用例共用的配置与随机源。必须在 [1c] 之前声明：那一节先用上了，
// 声明留在 [6] 会踩 TDZ（Cannot access 'G' before initialization）。
const G = { gate: { enabled: true, probability: 0, keywords: [], activeWindowMs: 0, coldGapMs: 0 } };
const never = () => 0.99;

console.log('\n[1] 连续对话状态机');
resetTalkState();
const K = 'group:10001';
ok('没有对话时返回 null', () => assert.equal(talkOf(K), null));
ok('开始新对话 turns=1', () => {
  const t = startTalk(K, { userId: '20001', name: '小明', now: 1000 });
  assert.equal(t.turns, 1);
  assert.equal(t.partnerId, '20001');
});
ok('续聊 +1 轮', () => {
  const t = extendTalk(K, { now: 2000 });
  assert.equal(t.turns, 2);
});
ok('窗口内 active、刚过期就不 active', () => {
  assert.equal(talkWindowOf(K, { now: 3000, windowMs: DEFAULT_WINDOW_MS }).active, true);
  assert.equal(talkWindowOf(K, { now: 2000 + DEFAULT_WINDOW_MS + 1, windowMs: DEFAULT_WINDOW_MS }).active, false);
});
ok('第 12 轮前一轮提示软收尾', () => {
  for (let i = 0; i < TALK_MAX_TURNS - 3; i += 1) extendTalk(K, { now: 3000 + i });
  const w = talkWindowOf(K, { now: 4000, windowMs: DEFAULT_WINDOW_MS });
  assert.equal(w.turns, TALK_MAX_TURNS - 1);
  assert.equal(w.closing, true);
});
ok('closing 传 true → 结束', () => {
  noteTalkReply(K, { kind: 'continuation', sent: true, closing: true });
  assert.equal(talkOf(K), null);
});
ok('第三人插话只刷新窗口、不换锚点', () => {
  resetTalkState();
  startTalk(K, { userId: 'B', name: 'B', now: 1000 });
  noteTalkReply(K, { kind: 'named', userId: 'C', name: 'C', sent: true, fromPartner: false, hadTalk: true, now: 2000 });
  const t = talkOf(K);
  assert.equal(t.partnerId, 'B');
  assert.equal(t.turns, 1);
  assert.equal(t.lastBotAt, 2000);
});
ok('对新的人说话且没锚点 → 换锚点', () => {
  resetTalkState();
  noteTalkReply(K, { kind: 'named', userId: 'D', name: 'D', sent: true, fromPartner: false, hadTalk: false });
  assert.equal(talkOf(K).partnerId, 'D');
});
ok('一个字都没发出去 → 结束', () => {
  noteTalkReply(K, { kind: 'continuation', sent: false, fromPartner: true, hadTalk: true });
  assert.equal(talkOf(K), null);
});
ok('表情宽限：文字后 2.5 秒内不算收尾', () => {
  resetTalkState();
  startTalk(K, { userId: 'E', now: 1000 });
  notePartnerText(K, 5000);
  const t = talkOf(K);
  assert.equal(stickerEndsTalk(t, { now: 6000 }), false);
  assert.equal(stickerEndsTalk(t, { now: 5000 + 2600 }), true);
  assert.equal(stickerEndsTalk(t, { now: 5000, tolerant: false }), true);
});
ok('状态落盘后能读回', () => {
  flushTalkState();
  const file = path.join(DATA_DIR, 'talk-state.json');
  assert.ok(fs.existsSync(file), 'state 文件应存在');
  resetTalkState();
});
endTalk(K);

console.log('\n[1b] ★ m00001：不 @ 她也能接上（锚点消息续窗口）');
// 复现原 bug：她回完 → 锚点打字 30 秒（> windowMs 20s）才发 → 窗口死 → 不接。
resetTalkState();
ok('锚点 30 秒后才回话（超 20s 窗口）→ 续命后窗口复活', () => {
  startTalk(K, { userId: '20001', name: '小明', now: 1000 });
  // 她在 t=1000 回的；锚点 t=31000 才发出下一句（打字 30 秒，人肉正常速度）
  const renewed = renewTalkOnPartnerMessage(K, { userId: '20001', now: 31000 });
  assert.equal(renewed, true, '锚点自己的话应该续窗口');
  const w = talkWindowOf(K, { now: 31000, windowMs: DEFAULT_WINDOW_MS });
  assert.equal(w.active, true, '续命后窗口应该活着');
  assert.equal(w.partnerId, '20001');
  assert.equal(w.partnerName, '小明', 'talkWindowOf 要带 partnerName（提示词要用）');
  assert.equal(w.turns, 1, '续窗口不加轮数（轮数只数她回的）');
});
ok('不是锚点的人说话 → 不续命', () => {
  resetTalkState();
  startTalk(K, { userId: '20001', name: '小明', now: 1000 });
  assert.equal(renewTalkOnPartnerMessage(K, { userId: 'C', now: 2000 }), false);
  assert.equal(talkWindowOf(K, { now: 2000, windowMs: DEFAULT_WINDOW_MS }).active, true); // 原窗口还在
  assert.equal(talkWindowOf(K, { now: 1000 + DEFAULT_WINDOW_MS + 1, windowMs: DEFAULT_WINDOW_MS }).active, false);
});
ok('超过 sustainMs（默认 5 分钟）的迟到消息不复活窗口', () => {
  resetTalkState();
  startTalk(K, { userId: '20001', now: 1000 });
  assert.equal(renewTalkOnPartnerMessage(K, { userId: '20001', now: 1000 + DEFAULT_SUSTAIN_MS + 1 }), false);
  assert.equal(talkWindowOf(K, { now: 1000 + DEFAULT_SUSTAIN_MS + 1, windowMs: DEFAULT_WINDOW_MS }).active, false);
});
ok('比她上次回复还早的消息不能倒拨窗口', () => {
  resetTalkState();
  startTalk(K, { userId: '20001', now: 5000 });
  assert.equal(renewTalkOnPartnerMessage(K, { userId: '20001', now: 3000 }), false);
  const t = talkOf(K);
  assert.equal(t.lastBotAt, 5000, 'lastBotAt 不能被旧消息倒拨');
});
ok('软收尾那一轮（closing）不再续命', () => {
  resetTalkState();
  startTalk(K, { userId: '20001', now: 1000 });
  for (let i = 0; i < TALK_MAX_TURNS - 2; i += 1) extendTalk(K, { now: 1000 + i });
  const w = talkWindowOf(K, { now: 2000, windowMs: DEFAULT_WINDOW_MS });
  assert.equal(w.closing, true);
  assert.equal(renewTalkOnPartnerMessage(K, { userId: '20001', now: 3000 }), false);
});
ok('sustainMs=0 → 退回旧行为（锚点 30 秒后回来照样断）', () => {
  resetTalkState();
  startTalk(K, { userId: '20001', now: 1000 });
  assert.equal(renewTalkOnPartnerMessage(K, { userId: '20001', now: 31000, sustainMs: 0 }), false);
  assert.equal(talkWindowOf(K, { now: 31000, windowMs: DEFAULT_WINDOW_MS }).active, false);
});
ok('续命不持久化轮数幻觉：extendTalk 仍照常计数', () => {
  resetTalkState();
  startTalk(K, { userId: '20001', now: 1000 });
  renewTalkOnPartnerMessage(K, { userId: '20001', now: 31000 });
  noteTalkReply(K, { kind: 'continuation', sent: true, now: 32000 });
  assert.equal(talkOf(K).turns, 2);
});

console.log('\n[1c] ★ m00001：闸门放宽"只认最后一条"（锚点夹在中间也算接话）');
ok('锚点的话夹在中间、陌生人接了最后一条 → 仍算 continuation', () => {
  const d = decideWake({
    kind: 'group',
    entries: [
      { text: '那你觉得呢', senderId: 'B' },
      { text: '哈哈哈', senderId: 'C' }      // 陌生人插嘴在最后
    ],
    cfg: G, rng: never,
    talk: { active: true, partnerId: 'B', turns: 2, closing: false }
  });
  assert.equal(d.wake, true);
  assert.equal(d.reason, 'continuation');
  assert.equal(d.kind, 'continuation');
});
ok('锚点最后一句转头 @ 别人 → 不算接话（换人聊了）', () => {
  const d = decideWake({
    kind: 'group',
    entries: [
      { text: '那你觉得呢', senderId: 'B' },
      { text: '@张三 你怎么看', senderId: 'B' }   // 锚点最后的话对别人说
    ],
    cfg: G, rng: never,
    talk: { active: true, partnerId: 'B', turns: 2, closing: false }
  });
  assert.equal(d.wake, false, '锚点换人聊了，不能算接话');
});
ok('锚点最后一句引用别人的话 → 不算接话', () => {
  const d = decideWake({
    kind: 'group',
    entries: [{ text: '[引用 张三：晚上吃啥] 火锅吧', senderId: 'B' }],
    cfg: G, rng: never,
    talk: { active: true, partnerId: 'B', turns: 2, closing: false }
  });
  assert.equal(d.wake, false);
});
ok('纯陌生人的批次（锚点没说话）→ 仍不接', () => {
  const d = decideWake({
    kind: 'group',
    entries: [
      { text: '今天天气不错', senderId: 'C' },
      { text: '是啊', senderId: 'D' }
    ],
    cfg: G, rng: never,
    talk: { active: true, partnerId: 'B', turns: 2, closing: false }
  });
  assert.equal(d.wake, false, '锚点不在场，陌生人不能替他续命');
});
ok('窗口已死（active:false）→ 放宽后的扫描也不复活', () => {
  const d = decideWake({
    kind: 'group', entries: [{ text: '然后呢', senderId: 'B' }], cfg: G, rng: never,
    talk: { active: false, partnerId: 'B', turns: 2, closing: false }
  });
  assert.equal(d.wake, false);
});

console.log('\n[2] 档位 → 上下文预算');
ok('映射表完整', () => {
  for (const k of ['private', 'named', 'keyword', 'continuation', 'interject']) assert.ok(TIER_OF_KIND[k]);
  assert.equal(tierOfKind('continuation'), 'direct');
  assert.equal(tierOfKind('nope'), undefined);
});
ok('direct 一个字都不改', () => {
  const base = { limit: 24, maxChars: 2400 };
  assert.deepEqual(contextLimitsOf('direct', base), base);
});
ok('插话档只压不放宽（用户调小后不被放大）', () => {
  const base = { limit: 24, maxChars: 2400 };
  const shrunk = contextLimitsOf('interject', base);
  assert.ok(shrunk.limit < base.limit && shrunk.maxChars < base.maxChars);
  const small = contextLimitsOf('interject', { limit: 4, maxChars: 800 });
  assert.ok(small.limit <= 4 && small.maxChars <= 800);
});

console.log('\n[3] 发言节奏');
ok('模型已经超时 → 不再等', () => {
  assert.equal(firstSendDelayMs('direct', 999999, () => 0), 0);
});
ok('首条落在目标区间内（含已耗时）', () => {
  const spent = 600;
  const d = firstSendDelayMs('direct', spent, () => 0);
  assert.equal(d + spent, REPLY_TARGET_MS.direct.min);
});
ok('接话比首次触发更快', () => {
  assert.ok(firstSendDelayMs('continuation', 0, () => 0.5) < firstSendDelayMs('direct', 0, () => 0.5));
});
ok('条间间隔有下限、按字数增加', () => {
  const a = sendGapMs('嗯', { minGapMs: 1000, pace: { minMs: 1000, maxMs: 1000, perCharMs: 20 } }, () => 0);
  const b = sendGapMs('嗯嗯嗯嗯嗯', { minGapMs: 1000, pace: { minMs: 1000, maxMs: 1000, perCharMs: 20 } }, () => 0);
  assert.ok(a >= 1000);
  assert.ok(b > a);
});
ok('pace.enabled=false 回落旧行为', () => {
  const g = sendGapMs('随便', { minGapMs: 500, maxGapMs: 500, pace: { enabled: false } }, () => 0);
  assert.equal(g, 500);
});

console.log('\n[4] 长期事实');
const TEST_QQ = '999999999999';
const factFile = path.join(DATA_DIR, 'memory', 'facts', `${TEST_QQ}.json`);
try { fs.rmSync(factFile, { force: true }); } catch { /* 首次 */ }
facts.resetFactsCache();
ok('记一条 + 读回来', () => {
  const r = facts.rememberFact(TEST_QQ, '小明住在杭州', { now: 1000 });
  assert.equal(r.ok, true);
  assert.equal(facts.listFacts(TEST_QQ).length, 1);
});
ok('重复事实 = 强化而不是再存一条', () => {
  const r = facts.rememberFact(TEST_QQ, '小明住在杭州', { now: 2000 });
  assert.equal(r.duplicate, true);
  assert.equal(facts.listFacts(TEST_QQ).length, 1);
  assert.ok(r.record.weight > 1);
});
ok('凭据拒写', () => {
  const r = facts.rememberFact(TEST_QQ, `apiKey=${'sk-' + 'x'.repeat(24)}`);
  assert.equal(r.ok, false);
});
ok('提示词分段带"不是别人的"', () => {
  const text = facts.formatFactsForPrompt(TEST_QQ);
  assert.ok(text.includes('不是别人的'));
  assert.ok(text.includes('小明住在杭州'));
});
ok('衰减 → 低权重转休眠（2026-10-29 起，不再物理删除）', () => {
  facts.rememberFact(TEST_QQ, '小明最近在玩什么游戏不重要', { kind: 'fact', now: 0, weight: 0.5 });
  facts.decayFacts({ ratePerDay: 1, now: 30 * 86400000 });
  const { dormant } = facts.forgetWeakFacts({ minWeight: 0.3, qq: TEST_QQ });
  assert.ok(dormant >= 1);
});
ok('解析带围栏的 JSON，并自动补主语', () => {
  const out = facts.parseExtraction('```json\n{"facts":["对花生过敏","明天要考试"]}\n```', { name: '小明' });
  assert.deepEqual(out, ['小明对花生过敏', '小明明天要考试']);
});
ok('解析失败 → 空数组（不编造）', () => {
  assert.deepEqual(facts.parseExtraction('我觉得他挺有意思的', { name: '小明' }), []);
});
try { fs.rmSync(factFile, { force: true }); } catch { /* 忽略 */ }

console.log('\n[5] 人设十维体检');
ok('内置十维齐了', () => assert.equal(BUILTIN_DIMENSIONS.length, 10));
ok('默认小鲸鱼能打分且覆盖不低', () => {
  const a = auditPersona({ roleText: PERSONAS.xiaojingyu.text, botName: '小鲸鱼' });
  assert.ok(a.cell > 0.4, `cell=${a.cell}`);
  assert.ok(a.coverage >= 0.6, `coverage=${a.coverage}`);
  assert.ok(a.dims.length === 10);
  assert.ok(a.dims.every((d) => d.score >= 0 && d.score <= 1));
});
ok('空白模板分数低、缺口带问题', () => {
  const a = auditPersona({ roleText: PERSONAS.blank.text, botName: '机器人' });
  assert.ok(a.cell < 0.9);
  assert.ok(a.gaps.length > 0);
  assert.ok(a.gaps.every((g) => typeof g.question === 'string' && g.question.length > 0));
});
ok('报告能渲染', () => {
  const text = formatAuditReport(auditPersona({ roleText: PERSONAS.xiaojingyu.text }), { name: '小鲸鱼' });
  assert.ok(text.includes('十维体检'));
  assert.ok(text.includes('总评'));
});

console.log('\n[6] 闸门：接话窗口 / 档位');
ok('锚点在窗口内继续说 → 必接，kind=continuation', () => {
  const d = decideWake({
    kind: 'group', entries: [{ text: '然后呢', senderId: 'B' }], cfg: G, rng: never,
    talk: { active: true, partnerId: 'B', turns: 2, closing: false }
  });
  assert.equal(d.wake, true);
  assert.equal(d.kind, 'continuation');
  assert.equal(d.tier, 'direct');
});
ok('陌生人说话不能替锚点续命', () => {
  const d = decideWake({
    kind: 'group', entries: [{ text: '哈哈哈', senderId: 'C' }], cfg: G, rng: never,
    talk: { active: true, partnerId: 'B', turns: 2, closing: false }
  });
  assert.equal(d.wake, false);
});
ok('软收尾后不再自动接', () => {
  const d = decideWake({
    kind: 'group', entries: [{ text: '然后呢', senderId: 'B' }], cfg: G, rng: never,
    talk: { active: true, partnerId: 'B', turns: 11, closing: true }
  });
  assert.equal(d.wake, false);
});
ok('关键词给 keyword 档', () => {
  const d = decideWake({ kind: 'group', entries: [{ text: '这里有必回' }], cfg: { gate: { ...G.gate, keywords: ['必回'] } }, rng: never });
  assert.equal(d.kind, 'keyword');
  assert.equal(d.tier, 'keyword');
});

console.log(`\n全部通过：${pass} 项`);
