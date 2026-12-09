// 反馈 → 证据 → 晋升（2026-11-03，批次 D1）。
//
// 抄的是 wangkant/personagent 的 promotion.py —— 它是这一轮调研里唯一一个
// 把「被纠正之后怎么安全地改自己」写成代码的项目，核心是三条：
//   ① 一条反馈不能改人设。要 minEvents=2 次独立事件，其中至少 minStrong=1 次强信号；
//   ② 证据必须落在同一个 scope 里（语言 + 平台 + 人设 + 人设版本 + 会话）。
//      跨群的证据**不合并** —— 在 A 群说的黑话拿到 B 群当规矩，就是张冠李戴；
//   ③ 30 天窗口，过期的证据不算数（人是会变的，三个月前的纠正不该管今天）。
//
// 和 memes.js / expression-learner.js 的关系：
//   那两个解决「学到什么」，这个解决「学到的东西凭什么能改变行为」。
//   候选池的纪律在这里继续成立 —— 晋升后的条目也只是**记录**，
//   是否注入提示词由调用方决定（默认不注入）。
//
// 零 token：判定全靠确定性规则 + 已有的会话记录，不调模型。

import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';
import { readJsonSafe, writeJsonAtomic } from './json-store.js';

/** 一条反馈落在哪一类。前两类算强信号。 */
export const EVIDENCE_KINDS = Object.freeze(['correction', 'rejection', 'positive', 'neutral']);
/** 强信号：只有它们能在只有一条证据时把人推到「待晋升」旁边（但仍然不够晋升）。 */
export const STRONG_KINDS = Object.freeze(['correction', 'rejection']);

export const GATE = Object.freeze({
  // 两次独立事件。一次是情绪，两次才是规律。
  minEvents: 2,
  // 至少一次强信号：两条「哈哈」推不动任何人设。
  minStrong: 1,
  // 证据的有效期。
  windowDays: 30,
  // 一条教训最多挂多少条证据（超了只保留最近的，防止一个口误被记成年鉴）。
  maxEventsPerLesson: 12,
  // 教训正文的长度上限。
  maxTextLen: 120
});

/** 判定用的词表。分三类，顺序即优先级。
 *
 * 2026-11-03 补 QQ 语料：真实群聊里几乎没有人写「不是这个意思」。
 * 抽样 60 条直接对话得到的实际反馈是「你搞错了，里百合是…」「nonono 你这个
 * 说法才是没有依据」「你不会联网吗」「说人话」「离谱在哪」「咋了」。
 * 词表只做补充 —— 主力是下面的结构判据，见 structuralSignals()。
 */
const CORRECTION_RE = /(不是这个意思|不是这意思|我说的是|我不是说|理解错|听错|看错|搞错|答非所问|跑题|重来|重新说|打错|谁问你这个|我没问|不用你(说|答)|你误会|错了|说人话|什么鬼|你确定|瞎说|胡说|你这说的啥|啥意思|离谱在哪|没有依据|有依据吗|你查了吗|联网了吗|咋了|nonono)/;
const REJECTION_RE = /(算了|不用了|别说了|闭嘴|停(一下|停)?$|够了|别管|一边去|别烦|别问了|安静|滚)/;
const POSITIVE_RE = /(哈哈|嘿嘿|谢谢|好耶|厉害|牛啊|牛逼|笑死|确实|懂了|学到了|可以啊|这个好|赞|对对对|不错|可爱|真乖|好乖)/;

/** 被 @ 又被一句短话顶回来时的攻击词。「说你🐷还不服」「谁问你了」「傻比」。 */
const PUSHBACK_RE = /(猪|傻|蠢|滚|闭嘴|垃圾|废物|憨|服了|无语|🤡|🐷|草|叫谁|谁问|别问|算了|不用你|神经|有病)/;

