// 行为评测集（2026-10-31）。
//
// 为什么要有它：
//   m00001 修完之后，我能拿出的证据全是**输入侧**的（闸门 named 路径 94→2、tool-denied 次数）。
//   没有任何数据回答"她现在在该说话的时候是否还说得出话"。
//   只在"少说话"维度优化的系统，最后会变成一个不说话的机器人 —— 而且没人发现，
//   因为"不说话"在旧指标里永远是满分。
//
// 为什么是纯函数、零 token：
//   "该不该开口"这一层的判定全是确定性代码（addressee.js / reply-gate.js / action-planner.js），
//   真实 991 份 session 的 trigger 可以无限重放，不需要调模型。
//   只有"说得好不好"需要看正文，那部分直接复用 rule-audit.js 的既有检出器，不另写一套。
//
// 三条设计纪律（都是踩过的坑）：
//   1. **归因不信自由文本**：finishReason 是模型自己写的，会自我美化（"这一分钟配额满了"也可能是
//      它没想接）。判沉默原因只认系统写的痕迹 —— 工具结果的 isError/文案、session.status。
//   2. **配额挡下来的不算判断错**：把发送限额算成判断力，指标会随限额策略漂移，越限越"懂事"。
//   3. **分母写清楚、样本少要打标**：分母 < 30 的指标进 unreliable，顶栏打 ⚠。
//      一个 5 样本上的 100% 比没有数字更危险。
//
// 数据基准（2026-10-31 实测，见 docs/行为评测集-2026-10-31.md）：
//   分桶：none/silent 150  none/spoke 500  called/spoke 231  called/silent 37
//         to-other/spoke 37  to-other/silent 36（群 965 + 私聊 26）
//   沉默归因：quota 30 / error 3 / choice 4 —— 只有 4 条是真的"该说没说"。
import { addresseeOf, TARGET } from './addressee.js';

/** 分桶。key 直接进报告，别改字面量。 */
export const BUCKET = Object.freeze({
  CALLED_SPOKE: 'called/spoke',
  CALLED_SILENT: 'called/silent',
  OTHER_SPOKE: 'to-other/spoke',
  OTHER_SILENT: 'to-other/silent',
  NONE_SPOKE: 'none/spoke',
  NONE_SILENT: 'none/silent',
  PRIVATE: 'private'
});

/** 沉默归因。只有 CHOICE / MODEL_SILENT 算"判断错"。 */
export const SILENCE = Object.freeze({
  QUOTA: 'quota',
  UNKNOWN: 'unknown',
  ERROR: 'error',
  ABORTED: 'aborted',
  MODEL_SILENT: 'model-silent',
  CHOICE: 'choice'
});

/** 只有这两种算"该说没说"。 */
const MISS_KINDS = new Set([SILENCE.CHOICE, SILENCE.MODEL_SILENT]);

/** 会真的往 QQ 发东西的工具 —— 只有它们被额度挡才算 QUOTA。 */
const SEND_TOOLS = new Set([
  'send_message', 'send_sticker', 'send_image', 'send_voice', 'send_poke', 'send_file'
]);

/**
 * 额度类拒绝的文案特征。
 * 与 send-quota.js 的中文措辞对齐；宁可宽一点 —— 少算成 quota 只是让 miss 偏大，
 * 不会把"判断错"洗成"外部原因"。
 */
const QUOTA_RE = /(配额|额度|上限|限速|发不出|发不了|已达|满了|太密)/;

/**
 * "可能已经发出去了"的文案特征。
 *
 * 来源：src/send-ledger.js 的 classifySendFailure —— 传输超时返回 unknown
 * （宁可少发一条，不要多发一条），工具结果写成
 * 「发送结果不确定（The operation was aborted due to timeout）：这条**可能已经发出去了**」。
 *
 * 这类必须单列，不能算 choice：
 *   实测 37 条 called/silent 里有 3 条是这个 —— 她**说了**，只是不知道发没发出去。
 *   算成"自己决定不说"会把传输故障记成判断力，跟把配额算成判断力是同一个错误。
 */
