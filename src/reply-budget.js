// 回复率闭环 —— 把「这个群一小时该回几条」当成**控制目标**，而不是一个常数概率。
//
// ── 为什么需要它（2026-11-03 对标 MaiBot maisaka/turn_trigger/dynamic_gate.py）──
// 现在 gate.probability 是一个写死的 0.05：200 人的热群和 3 个人的死群用的是同一个数。
// 后果不是「话太少」或「话太多」本身，而是**两个方向同时错**：
//   · 热群：消息一多，扔骰子的次数就多，它被动变成话痨；
//   · 冷群：一天只来两句，0.05 等于永远不回。
// 而且这个错误是**结构性**的 —— 无论怎么调那一个数字，都不可能同时对两个群都对。
//
// 所以这里改成闭环：给每个会话一个「每小时目标回复数」，看窗口内实际回了多少，
// 反推此刻「该保留多少比例的主动回复机会」，再把这个比例换成一个概率阈值。
//
// ── 三条纪律（每一条都对着一个具体的翻车方式）──────────────────────────
// ① **只收紧、不放宽**。
//    一波消息刚涌进来时，窗口里的「预计回复数」先涨，「实际已回」还没跟上 ——
//    这时如果按 keepRatio 放宽，等这一波过去，收紧的额度却回不来了，
//    结果是回复量系统性偏高。MaiBot 把这条写在注释里，我们照抄。
// ② **强制轮先占额度**。@ / 私聊 / 点名这些「必回」不经过本模块，但它们**确实**要回复，
//    如果不先预扣，预算会把额度全分给主动回复，等于必回之外还想多说一轮。
//    一次强制轮按 FORCED_EXPECTED_REPLIES=0.91 折算（同样来自实测拟合）。
// ③ **样本不足就退回静态表**。
//    窗口里只有两三个批次时，分位数毫无意义（两点的中位数就是其中一条）。
//    不足 MIN_WINDOW_SAMPLES 条已评分批次时，用离线拟合的「保留比例 → 阈值」表插值。
//
// ── 和「模型自己决定不说」的关系 ───────────────────────────────────────
// 这一层只决定**要不要花钱进 ReAct**；进了以后到底说不说仍由模型/动作计划决定。
// 两道闸门必须分开：合成就变成一个概率低到没人查得动的怪物，分开才能各自归因。
// skip-log 里 REPLY_BUDGET 这一档就是「预算挡下的」，和「模型选择沉默」是两种终态。
//
// 纯函数：now / rng 全由入参给；状态落 data/reply-budget.json，读写走 json-store。
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { readJsonSafe, writeJsonAtomic } from './json-store.js';

const FILE = path.join(DATA_DIR, 'reply-budget.json');

/** 一次强制轮平均占掉多少条主动回复额度（MaiBot 实测拟合值）。 */
export const FORCED_EXPECTED_REPLIES = 0.91;

/** 窗口内已评分批次少于这个数 → 分位数不可信，退回静态表。 */
export const MIN_WINDOW_SAMPLES = 20;

/** 同一虚拟轮内到达的消息只计一次预计回复。 */
export const VIRTUAL_ROUND_SECONDS = 40;

/** 每个会话最多记多少个消息 id 用于去重（防内存无界）。 */
export const MAX_COUNTED_IDS = 2000;

/**
 * 静态表：保留比例 → 概率阈值。
 *
 * 抄 MaiBot `_STATIC_KEEP_RATIO_THRESHOLDS` 的离线拟合结果，而不是抄它的拟合过程 ——
 * 我们没有那批真实会话样本，重拟合只会得到一条过拟合自己的曲线。
 * 表**单调递减**：要保留的比例越高，敢用的阈值越低（阈值低 = 更容易放行）。
 */
export const STATIC_KEEP_RATIO_THRESHOLDS = Object.freeze([
  Object.freeze([0.0, 1.0]),
  Object.freeze([0.1, 0.605]),
  Object.freeze([0.2, 0.482]),
  Object.freeze([0.3, 0.430]),
  Object.freeze([0.4, 0.376]),
  Object.freeze([0.5, 0.336]),
  Object.freeze([0.6, 0.313]),
  Object.freeze([0.7, 0.290]),
  Object.freeze([0.8, 0.250]),
  Object.freeze([0.9, 0.206]),
  Object.freeze([1.0, 0.0])
]);

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function num(v, def, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
}

