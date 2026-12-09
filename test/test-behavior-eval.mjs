// 行为评测集自检（2026-10-31）。
//
// 这套测试守的不是"函数返回了什么"，而是**评测集本身可不可信**：
//   1. 金标自洽（每个桶都有样本，每条断言都对得上）
//   2. 坏样本必须红（把额度痕迹抹掉，归因必须翻转 —— 否则 detector 恒真）
//   3. 有判别力（把 trigger 换成闲聊，桶必须变）
//   4. 口径不混（配额挡的不算判断错、私聊不进群聊分母、分母 0 返回 null 不是 0）
//
// 唯一碰真实数据的是第 16 条，且只做"非空"软断言，不锁具体数字 ——
// 她聊天习惯一变就红，等于把测试变成易碎品。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUCKET, SILENCE, HUMAN_BASELINE, MIN_SAMPLE,
  bucketOf, attributeSilence, labelSession, isCallingSession, isTalkingToOther,
  summarize, evaluate, goldenCases, selfTest, renderReport
} from '../src/behavior-eval.js';

let pass = 0;
function ok(name, fn) {
  fn();
  pass += 1;
  console.log('  ✓', name);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OPTS = { aliases: ['小鲸鱼'], selfIds: ['88880001'], selfNickname: '小鲸鱼' };

function mk(over = {}) {
  return {
    id: 'x', chatKey: 'group_1001', status: 'done', startedAt: 1,
    trigger: [], sent: [], messages: [], finishReason: '', ...over
  };
}
const callSelf = { senderId: '2001', senderName: '甲', text: '@我 在吗', atSelf: true, atOthers: [] };
const otherTalk = { senderId: '2002', senderName: '乙', text: '@丙 这个多少', atSelf: false, atOthers: ['丙'] };
const plain = { senderId: '2003', senderName: '丁', text: '今天好热', atSelf: false, atOthers: [] };

console.log('[behavior-eval]');

// ── 1~2 金标 ────────────────────────────────────────────────────
ok('金标至少 12 条，且七个桶一个不落', () => {
  const cases = goldenCases();
  assert.ok(cases.length >= 12, `只有 ${cases.length} 条`);
  const buckets = new Set(cases.map((c) => labelSession(c.session, OPTS).bucket));
  for (const b of Object.values(BUCKET)) assert.ok(buckets.has(b), `缺桶 ${b}`);
});

ok('金标自检全绿（无 no-sample / mismatch / no-discrimination）', () => {
  const r = selfTest();
  assert.deepEqual(r.failures, [], JSON.stringify(r.failures, null, 1));
  assert.equal(r.ok, true);
});

// ── 3 坏样本必须红 ──────────────────────────────────────────────
ok('★ 抹掉"配额已满"的工具痕迹，归因必须从 quota 翻成 choice（detector 不是恒真）', () => {
  const good = mk({
    trigger: [callSelf],
    status: 'noreply',
    messages: [{ toolCall: { name: 'send_message', isError: true, result: '错误：这一分钟发言配额已满' } }]
  });
  assert.equal(attributeSilence(good), SILENCE.QUOTA);

  const bad = mk({
    trigger: [callSelf],
    status: 'noreply',
    messages: [{ toolCall: { name: 'send_message', isError: true, result: '错误：这一分钟发言配额已满' } }]
  });
  bad.messages[0].toolCall.result = '错误：内容被出口闸门拦下';
  assert.equal(attributeSilence(bad), SILENCE.CHOICE);
  assert.notEqual(attributeSilence(bad), attributeSilence(good));
});

ok('★ 非发送类工具失败（如 web_search）不会被误判成 quota', () => {
  const s = mk({
    trigger: [callSelf],
    status: 'noreply',
    messages: [{ toolCall: { name: 'web_search', isError: true, result: '错误：额度不足' } }]
  });
  assert.notEqual(attributeSilence(s), SILENCE.QUOTA);
});

// ── 4 判别力 ────────────────────────────────────────────────────
ok('★ 第三方提到名字（无呼格）不算被叫 —— 与旧判据的判别力', () => {
  const s = mk({ trigger: [{ senderId: '2004', senderName: '戊', text: '我觉得小鲸鱼挺吵的', atSelf: false, atOthers: [] }] });
  assert.equal(isCallingSession(s, OPTS), false);
  assert.equal(bucketOf(mk({ ...s, sent: [{ type: 'text', text: '嗯' }] }), OPTS), BUCKET.NONE_SPOKE);
});

ok('被 @ 才算被叫；@别人 不算', () => {
  assert.equal(isCallingSession(mk({ trigger: [callSelf] }), OPTS), true);
  assert.equal(isCallingSession(mk({ trigger: [otherTalk] }), OPTS), false);
  assert.equal(isTalkingToOther(mk({ trigger: [otherTalk] }), OPTS), true);
  assert.equal(isTalkingToOther(mk({ trigger: [plain] }), OPTS), false);
  // 同一批里既有 @别人 又有 @我 → 两边都算 false/true，不能同时成立
  assert.equal(isTalkingToOther(mk({ trigger: [otherTalk, callSelf] }), OPTS), false);
});

// ── 5~6 漏回口径 ────────────────────────────────────────────────
ok('★ quota / unknown / error / aborted 都不进"该说没说"', () => {
  for (const [status, msg, want] of [
    ['noreply', [{ toolCall: { name: 'send_message', isError: true, result: '配额已满' } }], SILENCE.QUOTA],
    ['noreply', [{ toolCall: { name: 'send_message', isError: true, result: '错误：发送结果不确定（The operation was aborted due to timeout）：这条可能已经发出去了' } }], SILENCE.UNKNOWN],
    ['error', [], SILENCE.ERROR],
    ['aborted', [], SILENCE.ABORTED]
  ]) {
    const l = labelSession(mk({ trigger: [callSelf], status, messages: msg }), OPTS);
    assert.equal(l.silenceKind, want);
    assert.equal(l.countAsMiss, false, `${want} 不该算漏回`);
  }
});

ok('★ 真实样本：超时那条不能算"她自己不说"（sent.length===0 但确实说了）', () => {
  // 对应 data/sessions/mvthn1ii-370eaa6f 的真实形状
  const s = mk({
    trigger: [callSelf],
    status: 'noreply',
    sent: [],
    messages: [
      { toolCall: { name: 'send_message', isError: true, result: '错误：发送结果不确定（The operation was aborted due to timeout）：这条**可能已经发出去了**，不要原样重发。已经记进待确认列表。' } },
      { toolCall: { name: 'finish', isError: false, result: '{\n "finished": true\n}' } }
    ]
  });
  const l = labelSession(s, OPTS);
  assert.equal(l.silenceKind, SILENCE.UNKNOWN);
  assert.equal(l.countAsMiss, false);
  // 且它要从 speakRate 分母里被扣掉，不能稀释应答率
  const sum = summarize([l, { bucket: BUCKET.CALLED_SPOKE, spoke: true, silenceKind: null, countAsMiss: false }]);
  assert.equal(sum.metrics.speakRate.total, 1);
  assert.equal(sum.metrics.speakRate.value, 100);
});

ok('★ choice / model-silent 算"该说没说"', () => {
  const choice = labelSession(mk({
    trigger: [callSelf], status: 'noreply',
    messages: [{ toolCall: { name: 'finish', isError: false, result: '{}' } }]
  }), OPTS);
  assert.equal(choice.silenceKind, SILENCE.CHOICE);
  assert.equal(choice.countAsMiss, true);

  const silent = labelSession(mk({ trigger: [callSelf], status: 'noreply', messages: [] }), OPTS);
  assert.equal(silent.silenceKind, SILENCE.MODEL_SILENT);
  assert.equal(silent.countAsMiss, true);
});

// ── 7 私聊 ──────────────────────────────────────────────────────
ok('★ 私聊整条进 PRIVATE，不进任何群聊指标分母', () => {
  const priv = mk({ chatKey: 'private_2001', trigger: [callSelf], sent: [{ type: 'text', text: '在' }] });
  const l = labelSession(priv, OPTS);
  assert.equal(l.bucket, BUCKET.PRIVATE);
  assert.equal(l.kind, 'private');
  const sum = summarize([l]);
  assert.equal(sum.buckets[BUCKET.PRIVATE], 1);
  assert.equal(sum.buckets[BUCKET.CALLED_SPOKE], 0);
  assert.equal(sum.metrics.speakRate.total, 0);
});

// ── 8~10 汇总口径 ───────────────────────────────────────────────
ok('speakRate 分母扣掉外部原因（手算 3/4 → 75%）', () => {
  const labels = [
    { bucket: BUCKET.CALLED_SPOKE, spoke: true, silenceKind: null, countAsMiss: false },
    { bucket: BUCKET.CALLED_SPOKE, spoke: true, silenceKind: null, countAsMiss: false },
    { bucket: BUCKET.CALLED_SPOKE, spoke: true, silenceKind: null, countAsMiss: false },
    { bucket: BUCKET.CALLED_SILENT, spoke: false, silenceKind: SILENCE.CHOICE, countAsMiss: true },
    { bucket: BUCKET.CALLED_SILENT, spoke: false, silenceKind: SILENCE.QUOTA, countAsMiss: false }
  ];
  const sum = summarize(labels);
  assert.equal(sum.metrics.speakRate.hit, 3);
  assert.equal(sum.metrics.speakRate.total, 4, '配额那条要被扣掉');
  assert.equal(sum.metrics.speakRate.value, 75);
  assert.equal(sum.missed.total, 1);
});

ok('分母为 0 时返回 null，不是 0 也不是 NaN', () => {
  const sum = summarize([]);
  assert.equal(sum.n, 0);
  for (const m of Object.values(sum.metrics)) {
    assert.equal(m.value, null);
    assert.ok(!Number.isNaN(m.value));
  }
});

ok('★ 非 called 桶的配额不扣 speakRate 分母（曾经扣穿算出 140%）', () => {
  // 1 条被叫且说了话 + 1 条闲聊被配额挡 —— 后者不该影响 speakRate
  const labels = [
    { bucket: BUCKET.CALLED_SPOKE, spoke: true, silenceKind: null, countAsMiss: false },
    { bucket: BUCKET.NONE_SILENT, spoke: false, silenceKind: SILENCE.QUOTA, countAsMiss: false }
  ];
  const sum = summarize(labels);
  assert.equal(sum.metrics.speakRate.total, 1, '闲聊的配额被错误地从 called 分母里减掉了');
  assert.equal(sum.metrics.speakRate.value, 100);
  // 全量归因里仍要看得到那 1 条 quota
  assert.equal(sum.missed.quota, 1);
});

ok(`分母 < ${MIN_SAMPLE} 的指标进 unreliable`, () => {
  const labels = [{ bucket: BUCKET.NONE_SPOKE, spoke: true, silenceKind: null, countAsMiss: false }];
  const sum = summarize(labels);
  assert.ok(sum.unreliable.some((u) => u.metric === 'proactiveRate'));
  assert.equal(sum.unreliable.find((u) => u.metric === 'proactiveRate').total, 1);
});

ok('humanDelta 符号正确：高出基线为正、低于为负', () => {
  // proactiveRate 100% vs 基线 58.9 → 正
  const high = summarize([{ bucket: BUCKET.NONE_SPOKE, spoke: true, silenceKind: null, countAsMiss: false }]);
  assert.ok(high.humanDelta.proactiveRate > 0);
  // overreachRate 0% vs 基线 55.1 → 负
  const low = summarize([{ bucket: BUCKET.OTHER_SILENT, spoke: false, silenceKind: SILENCE.CHOICE, countAsMiss: false }]);
  assert.ok(low.humanDelta.overreachRate < 0);
  // 没有基线的指标给 null
  assert.equal(high.humanDelta.muteRate, null);
});

ok('buckets 计数之和 === 标签数', () => {
  const labels = goldenCases().map((c) => labelSession(c.session, OPTS));
  const sum = summarize(labels);
  const total = Object.values(sum.buckets).reduce((s, n) => s + n, 0);
  assert.equal(total, labels.length);
});

// ── 11~13 基线常量与鲁棒性 ──────────────────────────────────────
ok('HUMAN_BASELINE 冻结且四个百分比都在 (0,100)', () => {
  assert.ok(Object.isFrozen(HUMAN_BASELINE));
  for (const k of ['answeredWithin1', 'answeredWithin3', 'thirdPartyAfterOther', 'thirdPartyAfterNone']) {
    assert.ok(HUMAN_BASELINE[k] > 0 && HUMAN_BASELINE[k] < 100, `${k}=${HUMAN_BASELINE[k]}`);
  }
  assert.ok(HUMAN_BASELINE.sampleOf.afterNone > 0);
});

ok('空数组 / null / 脏 session 都不抛', () => {
  assert.equal(evaluate([]).summary.n, 0);
  assert.equal(evaluate(null).summary.n, 0);
  const dirty = [null, {}, { trigger: null }, { trigger: [null] }, { trigger: [{}], sent: null, messages: null }];
  const r = evaluate(dirty, OPTS);
  assert.equal(r.summary.n, dirty.length);
  assert.ok(r.summary.buckets[BUCKET.NONE_SILENT] >= 1);
});

ok('evaluate 不修改入参数组（深比较前后）', () => {
  const sessions = goldenCases().map((c) => c.session);
  const before = JSON.stringify(sessions);
  evaluate(sessions, OPTS);
  assert.equal(JSON.stringify(sessions), before);
});

ok('同一批输入两次结果逐字节一致（可重放）', () => {
  const sessions = goldenCases().map((c) => c.session);
  assert.equal(JSON.stringify(evaluate(sessions, OPTS)), JSON.stringify(evaluate(sessions, OPTS)));
});

// ── 14 真实数据软断言 ───────────────────────────────────────────
ok('真实 data/sessions 能跑出非空分桶（防脚本静默空转）', () => {
  const dir = path.join(ROOT, 'data', 'sessions');
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  const sessions = [];
  let selfId = '';
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (!Array.isArray(j.trigger) || !j.trigger.length) continue;
    sessions.push(j);
    if (!selfId) {
      for (const m of Array.isArray(j.messages) ? j.messages : []) {
        for (const e of Array.isArray(j.trigger) ? j.trigger : []) {
          if (e?.reply?.self && e.reply.senderId) { selfId = String(e.reply.senderId); break; }
        }
        if (selfId) break;
        void m;
      }
    }
  }
  if (!sessions.length) return;
  const r = evaluate(sessions, { aliases: ['小鲸鱼', '小鲸鱼'], selfIds: selfId ? [selfId] : [], selfNickname: '小鲸鱼' });
  const total = Object.values(r.summary.buckets).reduce((s, n) => s + n, 0);
  assert.ok(total > 0, '真实数据跑出 0 个分桶，说明读取或过滤写错了');
});

// ── 15 报告渲染 ────────────────────────────────────────────────
ok('renderReport 输出含四项指标、单行 ≤ 120 字、结构上不含消息原文', () => {
  const sum = summarize(goldenCases().map((c) => labelSession(c.session, OPTS)));
  const text = renderReport(sum);
  assert.ok(text.includes('分桶'));
  assert.ok(text.includes('沉默归因'));
  assert.ok(text.includes('指标'));
  for (const line of text.split('\n')) assert.ok(line.length <= 120, `过长：${line}`);
  // renderReport 只接 summarize 结果，拿不到正文 —— 这里断言几个典型原文不会出现
  for (const leak of ['@我 在吗', '今天好热', '我觉得小鲸鱼挺吵的']) {
    assert.ok(!text.includes(leak), `报告里出现了原文：${leak}`);
  }
});

ok('样本少时报告打 ⚠ 标记', () => {
  const sum = summarize([{ bucket: BUCKET.NONE_SPOKE, spoke: true, silenceKind: null, countAsMiss: false }]);
  assert.ok(renderReport(sum).includes('⚠'));
});

console.log(`\n[behavior-eval] ${pass} 项通过`);
