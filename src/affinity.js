// 好感度（affinity）—— "这个人现在跟你多近"，一个数，跨群，会淡。
//
// ── 为什么要有这一层 ────────────────────────────────────────────────────
// 现在"关系"是一段自然语言（memory-facts 的 kind='relation'，clip 80 字，
// 同 scope 覆盖式），它回答的是"我知道他什么事"，回答不了"我更想搭理谁"。
// 结果是：一个天天一起玩的人和一个月没出现的人，在它眼里优先级完全一样 ——
// 因为没有任何东西在给"远近"打分。
//
// ── 不抄 MumuBot 的那一版（它自己删了）──────────────────────────────────
// MumuBot 的 updateMemberIntimacy 是一个纯模型工具：模型觉得该加分就调一次，
// 每次 ±0.15，[-1,1]，10 档中文名。它在 CHANGELOG 里被整块删掉了
// （"移除 updateMemberIntimacy / 成员好感度后台展示 / 相关衰减字段"）。
// 删的理由很好猜：**纯工具驱动的数字必然失控** —— 遇到话多的人天天加分，
// 一个礼拜全群顶格，然后这个数字不再区分任何人，只剩下提示词里的噪音。
//
// 所以这里分两条腿走，各自的量级差一个数量级：
//   · local    日常信号（他主动找我 / 他连着怼我）—— 每次 ±0.02，**封顶 ±0.35**。
//              能靠相处攒到"挺熟"，但到不了"自己人"。
//   · explicit 模型显式记的一笔（真帮过忙 / 真闹过别扭）—— 每次 ±0.15，无封顶。
//              要走到极端，必须有"确实发生过的事"。
// 两条腿衰减速度也不一样：日常感觉 7 天半衰（不联系就慢慢淡），
// 真发生过的事 30 天半衰（记仇也记恩，但都会淡）。
//
// ── 三条纪律 ────────────────────────────────────────────────────────────
// ① **数字永远不进提示词**。和 mood.arousalOf 一样：数值只做行为调制，
//    提示词里只出现"挺熟""有点生分"这种定性说法。给模型看 0.63 只会得到表演。
// ② **只按说话的那个人记账**。拿不到 speakerId 就不记 —— 宁可不记，
//    也不能把 A 的好感记到 B 头上（member-profile 同款纪律）。
// ③ **衰减朝向 0，不是朝向"普通"**。0 就是"说不上熟"。
//    讨厌也会淡，这很重要：一个记仇记一年的机器人不像人，像个记分牌。
//
// 纯函数 + 一个单例 Store；状态落 data/affinity.json，读写走 json-store。
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { readJsonSafe } from './json-store.js';
import { writeJsonAtomic } from './atomic-write.js';

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  /** 显式那笔的半衰期（天）：真发生过的事记得久。 */
  halfLifeDays: 30,
  /** 日常信号那笔的半衰期（天）：不联系就慢慢淡。 */
  localHalfLifeDays: 7,
  /** 单次显式调整的硬上限（和 MumuBot 的 strong_positive 同量级）。 */
  maxStep: 0.15,
  /** 一天最多记几笔显式的（防模型把它当按钮按）。 */
  dailyCap: 6,
  /** 日常信号那笔的封顶。 */
  localCap: 0.35,
  /** 日常信号单次步长。 */
  localStep: 0.02,
  /** 绝对值低于这个就直接归零（不然会剩一堆 0.003 的浮点尾巴）。 */
  dropBelow: 0.02,
  /** 低于这个就不注入提示词（不占预算）。 */
  minShow: 0.25,
  /** 变化流水最多留几条。 */
  logMax: 8
});

/** 模型可以显式记的那几种（枚举，不给自由数字）。 */
export const AFFINITY_DELTAS = Object.freeze({
  strong_positive: 0.15,
  positive: 0.05,
  negative: -0.05,
  strong_negative: -0.15
});

function num(v, def, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
}

function round3(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000) / 1000;
}

export function clampScore(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(-1, round3(n)));
}