/**
 * 保留比例 → 概率阈值（线性插值）。
 *
 * 两端不是笔误：ratio=0 返回 1（阈值顶格 = 一个都不放），ratio=1 返回 0（一个都不挡）。
 */
export function staticThreshold(keepRatio) {
  const r = clamp01(keepRatio);
  const tbl = STATIC_KEEP_RATIO_THRESHOLDS;
  for (let i = 0; i < tbl.length; i += 1) {
    const [x, y] = tbl[i];
    if (r === x) return y;
    if (r < x) {
      if (i === 0) return y;
      const [px, py] = tbl[i - 1];
      const span = x - px;
      if (span <= 0) return y;
      return py + ((r - px) / span) * (y - py);
    }
  }
  return 0;
}

/**
 * 分位数（线性插值）。空数组返回 null —— 调用方据此判断「样本不够」。
 * 单独抽出来是为了能测：这里最容易写出 off-by-one。
 */
export function quantile(values, q) {
  const arr = (Array.isArray(values) ? values : [])
    // `null` / `''` 会被 Number() 悄悄变成 0 —— 那不是"样本是 0"，是"没有样本"。
    // 这里显式挡掉，否则一次脏数据就能把中位数拽到底。
    .filter((v) => v !== null && v !== undefined && v !== '')
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!arr.length) return null;
  const p = clamp01(q);
  if (arr.length === 1) return arr[0];
  const pos = p * (arr.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return arr[lo];
  return arr[lo] + (pos - lo) * (arr[hi] - arr[lo]);
}

/**
 * 窗口内预计会产生的回复条数。
 *
 * = 已记录但还没兑现的需求 + 强制轮折算；结果**永不小于 used** ——
 * 预测落后于现实是常态，但预测不该小于已经发生的事。
 */
export function estimateReplies({ demand = 0, forced = 0, used = 0 } = {}) {
  const d = Math.max(0, Number(demand) || 0);
  const f = Math.max(0, Number(forced) || 0);
  const u = Math.max(0, Number(used) || 0);
  return Math.max(u, d + f * FORCED_EXPECTED_REPLIES);
}

/**
 * 保留比例。
 *
 * target = 这个窗口允许回几条；forced = 期间已发生的强制轮数（它们先吃掉额度）；
 * expected = estimateReplies() 的结果。分母是「本来会说多少」，分子是「还剩多少额度」。
 */
export function keepRatioOf({ target = 0, forced = 0, expected = 0 } = {}) {
  const t = Math.max(0, Number(target) || 0);
  const reserve = Math.max(0, Number(forced) || 0) * FORCED_EXPECTED_REPLIES;
  const exp = Math.max(0, Number(expected) || 0);
  if (exp <= 0) return 1;            // 谁都不打算说话 → 不用收
  return clamp01((t - reserve) / exp);
}

export const FALLBACK_TARGET_PER_HOUR = 6;

/**
 * 单个会话的预算状态。
 *
 * 每个 chatKey 一份：
 *   windowStart  当前窗口起点
 *   used         本窗口已回复条数
 *   forced       本窗口强制轮数
 *   demand       本窗口记录到但还没兑现的主动需求
 *   scores       本窗口内每一次「已评分批次」的概率样本（用于取分位数）
 *   seenIds      已计入的 message id（防同一批消息被反复计数）
 *   demandSig    上一次计入需求的虚拟轮标记（40 秒去重）
 *   threshold    当前生效阈值（只降不升，见纪律①）
 */