/** 去掉引用段/表情占位，只留人话 —— 判定不能被「[图片]」这种噪声带偏。 */
export function cleanForJudge(text) {
  return String(text ?? '')
    .replace(/\[[^\]]{1,16}\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 短话顶回来的字数上限。「说你🐷还不服」7 字，「谁问你了」4 字。 */
export const PUSHBACK_MAX_CHARS = 8;

/**
 * 结构判据 —— 这一层才是 QQ 群的主信号，词表只是补充。
 *
 * 为什么（2026-11-03 实测，见 docs/拟人化对标与提升-2026-11-03.md）：
 *   986 次会话里 762 组「她说完 → 对方接着说」，只靠词表能抓到 11 条，
 *   而且真正的负反馈长这样：「谁问你了」「傻比」「说你🐷还不服」
 *   「你会学习吗 → 你能帮我做题吗」「钟king来总指挥 → 钟king来指挥」。
 *   它们共同的形状不是句式，是**结构**：
 *     ① 她在被 @ 之后只收到一句极短的话（顶、骂、单个问号）—— 这次插手多余；
 *     ② 同一个人把同一个诉求又说了一遍 —— 上一轮没答到点上。
 *
 * @param {object} p
 * @param {string} [p.replyText] 对方接着说的话（可含多行）
 * @param {boolean} [p.direct] 这句是不是冲她来的（@ 她 / 引用她）
 * @param {boolean} [p.repeated] 同一人是否在窗口内重复了诉求
 * @returns {{kind:string, markers:string[]}|null}
 */
export function structuralSignals({ replyText = '', direct = false, repeated = false } = {}) {
  const lines = String(replyText ?? '')
    .split('\n')
    .map((x) => cleanForJudge(x))
    .filter(Boolean);
  const first = lines[0] || '';
  if (direct && first && first.length <= PUSHBACK_MAX_CHARS) {
    const m = first.match(PUSHBACK_RE);
    if (m) return { kind: 'rejection', markers: ['短话顶回来:' + m[0]] };
    if (/^[?？!！。…]+$/.test(first)) return { kind: 'rejection', markers: ['只回了个问号'] };
  }
  if (repeated) return { kind: 'correction', markers: ['同一诉求又问了一遍'] };
  return null;
}

/**
 * 把「对方下一句」判成一个证据类别。结构优先，词表兜底。
 *
 * @param {object} p
 * @param {string} [p.replyText] 对方在看到这条之后说的那句话
 * @param {string} [p.botText]   被评价的那条（只为判定"是不是在答非所问"留口子）
 * @param {boolean} [p.direct]   这句是不是冲她来的（@ / 引用）
 * @param {boolean} [p.repeated] 同一人窗口内重复了诉求
 * @returns {{kind:string, markers:string[]}}
 */
export function classifyReaction({ replyText = '', botText = '', direct = false, repeated = false } = {}) {
  void botText;
  const t = cleanForJudge(replyText);
  if (!t) return { kind: 'neutral', markers: [] };
  // 结构判据先跑：它抓的是"被顶回来"这个事实，比词更像人。
  const s = structuralSignals({ replyText, direct, repeated });
  if (s) return s;
  const hit = (re) => {
    const m = t.match(re);
    return m ? [m[0]] : [];
  };
  // 顺序不能换：否定词里含"对"、"好"这类正向字（"不对" / "不好"），
  // 先判正向会把每一次纠正都读成表扬。
  const corr = hit(CORRECTION_RE);
  if (corr.length) return { kind: 'correction', markers: corr };
  const rej = hit(REJECTION_RE);
  if (rej.length) return { kind: 'rejection', markers: rej };
  const pos = hit(POSITIVE_RE);
  if (pos.length) return { kind: 'positive', markers: pos };
  return { kind: 'neutral', markers: [] };
}

/**
 * 行为级教训的正文 —— 归因到"我这类场合怎么应对"，而不是"我这句话说错了"。
 *
 * 文本级候选（「别再这样说：…」）在 QQ 群里几乎攒不够证据：同一句话不会被
 * 同一个人纠正两次。真正重复出现的是**场合**：被 @ 之后插一句被顶回来。
 * 所以两类证据分开攒：文本级管"这句话"，行为级管"这种场合"。
 *
 * 正向（positive）只进统计、不生成候选 —— 和 personagent 一致：
 * 说对了不需要写进人设，说错了才需要。
 */
export const BEHAVIOR_LESSONS = Object.freeze({
  rejection: '被 @ 之后对方只回一句短话（「谁问你了」「傻比」这种）——这次插手是多余的，下次同一场合先看两轮再决定要不要开口',
  correction: '同一个人把同一个诉求又问了一遍 —— 上一轮没答到他想要的那点上，先复述一遍他要什么，别接着说自己的'
});

export function isStrong(kind) {
  return STRONG_KINDS.includes(String(kind || ''));
}

/**
 * 证据的作用域。五个字段**全部相等**才算同一个 scope。
 *
 * @param {object} p
 * @param {string} [p.lang] 语言（'zh'）
 * @param {string} [p.platform] 平台（'qq'）
 * @param {string} [p.persona] 人设名
 * @param {string} [p.personaVersion] 人设版本（改过人设就该重新攒证据）
 * @param {string} [p.chatKey] 会话键
 * @returns {string}
 */
export function scopeOf({ lang = 'zh', platform = 'qq', persona = '', personaVersion = '', chatKey = '' } = {}) {
  const f = [lang, platform, persona, personaVersion, chatKey].map((v) => String(v ?? '').trim());
  return f.join('|');
}

export function scopeFields(scope) {
  const [lang, platform, persona, personaVersion, chatKey] = String(scope || '').split('|');
  return { lang: lang || '', platform: platform || '', persona: persona || '', personaVersion: personaVersion || '', chatKey: chatKey || '' };
}

export function lessonId(scope, text) {
  return crypto.createHash('sha1').update(scope + '\u0000' + String(text || '')).digest('hex').slice(0, 12);
}

function timeOf(v) {
  if (v === null || v === undefined) return Date.now();
  const n = Number(v);
  return Number.isFinite(n) ? n : Date.now();
}

/**
 * 把「她说了什么 → 对方接着说了什么」配对。
 *
 * 会话是**一轮一文件**：trigger 是进来的、sent 是出去的。
 * 所以"对方看到这条之后的反应"其实就是**同一会话的下一次会话**的 trigger。
 * 同群、时间在后、且间隔不超过 maxGapMs 才算 —— 隔两小时的下一句跟这句没关系。
 *
 * @param {Array} sessions 会话数组（对象），字段 id/chatKey/startedAt/endedAt/trigger/sent
 * @param {object} [opts]
 * @param {number} [opts.maxGapMs]
 * @returns {Array<{sessionId:string, chatKey:string, botText:string, replyText:string, gapMs:number, replySessionId:string}>}
 */
export function pairFollowUps(sessions, { maxGapMs = 30 * 60 * 1000 } = {}) {
  const pick = (s) => {
    const entries = (Array.isArray(s.trigger) ? s.trigger : []).filter((x) => x);
    const texts = entries.map((x) => cleanForJudge(x.text)).filter(Boolean);
    return {
      id: String(s.id || ''),
      chatKey: String(s.chatKey),
      startedAt: Number(s.startedAt) || 0,
      endedAt: Number(s.endedAt) || Number(s.startedAt) || 0,
      botText: (Array.isArray(s.sent) ? s.sent : [])
        .filter((x) => x && (x.type === 'text' || !x.type) && String(x.text || '').trim())
        .map((x) => String(x.text).trim())
        .join('\n'),
      triggerText: texts.join('\n'),
      firstText: texts[0] || '',
      // 冲她来的：@ 她，或者引用的是她自己的话。
      direct: !!entries[0] && (entries[0].atSelf === true || !!(entries[0].reply && entries[0].reply.self)),
      senderId: String(entries[0]?.senderId || ''),
      // 这次会话里除了第一条以外的同人发言（同一批到达的多条），
      // 用来识别"他一句话没说完又补了一句"。
      prior: entries
        .slice(1)
        .filter((x) => String(x.senderId || '') === String(entries[0]?.senderId || ''))
        .map((x) => cleanForJudge(x.text))
        .filter(Boolean)
    };
  };

  const list = (Array.isArray(sessions) ? sessions : [])
    .filter((s) => s && s.chatKey)
    .map(pick)
    .sort((a, b) => a.startedAt - b.startedAt);

  const out = [];
  for (let i = 0; i < list.length - 1; i += 1) {
    const cur = list[i];
    if (!cur.botText) continue;
    // 往后找同群的第一条（中间可能夹着别的群，不能直接取 i+1）。
    for (let j = i + 1; j < list.length; j += 1) {
      const nxt = list[j];
      if (nxt.chatKey !== cur.chatKey) continue;
      const gapMs = Math.max(0, nxt.startedAt - cur.endedAt);
      if (gapMs > maxGapMs) break;
      if (nxt.triggerText) {
        out.push({
          sessionId: cur.id,
          chatKey: cur.chatKey,
          startedAt: cur.startedAt,
          botText: cur.botText,
          replyText: nxt.triggerText,
          firstText: nxt.firstText,
          direct: nxt.direct,
          replySenderId: nxt.senderId,
          // 他这次说的，是不是他上一轮已经说过的那句的另一种说法。
          // 必须同一个人 —— 别人顺着问一句不算"她没答到点上"。
          repeated: !!nxt.senderId && nxt.senderId === cur.senderId
            && textSimilarity(cur.triggerText, nxt.firstText) >= REPEAT_SIMILARITY,
          gapMs,
          replySessionId: nxt.id
        });
      }
      break;
    }
  }
  return out;
}

/** 同一诉求换了种说法，二元组相似度到这个数就算"又说了一遍"。 */
export const REPEAT_SIMILARITY = 0.6;

function normForSim(text) {
  return cleanForJudge(text).replace(/[\s\u3000\p{P}\p{S}]+/gu, '').toLowerCase();
}

/**
 * 两句中文有多像。二元组 Dice 系数 + 公共前缀，取较大者。
 * 前缀那半是为了「钟king来总指挥 / 钟king来指挥」这种半数相同的改写 ——
 * Dice 只给 0.6，前缀却给 0.8，而人一眼就知道这是同一句。
 */
export function textSimilarity(a, b) {
  const x = normForSim(a);
  const y = normForSim(b);
  if (!x || !y) return 0;
  if (x === y) return x.length >= 4 ? 1 : 0;
  if (x.length < 4 || y.length < 4) return 0;
  let prefix = 0;
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i += 1) {
    if (x[i] !== y[i]) break;
    prefix += 1;
  }
  const prefixScore = prefix / Math.max(x.length, y.length);
  const grams = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i += 1) {
      const k = s.slice(i, i + 2);
      m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
  };
  const A = grams(x);
  const B = grams(y);
  let inter = 0;
  let total = 0;
  for (const [k, v] of A) { total += v; inter += Math.min(v, B.get(k) || 0); }
  for (const v of B.values()) total += v;
  const dice = total ? (2 * inter) / total : 0;
  return Math.max(dice, prefixScore);
}