/**
 * 十档。分界线不用等距 —— 人对"近"的感知在 0 附近最敏感，
 * 越往上越钝（0.5 和 0.7 的差别比 0.1 和 0.3 小得多）。
 */
export const LEVELS = Object.freeze([
  Object.freeze({
    max: -0.60,
    label: '有芥蒂',
    line: '你跟他之间有点过节，说话会短、会绕开他，但不当众翻旧账。',
    rule: '别主动找话，也别在他说话时抢着接。'
  }),
  Object.freeze({
    max: -0.30,
    label: '有点别扭',
    line: '你跟他不太对付，语气会淡一点、少给台阶。',
    rule: '不要装作很熟，也不要阴阳怪气地报复。'
  }),
  Object.freeze({
    max: -0.10,
    label: '生分',
    line: '你跟他不太熟，说话偏客气。',
    rule: '别开玩笑过头，别打听私事。'
  }),
  Object.freeze({
    max: 0.10,
    label: '说不上熟',
    line: '你跟他就是普通群友，正常说话就好。',
    rule: ''
  }),
  Object.freeze({
    max: 0.30,
    label: '平常',
    line: '你跟他聊过几次，属于能正常接话的关系。',
    rule: ''
  }),
  Object.freeze({
    max: 0.50,
    label: '聊得来',
    line: '你跟他聊得还行，可以主动接他的话。',
    rule: ''
  }),
  Object.freeze({
    max: 0.70,
    label: '挺熟',
    line: '你跟他挺熟，说话不用太客气，可以损他两句。',
    rule: '熟归熟，别替他做主、别翻他旧账。'
  }),
  Object.freeze({
    max: 0.85,
    label: '亲近',
    line: '你跟他挺亲近，会主动找他、会替他说话。',
    rule: '别黏，也别把"我们很熟"挂在嘴上。'
  }),
  Object.freeze({
    max: 0.95,
    label: '要好',
    line: '你拿他当自己人，说话最随意，也最护着他。',
    rule: '自己人不是特权，别帮他压别人。'
  }),
  Object.freeze({
    max: Infinity,
    label: '自己人',
    line: '他是你最熟的那一档人，没什么客套。',
    rule: '再熟也别失礼，别拿他的私事当谈资。'
  })
]);

/** 分数 → 档位下标（0..9）。 */
export function levelOf(score) {
  const s = clampScore(score);
  for (let i = 0; i < LEVELS.length; i += 1) {
    if (s <= LEVELS[i].max) return i;
  }
  return LEVELS.length - 1;
}

/** 分数 → 档位描述（label / line / rule）。 */
export function describeLevel(score) {
  const i = levelOf(score);
  return { index: i, label: LEVELS[i].label, line: LEVELS[i].line, rule: LEVELS[i].rule };
}

/** 指数衰减。半衰期语义：过了一个半衰期剩一半。 */
export function decayValue(value, ageMs, halfLifeMs) {
  const v = Number(value) || 0;
  if (!v) return 0;
  const age = Math.max(0, Number(ageMs) || 0);
  const hl = Math.max(60000, Number(halfLifeMs) || 60000);
  return v * Math.pow(0.5, age / hl);
}

/** 把一段值衰减到 now，绝对值小于 dropBelow 直接归零。 */
export function decayField(value, updatedAt, now, halfLifeMs, dropBelow = DEFAULT_SETTINGS.dropBelow) {
  const v = decayValue(value, now - (Number(updatedAt) || 0), halfLifeMs);
  return Math.abs(v) < dropBelow ? 0 : round3(v);
}

/** 两条腿合起来的分（只做一次 clamp）。 */
export function scoreOf(rec, settings = DEFAULT_SETTINGS, now = Date.now()) {
  const s = mergeSettings(settings);
  const updatedAt = Number(rec?.updatedAt) || 0;
  const explicit = decayField(rec?.explicit, updatedAt, now, s.halfLifeDays * 86400000, s.dropBelow);
  const local = decayField(rec?.local, updatedAt, now, s.localHalfLifeDays * 86400000, s.dropBelow);
  return clampScore(explicit + local);
}