export class ReplyBudget {
  /**
   * @param {object} opts
   * @param {number} [opts.windowSec]        滑窗长度（默认 3600 秒）
   * @param {number} [opts.perHourTarget]    每窗口目标回复数（默认 6）
   * @param {number} [opts.minWindowSamples] 分位数最小样本数（默认 20）
   * @param {number} [opts.virtualRoundSec]  虚拟轮长度（默认 40 秒）
   * @param {number} [opts.maxCountedIds]    去重 id 上限（默认 2000）
   * @param {() => number} [opts.now]        可注入时钟
   * @param {object} [opts.state]            从磁盘读回来的 toJSON()
   */
  constructor({
    windowSec = 3600,
    perHourTarget = FALLBACK_TARGET_PER_HOUR,
    minWindowSamples = MIN_WINDOW_SAMPLES,
    virtualRoundSec = VIRTUAL_ROUND_SECONDS,
    maxCountedIds = MAX_COUNTED_IDS,
    now = () => Date.now(),
    state = null
  } = {}) {
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.chats = new Map();
    this.configure({ windowSec, perHourTarget, minWindowSamples, virtualRoundSec, maxCountedIds });
    if (state && typeof state === 'object') this.#hydrate(state);
  }

  /** 运行期改参数（面板改了不必重启）。 */
  configure({ windowSec, perHourTarget, minWindowSamples, virtualRoundSec, maxCountedIds } = {}) {
    this.windowMs = Math.max(60000, (num(windowSec, 3600, 60, 86400)) * 1000);
    this.perHourTarget = num(perHourTarget, FALLBACK_TARGET_PER_HOUR, 0, 240);
    this.minWindowSamples = Math.max(1, Math.floor(num(minWindowSamples, MIN_WINDOW_SAMPLES, 1, 500)));
    this.virtualRoundMs = Math.max(1000, (num(virtualRoundSec, VIRTUAL_ROUND_SECONDS, 1, 3600)) * 1000);
    this.maxCountedIds = Math.max(10, Math.floor(num(maxCountedIds, MAX_COUNTED_IDS, 10, 20000)));
    return this;
  }

  #hydrate(state) {
    const chats = state.chats && typeof state.chats === 'object' ? state.chats : {};
    const now = this.now();
    for (const [key, v] of Object.entries(chats)) {
      const chatKey = String(key || '').trim();
      if (!chatKey) continue;
      const st = this.#blank(now);
      st.windowStart = Math.max(0, Number(v?.windowStart) || now);
      st.used = Math.max(0, Math.floor(Number(v?.used) || 0));
      st.forced = Math.max(0, Math.floor(Number(v?.forced) || 0));
      st.demand = Math.max(0, Number(v?.demand) || 0);
      st.scores = (Array.isArray(v?.scores) ? v.scores : [])
        .map((s) => Number(s))
        .filter((s) => Number.isFinite(s))
        .slice(-200);
      st.seenIds = (Array.isArray(v?.seenIds) ? v.seenIds : []).map(String).slice(-this.maxCountedIds);
      st.demandSig = String(v?.demandSig || '');
      st.threshold = clamp01(v?.threshold);
      // 过期窗口不要在重启后接着算：它只会让第一轮莫名其妙变哑
      if (now - st.windowStart > this.windowMs) Object.assign(st, this.#blank(now));
      this.chats.set(chatKey, st);
    }
  }