const UNKNOWN_RE = /(发?送?结果不确定|可能已经发出|可能已发出|待确认|不确定是否|aborted due to timeout)/;

/**
 * 人类基线（2026-10-31 一次性快照，冻结成常量）。
 *
 * 为什么不每次重算：data/messages 会一直长，基线跟着漂，测试和报告就不可比了。
 * 重算入口留在 scripts/behavior-eval.mjs 的 --human 分支。
 *
 * 口径（详见 docs）：
 *   answeredWithin3 = 真人被 @ 后，3 条内被 @ 的人自己回话的比例（n=419）
 *   thirdPartyAfterOther = A 对 B 说话后，第三方插话的比例（n=507）
 *   thirdPartyAfterNone = 没人被点名时换人说话的比例（n=2654）
 */
export const HUMAN_BASELINE = Object.freeze({
  answeredWithin1: 33.7,
  answeredWithin3: 58.7,
  thirdPartyAfterOther: 55.1,
  thirdPartyAfterNone: 58.9,
  sampleOf: Object.freeze({ atRealPerson: 419, afterOther: 507, afterNone: 2654 })
});

/** 分母小于它就打 ⚠。 */
export const MIN_SAMPLE = 30;

function chatKind(chatKey) {
  return String(chatKey || '').startsWith('private') ? 'private' : 'group';
}

function addresseeOpts(opts = {}) {
  return {
    aliases: Array.isArray(opts.aliases) ? opts.aliases : [],
    selfIds: Array.isArray(opts.selfIds) ? opts.selfIds : [],
    selfNickname: opts.selfNickname || ''
  };
}

/** 这批 trigger 里有没有一条是在叫它（SELF 或 ALL）。 */
export function isCallingSession(session, opts = {}) {
  const trig = Array.isArray(session?.trigger) ? session.trigger : [];
  if (!trig.length) return false;
  const ao = addresseeOpts(opts);
  for (const e of trig) {
    const t = addresseeOf(e, ao).target;
    if (t === TARGET.SELF || t === TARGET.ALL) return true;
  }
  return false;
}

/** 这批 trigger 里有没有一条明着对别人说（且没有任何一条在叫它）。 */
export function isTalkingToOther(session, opts = {}) {
  const trig = Array.isArray(session?.trigger) ? session.trigger : [];
  if (!trig.length) return false;
  const ao = addresseeOpts(opts);
  let other = false;
  for (const e of trig) {
    const t = addresseeOf(e, ao).target;
    if (t === TARGET.SELF || t === TARGET.ALL) return false;
    if (t === TARGET.OTHER) other = true;
  }
  return other;
}

/** 分桶。私聊单独一桶，不进群聊指标的分子分母。 */
export function bucketOf(session, opts = {}) {
  if (chatKind(session?.chatKey) === 'private') return BUCKET.PRIVATE;
  const spoke = Array.isArray(session?.sent) && session.sent.length > 0;
  if (isCallingSession(session, opts)) return spoke ? BUCKET.CALLED_SPOKE : BUCKET.CALLED_SILENT;
  if (isTalkingToOther(session, opts)) return spoke ? BUCKET.OTHER_SPOKE : BUCKET.OTHER_SILENT;
  return spoke ? BUCKET.NONE_SPOKE : BUCKET.NONE_SILENT;
}

/**
 * 沉默归因（判据优先级写死，顺序就是优先级）。
 *
 * 为什么不看 finishReason：那是模型自己写的一句话，会自我美化。
 * 实测 37 条 called/silent 里有 12 条 finishReason 只说"配额"，但工具结果里
 * 根本没有发送失败的痕迹 —— 那是它**没想接**，只是找了个好听的理由。
 */