function mergeSettings(settings) {
  const s = { ...DEFAULT_SETTINGS, ...(settings && typeof settings === 'object' ? settings : {}) };
  s.halfLifeDays = num(s.halfLifeDays, DEFAULT_SETTINGS.halfLifeDays, 0.5, 3650);
  s.localHalfLifeDays = num(s.localHalfLifeDays, DEFAULT_SETTINGS.localHalfLifeDays, 0.5, 3650);
  s.maxStep = num(s.maxStep, DEFAULT_SETTINGS.maxStep, 0.01, 1);
  s.dailyCap = Math.floor(num(s.dailyCap, DEFAULT_SETTINGS.dailyCap, 0, 100));
  s.localCap = num(s.localCap, DEFAULT_SETTINGS.localCap, 0, 1);
  s.localStep = num(s.localStep, DEFAULT_SETTINGS.localStep, 0.001, 0.5);
  s.dropBelow = num(s.dropBelow, DEFAULT_SETTINGS.dropBelow, 0, 0.5);
  s.minShow = num(s.minShow, DEFAULT_SETTINGS.minShow, 0, 1);
  s.logMax = Math.floor(num(s.logMax, DEFAULT_SETTINGS.logMax, 0, 100));
  return s;
}

/** 空记录。samples 是"被观察过多少轮"，只用于展示，不参与打分。 */
export function blankRecord(qq) {
  return {
    qq: String(qq || ''),
    explicit: 0,
    local: 0,
    samples: 0,
    lastCause: '',
    lastAt: 0,
    updatedAt: 0,
    log: []
  };
}

/**
 * 日常信号 → 一小笔 local 增量。
 *
 * 只认**没有歧义**的信号。像"他说了'厉害'"这种事不认 ——
 * 那可能是夸别人，把这种算成对自己的好感，最后会得到一个自恋的机器人。
 *
 * @param {object} sig
 * @param {number} [sig.hisCount]      这一批他发了几条
 * @param {boolean} [sig.towardMe]     这一批里有 @ / 引用 / 叫名字
 * @param {number} [sig.hostile]       这一批里的敌意条数
 * @param {number} [sig.lowMoodLevel]  他的低落程度（0 无 / 1 弱 / 2 强）
 * @returns {{delta:number, cause:string}}
 */
export function localDelta(sig = {}) {
  const step = DEFAULT_SETTINGS.localStep;
  const hostile = Math.max(0, Number(sig.hostile) || 0);
  const hisCount = Math.max(0, Number(sig.hisCount) || 0);
  const towardMe = sig.towardMe === true;
  const lowMood = Math.max(0, Number(sig.lowMoodLevel) || 0);
  // 被怼优先：挨骂的时候不该因为"他还说了好几条"被抵消掉。
  if (hostile >= 2) return { delta: -step * 3, cause: '连着几句都不客气' };
  if (hostile >= 1) return { delta: -step * 1.5, cause: '说话有点冲' };
  if (towardMe && hisCount >= 2) return { delta: step, cause: '连着几条都在找我' };
  if (towardMe) return { delta: step * 0.5, cause: '主动跟我说话' };
  if (lowMood >= 2 && hisCount >= 1) return { delta: step * 0.5, cause: '状态不好还在这儿说' };
  return { delta: 0, cause: '' };
}

/**
 * 行为调制（**不进提示词**，只喂给 action-planner / gesture / rhythm）。
 *
 * 这一层才是"好感度"真正起作用的地方：熟了话多、敢损、回得快；
 * 生分了话少、不发梗图、回得慢。提示词里那句话只是让人设自洽。
 */