/**
 * 人设指纹：改过人设就该重新攒证据，而不是拿旧证据批新人格。
 *
 * 放在这里而不是脚本里 —— 攒证据时算一次、注入时再校验一次，
 * 两处各写一份迟早会漂成两个指纹源。
 *
 * @param {object} persona
 * @returns {string} 8 位十六进制
 */
export function personaFingerprint(persona) {
  const text = String(persona?.roleText || '') + '\u0000' + String(persona?.botName || '') + '\u0000' + String(persona?.customRules || '');
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 8);
}

/**
 * 会话键的"物理身份"：剥掉第 3 段的身份模式后缀（group:123:tutor → group:123）。
 *
 * 不直接 import store.js 的同名函数：那条链会带进 messages 目录的副作用，
 * 而这里只需要一个纯字符串运算。两边规则一致，锁定的是「三段才剥」这一条。
 */
export function baseChatKeyOf(chatKey) {
  const s = String(chatKey || '').trim();
  const parts = s.split(':');
  if (parts.length >= 3 && parts[0] && parts[1]) return parts[0] + ':' + parts[1];
  return s;
}

/** 一条证据的人话摘要（给 CLI 与面板用，不落盘）。 */
export function describeEvidence(ev) {
  const k = String(ev?.kind || 'neutral');
  const label = k === 'correction' ? '被纠正' : k === 'rejection' ? '被拒绝' : k === 'positive' ? '被认可' : '没反应';
  return label;
}