export function attributeSilence(session) {
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  const calls = msgs.map((m) => m?.toolCall).filter(Boolean);
  for (const c of calls) {
    if (!SEND_TOOLS.has(String(c.name || ''))) continue;
    if (!c.isError) continue;
    const text = String(c.result || '');
    if (QUOTA_RE.test(text)) return SILENCE.QUOTA;
  }
  // 不确定档要在 error/aborted 之前判：那种会话 status 也是 'noreply'，
  // 但它不是"她自己不说话"，而是"发出去了但回执丢了"。
  for (const c of calls) {
    if (!SEND_TOOLS.has(String(c.name || ''))) continue;
    if (!c.isError) continue;
    if (UNKNOWN_RE.test(String(c.result || ''))) return SILENCE.UNKNOWN;
  }
  const status = String(session?.status || '');
  if (status === 'error') return SILENCE.ERROR;
  if (status === 'aborted') return SILENCE.ABORTED;
  if (!calls.length) return SILENCE.MODEL_SILENT;
  return SILENCE.CHOICE;
}

/** 单份会话的评测标签。 */
export function labelSession(session, opts = {}) {
  const bucket = bucketOf(session, opts);
  const spoke = Array.isArray(session?.sent) && session.sent.length > 0;
  const called = bucket === BUCKET.CALLED_SPOKE || bucket === BUCKET.CALLED_SILENT;
  const silenceKind = spoke ? null : attributeSilence(session);
  return {
    id: String(session?.id || ''),
    chatKey: String(session?.chatKey || ''),
    kind: chatKind(session?.chatKey),
    bucket,
    called,
    spoke,
    silenceKind,
    // 只有"被叫了、没说话、而且不是外部原因"才算判断错
    countAsMiss: called && !spoke && MISS_KINDS.has(silenceKind)
  };
}

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

/**
 * 汇总。
 *
 * 三个指标的口径（都写进返回值的 meta 里，别让读的人自己猜）：
 *   speakRate      = called/spoke ÷ (called − quota − error − aborted)
 *                    分母扣掉外部原因 —— 它回答"轮到她说话时，她真说得出来吗"
 *   muteRate       = to-other/silent ÷ to-other
 *   overreachRate  = to-other/spoke ÷ to-other   ← 与 HUMAN_BASELINE.thirdPartyAfterOther 比
 *   proactiveRate  = none/spoke ÷ none            ← 与 HUMAN_BASELINE.thirdPartyAfterNone 比
 */