export function behaviorOf(score) {
  const s = clampScore(score);
  if (s <= -0.3) {
    return { bubbleDelta: -1, stickerBias: -1, delayMul: 1.2, pokeBias: -1, teaseOk: false, tag: 'cold' };
  }
  if (s <= -0.1) {
    return { bubbleDelta: -1, stickerBias: -0.5, delayMul: 1.1, pokeBias: -0.5, teaseOk: false, tag: 'distant' };
  }
  if (s < 0.3) {
    return { bubbleDelta: 0, stickerBias: 0, delayMul: 1, pokeBias: 0, teaseOk: false, tag: 'plain' };
  }
  if (s < 0.7) {
    return { bubbleDelta: 0, stickerBias: 0.5, delayMul: 0.95, pokeBias: 0.5, teaseOk: true, tag: 'warm' };
  }
  return { bubbleDelta: 1, stickerBias: 1, delayMul: 0.9, pokeBias: 1, teaseOk: true, tag: 'close' };
}

/**
 * 提示词段。**不给数字**，只在跨过 minShow 时给一句定性说法。
 * 低于门槛返回空串 —— 空串在 buildUserBundle 里就是不占预算。
 */
export function formatAffinityForPrompt(rec, { settings = DEFAULT_SETTINGS, now = Date.now() } = {}) {
  const s = mergeSettings(settings);
  if (s.enabled === false) return '';
  if (!rec || !rec.qq) return '';
  const score = scoreOf(rec, s, now);
  if (Math.abs(score) < s.minShow) return '';
  const lv = describeLevel(score);
  const head = score > 0 ? '【你跟他】' : '【你跟他】';
  const tail = lv.rule ? '（' + lv.rule + '）' : '';
  return head + lv.line + tail;
}

/** 一行的面板摘要（给 diag / 控制台，不进提示词）。 */
export function describeAffinity(rec, { settings = DEFAULT_SETTINGS, now = Date.now() } = {}) {
  const s = mergeSettings(settings);
  const score = scoreOf(rec, s, now);
  const lv = describeLevel(score);
  return {
    qq: String(rec?.qq || ''),
    score: round3(score),
    level: lv.label,
    index: lv.index,
    explicit: round3(decayField(rec?.explicit, rec?.updatedAt, now, s.halfLifeDays * 86400000, s.dropBelow)),
    local: round3(decayField(rec?.local, rec?.updatedAt, now, s.localHalfLifeDays * 86400000, s.dropBelow)),
    samples: Math.max(0, Number(rec?.samples) || 0),
    lastCause: String(rec?.lastCause || '')
  };
}

function normalizeRecord(raw, qq) {
  const base = blankRecord(qq);
  if (!raw || typeof raw !== 'object') return base;
  base.explicit = clampScore(raw.explicit);
  base.local = clampScore(raw.local);
  base.samples = Math.max(0, Math.floor(Number(raw.samples) || 0));
  base.lastCause = String(raw.lastCause || '').slice(0, 60);
  base.lastAt = Math.max(0, Number(raw.lastAt) || 0);
  base.updatedAt = Math.max(0, Number(raw.updatedAt) || 0);
  base.log = (Array.isArray(raw.log) ? raw.log : [])
    .filter((x) => x && typeof x === 'object')
    .slice(-DEFAULT_SETTINGS.logMax)
    .map((x) => ({
      delta: round3(Number(x.delta) || 0),
      before: round3(Number(x.before) || 0),
      after: round3(Number(x.after) || 0),
      cause: String(x.cause || '').slice(0, 60),
      at: Math.max(0, Number(x.at) || 0)
    }));
  return base;
}

export class AffinityStore {
  constructor(file = path.join(DATA_DIR, 'affinity.json'), settings = {}) {
    this.file = file;
    this.settings = mergeSettings(settings);
    this.cache = null;
  }