/**
 * 晋升判定。**纯函数**，只看这条教训自己带的证据。
 *
 * @param {object} lesson
 * @param {object} [opts]
 * @param {number} [opts.now]
 * @param {object} [opts.gate] 覆盖 GATE 的某几项（测试与调参用）
 * @returns {{ok:boolean, reason:string, counts:{events:number,strong:number,sessions:number,spanDays:number}}}
 */
export function judgePromotion(lesson, { now = Date.now(), gate = GATE } = {}) {
  const g = { ...GATE, ...(gate && typeof gate === 'object' ? gate : {}) };
  const t = timeOf(now);
  const windowMs = Math.max(1, Number(g.windowDays) || GATE.windowDays) * 24 * 60 * 60 * 1000;
  const all = (Array.isArray(lesson?.events) ? lesson.events : [])
    .filter((e) => e && Number.isFinite(Number(e.at)));
  const fresh = all.filter((e) => t - Number(e.at) <= windowMs);
  const strong = fresh.filter((e) => isStrong(e.kind));
  const sessions = new Set(fresh.map((e) => String(e.sessionId || '')).filter(Boolean));
  const spanDays = fresh.length
    ? Number(((Math.max(...fresh.map((e) => Number(e.at))) - Math.min(...fresh.map((e) => Number(e.at)))) / (24 * 60 * 60 * 1000)).toFixed(2))
    : 0;
  const counts = { events: fresh.length, strong: strong.length, sessions: sessions.size, spanDays };

  if (!fresh.length) return { ok: false, reason: '还没有证据（窗口内的记录是 0 条）', counts };
  if (fresh.length < Number(g.minEvents)) {
    return { ok: false, reason: '证据不够：' + fresh.length + '/' + g.minEvents + ' 次（一次是情绪，两次才是规律）', counts };
  }
  if (strong.length < Number(g.minStrong)) {
    return { ok: false, reason: '缺强信号：纠正/拒绝 0 次，光靠"哈哈"改不了人设', counts };
  }
  if (sessions.size < 2) {
    return { ok: false, reason: '证据都来自同一次会话（' + sessions.size + ' 个），不算独立事件', counts };
  }
  return { ok: true, reason: '可以晋升：' + fresh.length + ' 次事件（强 ' + strong.length + '）、' + sessions.size + ' 次会话', counts };
}