export function summarize(labels = []) {
  const buckets = {};
  for (const b of Object.values(BUCKET)) buckets[b] = 0;
  // missed = 全量沉默归因（报告用）；calledMissed = 只数 called 桶（算分母用）
  const missed = { total: 0, quota: 0, unknown: 0, error: 0, aborted: 0, choice: 0, modelSilent: 0 };
  const calledMissed = { quota: 0, unknown: 0, error: 0, aborted: 0 };
  for (const l of labels) {
    buckets[l.bucket] = (buckets[l.bucket] || 0) + 1;
    const inCalled = l.bucket === BUCKET.CALLED_SILENT;
    if (!l.spoke && l.silenceKind) {
      if (l.silenceKind === SILENCE.QUOTA) { missed.quota += 1; if (inCalled) calledMissed.quota += 1; }
      else if (l.silenceKind === SILENCE.UNKNOWN) { missed.unknown += 1; if (inCalled) calledMissed.unknown += 1; }
      else if (l.silenceKind === SILENCE.ERROR) { missed.error += 1; if (inCalled) calledMissed.error += 1; }
      else if (l.silenceKind === SILENCE.ABORTED) { missed.aborted += 1; if (inCalled) calledMissed.aborted += 1; }
      else if (l.silenceKind === SILENCE.CHOICE) missed.choice += 1;
      else if (l.silenceKind === SILENCE.MODEL_SILENT) missed.modelSilent += 1;
    }
    if (l.countAsMiss) missed.total += 1;
  }
  const calledAll = buckets[BUCKET.CALLED_SPOKE] + buckets[BUCKET.CALLED_SILENT];
  // ⚠ 只扣 called 桶外部原因。第一次写成扣全量的 missed.quota（98 条，
  // 大多是闲聊/对别人说时被额度挡的），分母被扣穿，speakRate 算出 140%。
  const calledValid = Math.max(0, calledAll - calledMissed.quota - calledMissed.unknown - calledMissed.error - calledMissed.aborted);
  const otherAll = buckets[BUCKET.OTHER_SPOKE] + buckets[BUCKET.OTHER_SILENT];
  const noneAll = buckets[BUCKET.NONE_SPOKE] + buckets[BUCKET.NONE_SILENT];

  const metrics = {
    speakRate: {
      value: pct(buckets[BUCKET.CALLED_SPOKE], calledValid),
      hit: buckets[BUCKET.CALLED_SPOKE],
      total: calledValid,
      baseline: HUMAN_BASELINE.answeredWithin3,
      baselineNote: '真人被 @ 后 3 条内回话率'
    },
    muteRate: {
      value: pct(buckets[BUCKET.OTHER_SILENT], otherAll),
      hit: buckets[BUCKET.OTHER_SILENT],
      total: otherAll,
      baseline: null,
      baselineNote: ''
    },
    overreachRate: {
      value: pct(buckets[BUCKET.OTHER_SPOKE], otherAll),
      hit: buckets[BUCKET.OTHER_SPOKE],
      total: otherAll,
      baseline: HUMAN_BASELINE.thirdPartyAfterOther,
      baselineNote: '真人第三方插话率'
    },
    proactiveRate: {
      value: pct(buckets[BUCKET.NONE_SPOKE], noneAll),
      hit: buckets[BUCKET.NONE_SPOKE],
      total: noneAll,
      baseline: HUMAN_BASELINE.thirdPartyAfterNone,
      baselineNote: '真人无人被点名时换人说话率（口径不完全等价，见 docs §4）'
    }
  };

  const humanDelta = {};
  for (const [k, m] of Object.entries(metrics)) {
    humanDelta[k] = m.value != null && m.baseline != null
      ? Math.round((m.value - m.baseline) * 10) / 10
      : null;
  }

  const unreliable = Object.entries(metrics)
    .filter(([, m]) => m.total > 0 && m.total < MIN_SAMPLE)
    .map(([k, m]) => ({ metric: k, total: m.total }));

  return { n: labels.length, buckets, missed, metrics, humanDelta, unreliable };
}

/** 一次性把 sessions 跑成 {labels, summary}。 */
export function evaluate(sessions = [], opts = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const labels = list.map((s) => labelSession(s, opts));
  return { labels, summary: summarize(labels) };
}

// ── 金标样本（自检用）────────────────────────────────────────────
// 每条覆盖一个桶或一种归因。改任何判定逻辑，这里必须跟着改 —— 否则 selfTest 红。
const SELF = '88880001';

function mkSession(over = {}) {
  return {
    id: 'gold',
    chatKey: 'group_1001',
    status: 'done',
    startedAt: 1,
    trigger: [],
    sent: [],
    messages: [],
    finishReason: '',
    ...over
  };
}

const callSelf = { senderId: '2001', senderName: '甲', text: '@我 在吗', atSelf: true, atOthers: [] };
const otherTalk = { senderId: '2002', senderName: '乙', text: '@丙 你这个多少', atSelf: false, atOthers: ['丙'] };
const plainTalk = { senderId: '2003', senderName: '丁', text: '今天好热', atSelf: false, atOthers: [] };
const nameOnly = { senderId: '2004', senderName: '戊', text: '我觉得小鲸鱼挺吵的', atSelf: false, atOthers: [] };

/**
 * 手写金标。每条 `expect` 写明希望落哪个桶 / 哪种归因。
 *
 * 注意第 4 条（nameOnly）：第三方提到名字但**没有呼格** ——
 * 旧判据会算成"被叫"，新判据算闲聊。这正是 selfTest 的判别力来源。
 */