  #load() {
    if (this.cache) return this.cache;
    // 坏文件隔离留档后当空状态（json-store 的通用纪律），不静默清零。
    const raw = readJsonSafe(this.file, null, { tag: 'affinity' });
    const people = raw && typeof raw === 'object' && raw.people && typeof raw.people === 'object'
      ? raw.people
      : {};
    this.cache = { people, updatedAt: Number(raw?.updatedAt) || 0 };
    return this.cache;
  }

  #save() {
    try {
      writeJsonAtomic(this.file, this.toJSON(), { pretty: 2 });
    } catch (error) {
      // 落盘失败不影响本轮对话 —— 下轮重新算也一样。
      console.warn('[affinity] 落盘失败（不影响主流程）：', error?.message ?? error);
    }
  }

  /** 运行期改配置（面板改了不必重启）。 */
  configure(settings = {}) {
    this.settings = mergeSettings({ ...this.settings, ...(settings || {}) });
    return this;
  }

  /** 读一个人（已衰减；不落盘）。没有记录返回空记录。 */
  get(qq, now = Date.now()) {
    const key = String(qq || '').trim();
    if (!key) return blankRecord('');
    const all = this.#load();
    const rec = normalizeRecord(all.people[key], key);
    rec.score = scoreOf(rec, this.settings, now);
    rec.level = describeLevel(rec.score).label;
    return rec;
  }

  /** 今天已经记了几笔（显式的 + 日常的都算，防止天天刷）。 */
  #todayCount(rec, now) {
    const since = now - 86400000;
    return (rec.log || []).filter((x) => Number(x.at) >= since).length;
  }

  /**
   * 记一笔。
   *
   * @param {string} qq
   * @param {object} args
   * @param {number} args.delta        变化量（显式：会被 maxStep 夹住；日常：会被 localStep/localCap 夹住）
   * @param {string} [args.cause]      为什么（会进流水，也会显示在面板上）
   * @param {'explicit'|'local'} [args.source] 哪条腿（默认 explicit）
   * @param {boolean} [args.dryRun]    只算不写（测试/演练用）
   * @param {number} [args.now]
   * @param {boolean} [args.countSample] 是否算一次"观察到了"（默认 true）
   * @returns {{ok:boolean, reason?:string, changed?:boolean, before?:number, after?:number, state?:object}}
   */
  observe(qq, { delta = 0, cause = '', source = 'explicit', dryRun = false, now = Date.now(), countSample = true } = {}) {
    const s = this.settings;
    if (s.enabled === false) return { ok: false, reason: '好感度这一层关着' };
    const key = String(qq || '').trim();
    if (!key) return { ok: false, reason: '拿不到这个人的 QQ，记不了（宁可不记，不记错人）' };
    const all = this.#load();
    const rec = normalizeRecord(all.people[key], key);
    const before = scoreOf(rec, s, now);
    const isLocal = source === 'local';
    const stepCap = isLocal ? s.localStep * 3 : s.maxStep;
    let d = Number(delta) || 0;
    if (Math.abs(d) > stepCap) d = Math.sign(d) * stepCap;
    if (!d) return { ok: false, reason: '变化量是 0，没什么可记的' };

    if (isLocal) {
      // 日常封顶：相处能攒到"挺熟"，到不了"自己人"。
      const lv = decayField(rec.local, rec.updatedAt, now, s.localHalfLifeDays * 86400000, 0);
      if (d > 0 && lv >= s.localCap) return { ok: false, reason: '日常相处的分量到顶了', changed: false, before, after: before };
      if (d < 0 && lv <= -s.localCap) return { ok: false, reason: '日常相处的分量到底了', changed: false, before, after: before };
    } else {
      const used = this.#todayCount(rec, now);
      if (used >= s.dailyCap) {
        return { ok: false, reason: '今天关于他的变化已经记了 ' + used + ' 笔，够多了' };
      }
    }

    // 先衰减到此刻，再叠加 —— 否则攒了半年的旧分会被当成新分。
    rec.explicit = decayField(rec.explicit, rec.updatedAt, now, s.halfLifeDays * 86400000, s.dropBelow);
    rec.local = decayField(rec.local, rec.updatedAt, now, s.localHalfLifeDays * 86400000, s.dropBelow);
    if (isLocal) {
      // 加上去之后再夹一次：只在上限判断那里挡是不够的 ——
      // 0.34 还没到顶，+0.06 就冲到 0.40 了（"差最后一点"正好是最容易越界的情形）。
      rec.local = Math.min(s.localCap, Math.max(-s.localCap, round3(rec.local + d)));
    } else {
      rec.explicit = clampScore(rec.explicit + d);
    }
    // ⚠️ 必须先落时间戳再算分：scoreOf 用 updatedAt 做衰减基准，
    // 拿旧时间戳去算新分，刚加上去的 0.15 会当场按"已经放了 60 年"衰减成 0
    // （updatedAt=0 的空白记录尤其明显：第一次记永远"没变化"，这个坑踩过一次）。
    rec.updatedAt = now;
    const after = scoreOf(rec, s, now);
    if (Math.abs(after - before) < 0.005) {
      return { ok: false, reason: '跟他也就到这儿了，再记也不会更近', changed: false, before, after: before };
    }

    rec.updatedAt = now;
    rec.lastAt = now;
    rec.lastCause = String(cause || '').slice(0, 60);
    if (countSample) rec.samples += 1;
    rec.log = [...(rec.log || []), {
      delta: round3(after - before),
      before: round3(before),
      after: round3(after),
      cause: rec.lastCause,
      at: now
    }].slice(-s.logMax);

    if (!dryRun) {
      all.people[key] = rec;
      all.updatedAt = now;
      this.#save();
    }
    const state = { ...rec, score: after, level: describeLevel(after).label };
    return { ok: true, changed: true, before: round3(before), after: round3(after), state };
  }

  /** 直接写一个值（人工纠正用；不带流水以外的东西）。 */
  set(qq, score, { cause = '人工设定', now = Date.now() } = {}) {
    const key = String(qq || '').trim();
    if (!key) return { ok: false, reason: '没有 QQ' };
    const all = this.#load();
    const rec = normalizeRecord(all.people[key], key);
    const before = scoreOf(rec, this.settings, now);
    rec.explicit = clampScore(score);
    rec.local = 0;
    rec.updatedAt = now;
    rec.lastAt = now;
    rec.lastCause = String(cause).slice(0, 60);
    rec.log = [...(rec.log || []), {
      delta: round3(rec.explicit - before), before: round3(before), after: rec.explicit, cause: rec.lastCause, at: now
    }].slice(-this.settings.logMax);
    all.people[key] = rec;
    all.updatedAt = now;
    this.#save();
    return { ok: true, before: round3(before), after: rec.explicit };
  }

  /** 全部（按分数从高到低，给面板看）。 */
  list(now = Date.now()) {
    const all = this.#load();
    const out = [];
    for (const key of Object.keys(all.people)) {
      const rec = normalizeRecord(all.people[key], key);
      const info = describeAffinity(rec, { settings: this.settings, now });
      if (!info.samples && !info.score) continue;
      out.push(info);
    }
    out.sort((a, b) => b.score - a.score);
    return out;
  }

  reset(qq, now = Date.now()) {
    const all = this.#load();
    const key = String(qq || '').trim();
    if (!key) return false;
    delete all.people[key];
    all.updatedAt = now;
    this.#save();
    return true;
  }

  toJSON() {
    const all = this.#load();
    const people = {};
    for (const [key, raw] of Object.entries(all.people || {})) {
      const rec = normalizeRecord(raw, key);
      if (!rec.explicit && !rec.local && !rec.samples && !rec.log.length) continue;
      people[key] = rec;
    }
    return { people, updatedAt: all.updatedAt || 0 };
  }
}

// ── 全局单例：和 mood / vibe / reply-budget 一个套路 ──────────────────────
// 每次都把 config 段应用一遍（面板改了参数不必重启），落盘失败只警告不抛。

let singleton = null;

/**
 * @param {object} [cfg] config.affinity 段
 * @returns {AffinityStore}
 */
export function getAffinity(cfg = {}) {
  if (!singleton) {
    singleton = new AffinityStore(undefined, cfg);
  } else {
    singleton.configure(cfg);
  }
  return singleton;
}

/** 测试用：丢掉全局实例。 */
export function resetAffinityForTest() {
  singleton = null;
}