// ── 存储 ────────────────────────────────────────────────────────────────
//
// 落盘口径和 memes.js / expression-learner.js 一致：
//   pending → promoted / rejected / retracted，**被拒过的不再提** ——
//   否则一个被否掉的教训每天都会重新冒出来，人得天天按同一个"否"。
export class PromotionBook {
  /**
   * @param {object} [opts]
   * @param {string} [opts.file]
   * @param {Function} [opts.now]
   * @param {object} [opts.gate]
   */
  constructor({ file = path.join(DATA_DIR, 'persona-lessons.json'), now = () => Date.now(), gate = GATE } = {}) {
    this.file = file;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.gate = { ...GATE, ...(gate && typeof gate === 'object' ? gate : {}) };
  }

  #read() {
    const raw = readJsonSafe(this.file, null, { tag: 'promotion' });
    const items = Array.isArray(raw?.lessons) ? raw.lessons.filter((x) => x && x.text && x.scope) : [];
    return { version: 1, lessons: items };
  }

  #write(data) {
    writeJsonAtomic(this.file, { version: 1, lessons: data.lessons }, { pretty: 2 });
  }

  list({ status = '' } = {}) {
    const all = this.#read().lessons;
    return status ? all.filter((x) => x.status === status) : all;
  }

  get(id) {
    const target = String(id || '');
    return this.#read().lessons.find((x) => x.id === target) || null;
  }

  /**
   * 提一条教训（不改状态，只进候选）。
   *
   * @param {object} p
   * @param {string} p.text
   * @param {string} p.scope
   * @param {string} [p.source]
   * @param {string} [p.reason]
   * @returns {{ok:boolean, id:string, status:string, reason?:string}}
   *   status: new / existing / rejected-before / invalid
   */
  propose({ text, scope, source = '', reason = '', now = null } = {}) {
    const t = cleanForJudge(text).slice(0, this.gate.maxTextLen);
    const sc = String(scope || '').trim();
    if (!t || t.length < 2) return { ok: false, id: '', status: 'invalid', reason: '教训正文太短（至少 2 个字）' };
    if (!sc) return { ok: false, id: '', status: 'invalid', reason: '缺少 scope（跨会话的证据不能拼在一起）' };
    const id = lessonId(sc, t);
    const data = this.#read();
    const cur = data.lessons.find((x) => x.id === id);
    if (cur) {
      if (cur.status === 'rejected') {
        return { ok: false, id, status: 'rejected-before', reason: '这条之前被人否过，不再自动提' };
      }
      cur.hits = (Number(cur.hits) || 1) + 1;
      this.#write(data);
      return { ok: true, id, status: 'existing' };
    }
    const at = timeOf(now ?? this.now());
    data.lessons.push({
      id,
      text: t,
      scope: sc,
      ...scopeFields(sc),
      status: 'pending',
      source: String(source || '').slice(0, 60),
      reason: String(reason || '').slice(0, 200),
      hits: 1,
      createdAt: at,
      updatedAt: at,
      events: []
    });
    this.#write(data);
    return { ok: true, id, status: 'new' };
  }

  /**
   * 给一条教训挂一条证据。同一 (sessionId, kind) 只记一次。
   *
   * @returns {{ok:boolean, reason?:string, counts?:object}}
   */
  addEvidence(id, { kind = 'neutral', at = null, sessionId = '', note = '' } = {}) {
    const target = String(id || '');
    const data = this.#read();
    const lesson = data.lessons.find((x) => x.id === target);
    if (!lesson) return { ok: false, reason: '没有这条教训' };
    if (!EVIDENCE_KINDS.includes(kind)) return { ok: false, reason: '证据类别不认识：' + kind };
    const sid = String(sessionId || '');
    const exists = lesson.events.some((e) => e.kind === kind && String(e.sessionId || '') === sid && sid !== '');
    if (exists) return { ok: false, reason: '这一次已经记过了（同一会话同一类别不重复计）' };
    lesson.events.push({
      kind,
      at: timeOf(at ?? this.now()),
      sessionId: sid,
      note: String(note || '').slice(0, 80)
    });
    // 只留最近 maxEventsPerLesson 条：一个口误不该被记成年鉴。
    if (lesson.events.length > this.gate.maxEventsPerLesson) {
      lesson.events = lesson.events.slice(-this.gate.maxEventsPerLesson);
    }
    lesson.updatedAt = timeOf(this.now());
    this.#write(data);
    return { ok: true, counts: judgePromotion(lesson, { now: timeOf(this.now()), gate: this.gate }).counts };
  }

  /** 判定一次（不改状态）。 */
  judge(id, { now = null } = {}) {
    const lesson = this.get(id);
    if (!lesson) return { ok: false, reason: '没有这条教训', counts: { events: 0, strong: 0, sessions: 0, spanDays: 0 } };
    return judgePromotion(lesson, { now: timeOf(now ?? this.now()), gate: this.gate });
  }

  /** 晋升。判不过就明说差什么，**绝不偷偷放行**。 */
  promote(id, { by = 'manual', now = null } = {}) {
    const target = String(id || '');
    const data = this.#read();
    const lesson = data.lessons.find((x) => x.id === target);
    if (!lesson) return { ok: false, reason: '没有这条教训' };
    if (lesson.status === 'promoted') return { ok: false, reason: '已经是正式教训了' };
    if (lesson.status === 'rejected') return { ok: false, reason: '这条被否过，先恢复再晋升' };
    const verdict = judgePromotion(lesson, { now: timeOf(now ?? this.now()), gate: this.gate });
    if (!verdict.ok) return { ok: false, reason: verdict.reason, counts: verdict.counts };
    lesson.status = 'promoted';
    lesson.promotedAt = timeOf(now ?? this.now());
    lesson.promotedBy = String(by || 'manual');
    lesson.updatedAt = lesson.promotedAt;
    this.#write(data);
    return { ok: true, lesson, counts: verdict.counts };
  }

  reject(id, { reason = '', by = 'manual' } = {}) {
    const target = String(id || '');
    const data = this.#read();
    const lesson = data.lessons.find((x) => x.id === target);
    if (!lesson) return { ok: false, reason: '没有这条教训' };
    lesson.status = 'rejected';
    lesson.rejectedAt = timeOf(this.now());
    lesson.rejectedBy = String(by || 'manual');
    lesson.rejectReason = String(reason || '').slice(0, 200);
    this.#write(data);
    return { ok: true };
  }

  /** 撤回：人设改过 / 情况变了，正式教训也能收回（personagent 的 retract）。 */
  retract(id, { reason = '', by = 'manual' } = {}) {
    const target = String(id || '');
    const data = this.#read();
    const lesson = data.lessons.find((x) => x.id === target);
    if (!lesson) return { ok: false, reason: '没有这条教训' };
    lesson.status = 'retracted';
    lesson.retractedAt = timeOf(this.now());
    lesson.retractReason = String(reason || '').slice(0, 200);
    lesson.retractedBy = String(by || 'manual');
    this.#write(data);
    return { ok: true };
  }

  stats() {
    const all = this.#read().lessons;
    const by = {};
    for (const x of all) by[x.status] = (by[x.status] || 0) + 1;
    return { total: all.length, byStatus: by };
  }
}