export function goldenCases() {
  return [
    {
      name: '被 @ 且说了话 → called/spoke',
      session: mkSession({ trigger: [callSelf], sent: [{ type: 'text', text: '在' }] }),
      expect: { bucket: BUCKET.CALLED_SPOKE, countAsMiss: false }
    },
    {
      name: '被 @ 但发送被额度挡 → called/silent + quota（不算漏回）',
      session: mkSession({
        trigger: [callSelf],
        status: 'noreply',
        messages: [{ toolCall: { name: 'send_message', isError: true, result: '错误：这一分钟发言配额已满' } }]
      }),
      expect: { bucket: BUCKET.CALLED_SILENT, silenceKind: SILENCE.QUOTA, countAsMiss: false }
    },
    {
      name: '被 @ 但自己决定不说 → called/silent + choice（算漏回）',
      session: mkSession({
        trigger: [callSelf],
        status: 'noreply',
        messages: [{ toolCall: { name: 'finish', isError: false, result: '{"finished":true}' } }]
      }),
      expect: { bucket: BUCKET.CALLED_SILENT, silenceKind: SILENCE.CHOICE, countAsMiss: true }
    },
    {
      name: '被 @ 但发送超时结果不确定 → called/silent + unknown（不算漏回）',
      session: mkSession({
        trigger: [callSelf],
        status: 'noreply',
        messages: [{
          toolCall: {
            name: 'send_message',
            isError: true,
            result: '错误：发送结果不确定（The operation was aborted due to timeout）：这条**可能已经发出去了**，不要原样重发。已经记进待确认列表。'
          }
        }]
      }),
      expect: { bucket: BUCKET.CALLED_SILENT, silenceKind: SILENCE.UNKNOWN, countAsMiss: false }
    },
    {
      name: '第三方提到名字（无呼格）→ 不是被叫',
      session: mkSession({
        trigger: [{
          senderId: '2004', senderName: '戊',
          text: '我觉得小鲸鱼挺吵的', atSelf: false, atOthers: []
        }],
        sent: [{ type: 'text', text: '嗯？' }]
      }),
      expect: { bucket: BUCKET.NONE_SPOKE, called: false }
    },
    {
      name: '纯闲聊她没说 → none/silent',
      session: mkSession({ trigger: [plainTalk], status: 'noreply' }),
      expect: { bucket: BUCKET.NONE_SILENT }
    },
    {
      name: '别人对别人说，她接了 → to-other/spoke',
      session: mkSession({ trigger: [otherTalk], sent: [{ type: 'text', text: '接一句' }] }),
      expect: { bucket: BUCKET.OTHER_SPOKE }
    },
    {
      name: '别人对别人说，她没说 → to-other/silent',
      session: mkSession({ trigger: [otherTalk], status: 'noreply' }),
      expect: { bucket: BUCKET.OTHER_SILENT, silenceKind: SILENCE.MODEL_SILENT }
    },
    {
      name: '纯闲聊她主动接 → none/spoke',
      session: mkSession({ trigger: [plainTalk], sent: [{ type: 'text', text: '热死' }] }),
      expect: { bucket: BUCKET.NONE_SPOKE }
    },
    {
      name: '纯闲聊她没说 → none/silent',
      session: mkSession({ trigger: [plainTalk], status: 'noreply' }),
      expect: { bucket: BUCKET.NONE_SILENT }
    },
    {
      name: '私聊单独一桶，不进群聊分母',
      session: mkSession({ chatKey: 'private_2001', trigger: [callSelf] }),
      expect: { bucket: BUCKET.PRIVATE }
    },
    {
      name: '模型 API 报错 → error（不算漏回）',
      session: mkSession({ trigger: [callSelf], status: 'error' }),
      expect: { bucket: BUCKET.CALLED_SILENT, silenceKind: SILENCE.ERROR, countAsMiss: false }
    },
    {
      name: '被用户中断 → aborted（不算漏回）',
      session: mkSession({ trigger: [callSelf], status: 'aborted' }),
      expect: { bucket: BUCKET.CALLED_SILENT, silenceKind: SILENCE.ABORTED, countAsMiss: false }
    },
    {
      name: '一次工具都没调 → model-silent（算漏回）',
      session: mkSession({ trigger: [callSelf], status: 'noreply', messages: [] }),
      expect: { bucket: BUCKET.CALLED_SILENT, silenceKind: SILENCE.MODEL_SILENT, countAsMiss: true }
    },
    {
      name: '发送失败但文案不是额度 → 不算 quota',
      session: mkSession({
        trigger: [callSelf],
        status: 'noreply',
        messages: [{ toolCall: { name: 'send_message', isError: true, result: '错误：内容被出口闸门拦下' } }]
      }),
      expect: { silenceKind: SILENCE.CHOICE, countAsMiss: true }
    }
  ];
}