  #blank(now) {
    return {
      windowStart: now,
      used: 0,
      forced: 0,
      demand: 0,
      scores: [],
      seenIds: [],
      demandSig: '',
      threshold: 0
    };
  }

  /** 取状态；窗口过期就先滚动。**所有读写都从这里过**，避免出现半个旧窗口。 */
  #entry(chatKey) {
    const key = String(chatKey || '').trim();
    if (!key) return null;
    const now = this.now();
    let st = this.chats.get(key);
    if (!st) {
      st = this.#blank(now);
      this.chats.set(key, st);
      return st;
    }
    if (now - st.windowStart >= this.windowMs) {
      Object.assign(st, this.#blank(now));
    }
    return st;
  }

  /**
   * 记一次「有新消息进来，本可以主动回」。
   *
   * 同一虚拟轮（40 秒）里到达的多条消息只记一次 —— 否则一次刷屏会把预计数顶到天上，
   * 预算当场收紧成哑巴，等这批消息过后又慢慢放开，回复节奏变成「一顿一顿」。
   * 同一 message id 只记一次（重放 / 补偿队列会重复投递同一条）。
   *
   * @param {string} chatKey
   * @param {object} [opts]
   * @param {string[]} [opts.messageIds] 这批里的消息 id
   * @param {number} [opts.at] 到达时间（默认 now）
   * @returns {boolean} 是否真的计了新的需求（调用方据此决定要不要落盘）
   */
  recordDemand(chatKey, { messageIds = [], at } = {}) {
    const st = this.#entry(chatKey);
    if (!st) return false;
    const now = Number.isFinite(Number(at)) ? Number(at) : this.now();
    const ids = (Array.isArray(messageIds) ? messageIds : [messageIds])
      .map((v) => String(v ?? '').trim())
      .filter(Boolean);
    const fresh = ids.filter((id) => !st.seenIds.includes(id));
    if (ids.length && !fresh.length) return false;   // 全是老消息
    if (fresh.length) {
      st.seenIds.push(...fresh);
      if (st.seenIds.length > this.maxCountedIds) {
        st.seenIds.splice(0, st.seenIds.length - this.maxCountedIds);
      }
    }
    // 虚拟轮去重：40 秒内只算一次「本来要回」。
    //
    // 签名**只取时间片**，不掺消息 id —— 掺了 id 就等于「每条新消息都算一轮」，
    // 而刷屏恰恰是「很多条新消息同时到」，那正是要合并掉的情况（这个坑踩过一次）。
    // 同一批消息重复投递由上面的 seenIds 挡，两件事分工不同。
    const roundKey = `r${Math.floor(now / this.virtualRoundMs)}`;
    if (st.demandSig === roundKey) return false;
    st.demandSig = roundKey;
    st.demand += 1;
    return true;
  }

  /** 记一次强制轮（@ / 私聊 / 点名）。它们不吃阈值，但**要占额度**。 */
  recordForced(chatKey) {
    const st = this.#entry(chatKey);
    if (!st) return false;
    st.forced += 1;
    return true;
  }

  /** 记一次真的回了（主动或强制都算，都消耗额度）。 */
  recordReply(chatKey) {
    const st = this.#entry(chatKey);
    if (!st) return false;
    st.used += 1;
    // 兑现一次需求就减一次。
    //
    // 这里**不能拿 demand 和 used 比**：一次回复同时让 used+1，两边一起动，
    // 「demand > used」会当场变成假，需求永远挂着不减 —— 下一轮预计数偏高、
    // 阈值被无理由压住，机器人越聊越哑（这个坑踩过一次，test 第 9 组锁的就是它）。
    if (st.demand > 0) st.demand = Math.max(0, st.demand - 1);
    return true;
  }

  /**
   * 记一次「已评分批次」的概率样本。
   *
   * 样本来自闸门已经算出 p 的那些批次 —— 这是本模块唯一需要外部喂的原料。
   * 只在真正判过（不是 dry-run、不是 gate-off）时喂，否则样本全是同一个数。
   */
  recordScore(chatKey, p) {
    const st = this.#entry(chatKey);
    if (!st) return false;
    const v = Number(p);
    if (!Number.isFinite(v)) return false;
    st.scores.push(clamp01(v));
    if (st.scores.length > 200) st.scores.splice(0, st.scores.length - 200);
    return true;
  }

  /**
   * 当前窗口的判据快照（给日志/面板看，也是 allow() 的内部计算）。
   */
  describe(chatKey) {
    const st = this.#entry(chatKey);
    if (!st) {
      return { keepRatio: 1, threshold: 0, expected: 0, target: this.perHourTarget, used: 0, forced: 0, samples: 0, source: 'none' };
    }
    const expected = estimateReplies({ demand: st.demand, forced: st.forced, used: st.used });
    const keepRatio = keepRatioOf({ target: this.perHourTarget, forced: st.forced, expected });
    const samples = st.scores.length;
    let want = staticThreshold(keepRatio);
    let source = 'static';
    if (samples >= this.minWindowSamples) {
      // 分位数：保留比例越低 → 阈值越高。q = keepRatio（保留 30% 就取 70 分位）。
      const q = quantile(st.scores, keepRatio);
      if (q != null) {
        want = clamp01(q);
        source = 'quantile';
      }
    }
    // 纪律①：只收紧。memory 里的 threshold 是本窗口出现过的最小值 ——
    // 一旦收紧就不许再松开，等窗口滚动（#entry 里 Object.assign 重置）才归零。
    const threshold = Math.max(st.threshold, want);
    st.threshold = threshold;
    return {
      keepRatio,
      threshold,
      expected,
      target: this.perHourTarget,
      used: st.used,
      forced: st.forced,
      demand: st.demand,
      samples,
      source
    };
  }

  /**
   * 这一批要不要放行。
   *
   * @param {string} chatKey
   * @param {object} args
   * @param {number} args.p 闸门算出来的原始概率（0..1）
   * @param {() => number} [args.rng]
   * @returns {{allow:boolean, p:number, threshold:number, keepRatio:number, detail:string}}
   */
  allow(chatKey, { p = 1, rng = Math.random } = {}) {
    const info = this.describe(chatKey);
    const prob = clamp01(p);
    const r = Number(rng());
    const roll = Number.isFinite(r) ? clamp01(r) : 0.5;
    // **严格大于**：阈值 1.0 是「额度已耗尽」的硬闸，prob=1 也不许过；
    // 阈值 0.0 时 p=0 也不许过（p=0 本来就等于「结构上不该说」）。
    const allow = prob > info.threshold && roll < prob;
    const detail = `概率=${prob.toFixed(2)} 阈值=${info.threshold.toFixed(2)} 保留比例=${info.keepRatio.toFixed(2)} `
      + `预计=${info.expected.toFixed(1)} 目标=${Number(info.target).toFixed(1)} 已回=${info.used} `
      + `强制=${info.forced} 样本=${info.samples}(${info.source})`;
    return { allow, p: prob, threshold: info.threshold, keepRatio: info.keepRatio, detail };
  }

  /** 快照（控制台/排查用）。 */
  snapshot() {
    const now = this.now();
    const out = [];
    for (const [chatKey, st] of this.chats) {
      if (now - st.windowStart >= this.windowMs) continue;   // 过期的不报
      if (!st.used && !st.forced && !st.demand && !st.scores.length) continue;
      out.push({
        chatKey,
        used: st.used,
        forced: st.forced,
        demand: st.demand,
        samples: st.scores.length,
        threshold: st.threshold,
        windowAgeMs: Math.max(0, now - st.windowStart)
      });
    }
    return out;
  }

  /** 落盘形状。过期的会话不写（省磁盘，也避免重启后读到一堆死窗口）。 */
  toJSON() {
    const now = this.now();
    const chats = {};
    for (const [k, st] of this.chats) {
      if (now - st.windowStart >= this.windowMs) continue;
      if (!st.used && !st.forced && !st.demand && !st.scores.length) continue;
      chats[k] = {
        windowStart: st.windowStart,
        used: st.used,
        forced: st.forced,
        demand: st.demand,
        scores: st.scores,
        seenIds: st.seenIds,
        demandSig: st.demandSig,
        threshold: st.threshold
      };
    }
    return { chats, updatedAt: now };
  }
}