// ── 注入 ────────────────────────────────────────────────────────────────
//
// 教训攒够了、也批过了，还得**真的进人格** —— 否则这条路只是记账。
// 三条纪律（和 memes.js / expression-learner.js 同源）：
//   ① 只认 status='promoted'。pending 是候选，不进提示词；
//   ② **只在它被攒出来的那个会话里生效**（跨群不合并）。在 A 群说的黑话拿到
//      B 群当规矩就是张冠李戴 —— scope 的意义就在这里，注入时不能破例；
//   ③ 人设改过就不认旧教训（personaVersion 不等就跳过），旧证据不该批新人格。
//
// 没有内容时返回空串 —— 空串不占预算，和 affinity / memberProfile 一致。

/** 段头。单独导出，测试与文档引用同一份文案。 */
export const LESSONS_HEADER = '【在这个群里试出来的】';

/**
 * 把已经晋升的教训渲染成一段提示词。
 *
 * @param {object} book PromotionBook（或任何提供 list({status}) 的对象）
 * @param {object} [opts]
 * @param {string} [opts.chatKey] 当前会话键（带身份后缀也行，内部按物理键比）
 * @param {number} [opts.now]
 * @param {number} [opts.limit] 最多几条（多了提示词就变训话）
 * @param {boolean} [opts.enabled]
 * @param {string} [opts.personaVersion] 给了就要求教训的人设版本一致
 * @param {number} [opts.maxChars] >0 时整段截断（保留段头）
 * @returns {string} 空串 = 整段不出现
 */