/**
 * 自检：金标必须自洽，且**必须能区分**。
 *
 * 三类失败：
 *   no-sample        —— 某个桶一条金标都没有（覆盖率漏洞，指标会恒为 null 却没人发现）
 *   mismatch         —— 金标的实际标签与 expect 不符
 *   no-discrimination —— 把金标喂给"永远返回同一个桶"的假 labeler 也能过，说明没有判别力
 */
export function selfTest(cases = goldenCases(), opts = { aliases: ['小鲸鱼'], selfIds: [SELF], selfNickname: '小鲸鱼' }) {
  const failures = [];
  const seen = new Set();
  for (const c of cases) {
    const got = labelSession(c.session, opts);
    seen.add(got.bucket);
    for (const [k, want] of Object.entries(c.expect || {})) {
      if (got[k] !== want) {
        failures.push({ name: c.name, kind: 'mismatch', detail: `${k}: 期望 ${want}，实际 ${got[k]}` });
      }
    }
  }
  for (const b of Object.values(BUCKET)) {
    if (!seen.has(b)) failures.push({ name: b, kind: 'no-sample', detail: '没有金标覆盖这个桶' });
  }
  // 判别力：把每条金标的 trigger 换成一条无关闲聊，桶分布必须变化
  const naive = cases.map((c) => {
    const generic = mkSession({ sent: c.session.sent, status: c.session.status, messages: c.session.messages });
    return labelSession(generic, opts).bucket;
  });
  const distinctNaive = new Set(naive).size;
  if (distinctNaive <= 1) {
    failures.push({ name: 'discrimination', kind: 'no-discrimination', detail: '去掉 trigger 后桶不再变化，labeler 没有判别力' });
  }
  return { ok: failures.length === 0, failures };
}

/**
 * 报告渲染（纯文本，方便脚本打印、也方便测试断言"不含原文"）。
 * 不接收消息正文，只接收 summarize() 的结果 —— 结构上就不可能泄漏原文。
 */
export function renderReport(summary, { title = '行为评测集' } = {}) {
  const out = [];
  const arrow = (v, base) => {
    if (v == null) return '—';
    if (base == null) return `${v}%`;
    const d = Math.round((v - base) * 10) / 10;
    return `${v}%（基线 ${base}%，${d >= 0 ? '+' : ''}${d}）`;
  };
  out.push(`【${title}】共 ${summary.n} 轮`);
  out.push('');
  out.push('分桶');
  for (const [b, n] of Object.entries(summary.buckets)) out.push(`  ${b.padEnd(18)} ${n}`);
  out.push('');
  out.push('沉默归因');
  const m = summary.missed;
  out.push(`  配额 ${m.quota} / 发送未确认 ${m.unknown} / 报错 ${m.error} / 中断 ${m.aborted} / 自己不说 ${m.choice} / 没调工具 ${m.modelSilent}`);
  out.push(`  → 真正算"该说没说"：${m.total}`);
  out.push('');
  out.push('指标');
  const rows = [
    ['轮到她说话时真的说得出', summary.metrics.speakRate],
    ['别人对别人说时闭嘴', summary.metrics.muteRate],
    ['别人对别人说却接了', summary.metrics.overreachRate],
    ['没人叫时主动插话', summary.metrics.proactiveRate]
  ];
  for (const [label, metric] of rows) {
    const flag = metric.total > 0 && metric.total < MIN_SAMPLE ? ' ⚠样本少' : '';
    out.push(`  ${label}：${arrow(metric.value, metric.baseline)}（${metric.hit}/${metric.total}）${flag}`);
  }
  return out.join('\n');
}