// ── 落盘：和 proactive-backoff 一样，失败绝不影响主流程 ──────────────────

let singleton = null;

/**
 * 取全局实例（首次调用时从磁盘读）。
 * @param {object} [cfg] config.gate.replyBudget 段；每次调用都应用，改参数不必重启
 */
export function getReplyBudget(cfg = {}) {
  if (!singleton) {
    singleton = new ReplyBudget({
      windowSec: cfg.windowSec,
      perHourTarget: cfg.perHourTarget,
      minWindowSamples: cfg.minWindowSamples,
      virtualRoundSec: cfg.virtualRoundSec,
      maxCountedIds: cfg.maxCountedIds,
      state: readJsonSafe(FILE, null)
    });
  } else {
    singleton.configure({
      windowSec: cfg.windowSec,
      perHourTarget: cfg.perHourTarget,
      minWindowSamples: cfg.minWindowSamples,
      virtualRoundSec: cfg.virtualRoundSec,
      maxCountedIds: cfg.maxCountedIds
    });
  }
  return singleton;
}

/** 落盘（记录之后调；失败只警告，不抛）。 */
export function saveReplyBudget(inst = singleton) {
  if (!inst) return false;
  try {
    writeJsonAtomic(FILE, inst.toJSON());
    return true;
  } catch (error) {
    console.warn('[reply-budget] 落盘失败（不影响主流程）：', error?.message ?? error);
    return false;
  }
}

/** 测试用：丢掉全局实例。 */
export function resetReplyBudgetForTest() {
  singleton = null;
}