export function formatLessonsForPrompt(book, {
  chatKey = '', now = Date.now(), limit = 3, enabled = true, personaVersion = '', maxChars = 0
} = {}) {
  if (enabled === false) return '';
  if (!book || typeof book.list !== 'function') return '';
  const key = baseChatKeyOf(chatKey);
  if (!key) return '';
  const t = timeOf(now);
  let rows = [];
  try {
    rows = book.list({ status: 'promoted' });
  } catch {
    return '';
  }
  const scored = [];
  for (const x of Array.isArray(rows) ? rows : []) {
    if (!x || !x.text) continue;
    const f = scopeFields(x.scope);
    if (baseChatKeyOf(f.chatKey) !== key) continue;
    if (personaVersion && f.personaVersion && f.personaVersion !== String(personaVersion)) continue;
    const counts = judgePromotion(x, { now: t }).counts;
    // 窗口内一条证据都不剩 = 这条已经过期（人是会变的）。
    if (!counts.events) continue;
    scored.push({ text: String(x.text).trim(), events: counts.events, strong: counts.strong });
  }
  scored.sort((a, b) => (b.strong - a.strong) || (b.events - a.events));
  const picked = scored.slice(0, Math.max(1, Number(limit) || 3));
  if (!picked.length) return '';
  const lines = picked.map((x) => '- ' + x.text);
  let out = LESSONS_HEADER + '\n' + lines.join('\n')
    + '\n（这些是从真实反馈里攒出来的，不是新规矩：当提醒用，别背出来，也别解释你为什么知道。）';
  const cap = Number(maxChars) || 0;
  if (cap > 0 && out.length > cap) {
    // 截断也留着段头与尾注 —— 半句话的教训比没有更糟。
    const tail = '\n（……）';
    out = out.slice(0, Math.max(0, cap - tail.length)) + tail;
  }
  return out;
}

/** 进程内单例。 */
let singleton = null;
export function getPromotionBook() {
  if (!singleton) singleton = new PromotionBook();
  return singleton;
}
