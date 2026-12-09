// 随机回复几率（像人）—— 让「这一刻想不想说话」不是一个平稳的常数。
//
// ── 为什么需要它 ──────────────────────────────────────────────────────────
// 现在 gate.probability 是一个**平稳**的数：每条消息、每个时刻都用同一个基线，
// 每次掷骰子彼此独立。这在统计上叫泊松过程 —— 而真人的发言从来不是泊松的：
//   · 有时候连着聊半小时（兴致上来了），有时候整晚潜水（在看剧/在忙）；
//   · 上午在工位上回得慢，晚上窝在床上话很多；
//   · 刚说完一句，不会下一句又抢着开口（先等对方反应）；
//   · 憋了很久插不上嘴，下一次反而**更想**说一句。
// 独立同分布的掷骰子做不出前两条：它只会给出"均匀分散的稀疏回复"，
// 一眼就是机器在按定时器说话。真人聊天是**成簇**的（bursty，Barabási 那套）。
//
// 仓库里已有三层各管一件事，都不管"这一刻的兴致"：
//   reply-gate  —— 内容值不值得接（问句/多人/长度/寻址/分寸）
//   reply-budget—— 这个群一小时该回几条（总量闭环）
//   这里        —— **时间维度**上她此刻是"话多"还是"话少"
// 三层是乘起来的，所以这条只做乘数，不改任何既有判据的量级。
//
// ── 参照 ────────────────────────────────────────────────────────────────
// ① MaiBot 的 reply_probability + idle_backoff：概率不是常数，要随"最近有没有互动"浮动；
// ② Estrella 的 talk-pace：节奏要按小时/按人变，固定延迟是最大机器特征；
// ③ 本仓 reply-budget 的教训：**总量要能对账**，所以作息曲线在这里做均值归一
//    （平均乘数 = 1）—— 调曲线只改"什么时候说"，不改"一天说多少"。
//
// ── 四个乘数 ─────────────────────────────────────────────────────────────
// hour       作息曲线（24 档，均值归一）。深夜/上班时段低，午休与晚间高。
// drift      兴致漂移：有记忆的随机游走（本会话落盘）。回应 → 上涨，跳过 → 回落，
//            长时间没动静 → 向 1 衰减。这一项才是不像泊松的来源。
// refractory 刚说完话的短冷却：45 秒内被叫到会回，但不太会主动抢话。
// recover    连续跳过 N 次 → 缓慢回升，封顶 recoverMax。防"永远装死"。
//
// ── 纪律 ─────────────────────────────────────────────────────────────────
// ① 纯函数部分（hourFactor / humanMul / nextDrift）不碰磁盘、不取时间，
//    now / rng 全由入参给 → 每条判据都能直接断言。
// ② 落盘的部分（chanceOf / recordChance）失败只警告，绝不影响聊天主流程。
// ③ **缺省不参与**：reply-gate 只在调用方传了 `human` 时才乘这个系数，
//    不传的既有调用逐位一致（和 mood / recent 的接法同一个纪律）。
// ④ 只作用于概率路。@/私聊/点名/引用/关键词/连续对话在乘数之前就放行了 ——
//    有话必回的话不该被"她现在没兴致"压掉。
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { readJsonSafe, writeJsonAtomic } from './json-store.js';

const FILE = path.join(DATA_DIR, 'reply-chance.json');

/** 超过这么久没被碰过的会话状态直接丢掉（重启后翻出昨天的兴致没有意义）。 */
const STALE_MS = 12 * 60 * 60 * 1000;

/**
 * 默认作息曲线（本地小时 0–23）。
 * 数字不是实测拟合，是"人一天里什么时候闲"的常识刻度；用之前会做均值归一，
 * 所以只要相对形状对，绝对值随便调。
 */
export const HOUR_CURVE = Object.freeze([
  0.55, 0.45, 0.35, 0.30, 0.30, 0.35, // 0–5 凌晨：没睡的人在刷手机，但话少
  0.45, 0.65, 0.85, 0.95, 1.00, 0.95, // 6–11 早上：起床、通勤、上班
  1.15, 1.10, 0.85, 0.85, 0.90, 1.00, // 12–17 午休一小波，下午最忙
  1.15, 1.25, 1.30, 1.30, 1.20, 0.85  // 18–23 晚上是聊天高峰
]);

export const DEFAULTS = Object.freeze({
  enabled: true,
  // 兴致漂移：乘性随机游走，边界 [min, max]
  drift: Object.freeze({
    min: 0.55,
    max: 1.9,
    up: 0.09,          // 回了一句 → ×1.09
    down: 0.055,       // 跳过一批 → ×0.945
    noise: 0.045,      // 每次再叠 ±4.5% 的抖动（别让漂移走得整整齐齐）
    halfLifeMin: 90    // 这么久没动静 → 与 1 的差距衰减一半
  }),
  // 刚说完话的短冷却：这之内主动抢话的意愿打折（被叫到仍然是必回，不走这里）
  refractoryMs: 45000,
  refractoryFactor: 0.4,
  // 连续跳过的回温：每跳一次 +step，封顶 recoverMax
  recoverStep: 0.12,
  recoverMax: 2.0,
  // 总乘数边界：太低会把她永久压死，太高会让"偶尔"变成"几乎每次"
  minMul: 0.15,
  maxMul: 2.6
});

/**
 * 只有这些 reason 才算"走概率路"，才该记进兴致。
 *
 * 反过来说：私聊 / @ / 点名 / 引用自己 / 关键词 / 接话 / 拍一拍 都是**被叫到**，
 * 那是"必须说"不是"想不想说"。把它们记成 hit 会把 drift 一路顶到上限 ——
 * 表现就是"只要有人在群里叫她一次，接下来半小时她见谁都想插一句"。
 */
export const CHANCE_REASONS = Object.freeze([
  'probability',   // 掷中了，要开口
  'skipped',       // 掷空了
  'to-others',     // 这条在对别人说（寻址乘数压下去的）
  'score',         // score 模式：按分值放行
  'dry-run'        // 演练：不真说，但样本照攒（见 recordChanceOutcome 的 hit 口径）
]);

function num(v, def, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

const round3 = (n) => Math.round(n * 1000) / 1000;

/** 配置合并：只认对象，缺字段逐项回落（用户手改坏一个数字不该改变回不回复）。 */
export function chanceCfgOf(cfg = {}) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  return {
    enabled: c.enabled !== false,
    hourCurve: Array.isArray(c.hourCurve) ? c.hourCurve : HOUR_CURVE,
    drift: { ...DEFAULTS.drift, ...(c.drift && typeof c.drift === 'object' ? c.drift : {}) },
    refractoryMs: num(c.refractoryMs, DEFAULTS.refractoryMs, 0, 10 * 60 * 1000),
    refractoryFactor: clamp01(c.refractoryFactor === undefined ? DEFAULTS.refractoryFactor : c.refractoryFactor),
    recoverStep: num(c.recoverStep, DEFAULTS.recoverStep, 0, 1),
    recoverMax: num(c.recoverMax, DEFAULTS.recoverMax, 1, 5),
    minMul: num(c.minMul, DEFAULTS.minMul, 0, 1),
    maxMul: num(c.maxMul, DEFAULTS.maxMul, 1, 10)
  };
}

/** 24 档曲线收成合法数组（长度不足/写坏 → 回落默认）。 */
function curveOf(curve) {
  const list = Array.isArray(curve) ? curve : [];
  if (list.length !== 24) return HOUR_CURVE;
  const out = list.map((v) => num(v, 1, 0.05, 5));
  const mean = out.reduce((a, b) => a + b, 0) / 24;
  // 均值归一：曲线只决定"什么时候说"，不决定"一天说多少"。
  return mean > 0 ? out.map((v) => v / mean) : out;
}

/**
 * 作息乘数（已均值归一，24 档平均为 1）。
 * @param {number} hour 本地小时 0–23（允许 23.5 这种小数）
 * @param {number[]} [curve] config.gate.humanChance.hourCurve
 */
export function hourFactor(hour, curve = HOUR_CURVE) {
  const tbl = curveOf(curve);
  const h = Number(hour);
  if (!Number.isFinite(h)) return 1;
  const x = ((h % 24) + 24) % 24;
  const i = Math.floor(x) % 24;
  const j = (i + 1) % 24;
  const t = x - Math.floor(x);
  return round3(tbl[i] * (1 - t) + tbl[j] * t);
}

/**
 * 四个乘数合起来。
 *
 * @param {object} p
 * @param {number} [p.hour]       本地小时；缺省 = 不按作息调制
 * @param {number} [p.now]        当前时间
 * @param {number} [p.lastSelfAt] 自己在这个会话最后一次说话的时间（0 = 没说过）
 * @param {number} [p.drift]      当前兴致（1 = 中性）
 * @param {number} [p.skips]      连续跳过几批
 * @param {object} [cfg]          config.gate.humanChance
 * @returns {{mul:number, hourMul:number, driftMul:number, refractoryMul:number,
 *            recoverMul:number, clamped:boolean}}
 */
export function humanMul({ hour, now = Date.now(), lastSelfAt = 0, drift = 1, skips = 0 } = {}, cfg = {}) {
  const c = chanceCfgOf(cfg);
  const hourMul = hour === undefined || hour === null ? 1 : hourFactor(hour, c.hourCurve || undefined);
  const driftMul = num(drift, 1, c.drift.min, c.drift.max);
  const nowMs = Number(now) || 0;
  const lastSelf = Number(lastSelfAt) || 0;
  const agoMs = lastSelf > 0 && nowMs > 0 ? nowMs - lastSelf : Infinity;
  const refractoryMul = (c.refractoryMs > 0 && agoMs >= 0 && agoMs < c.refractoryMs)
    ? c.refractoryFactor
    : 1;
  const n = Math.max(0, Math.floor(Number(skips) || 0));
  const recoverMul = Math.min(c.recoverMax, 1 + n * c.recoverStep);
  const raw = hourMul * driftMul * refractoryMul * recoverMul;
  const mul = round3(Math.min(c.maxMul, Math.max(c.minMul, raw)));
  return {
    mul,
    hourMul: round3(hourMul),
    driftMul: round3(driftMul),
    refractoryMul: round3(refractoryMul),
    recoverMul: round3(recoverMul),
    clamped: mul !== round3(raw)
  };
}

/**
 * 兴致的一步（有记忆的随机游走）。
 *
 * 先按"多久没更新"向 1 衰减（隔了两小时还记着昨晚的兴致是荒谬的），
 * 再按这次是回应还是跳过加减，最后叠一点噪声。**同一个会话连续回应会越走越高**
 * ——这就是 burstiness 的来源，也是独立掷骰子永远做不出来的东西。
 *
 * @param {number} drift 上一刻的兴致
 * @param {object} p
 * @param {boolean} p.hit 这次是否开口
 * @param {number} [p.now]
 * @param {number} [p.updatedAt] 上次更新的时间
 * @param {() => number} [p.rng]
 * @param {object} [cfg] config.gate.humanChance
 */
export function nextDrift(drift, { hit = false, now = Date.now(), updatedAt = 0, rng = Math.random } = {}, cfg = {}) {
  const c = chanceCfgOf(cfg);
  const d = c.drift;
  let v = num(drift, 1, d.min, d.max);
  const nowMs = Number(now) || 0;
  const prevAt = Number(updatedAt) || 0;
  if (prevAt > 0 && nowMs > prevAt) {
    const halfLife = Math.max(1, num(d.halfLifeMin, 90, 1, 24 * 60));
    const decay = Math.pow(0.5, (nowMs - prevAt) / (halfLife * 60000));
    v = 1 + (v - 1) * decay;
  }
  v *= hit ? (1 + num(d.up, 0.09, 0, 1)) : (1 - num(d.down, 0.055, 0, 1));
  const noise = num(d.noise, 0.045, 0, 0.5);
  if (noise > 0) {
    const r = clamp01(rng());
    v *= 1 + (r * 2 - 1) * noise;
  }
  return round3(num(v, 1, d.min, d.max));
}

/** 日志里那一小截："此刻兴致×1.31（晚上×1.4·刚说过×0.4·憋了5次×1.6）" */
export function describeHuman(h) {
  if (!h || typeof h !== 'object') return '';
  const parts = [];
  if (h.hourMul !== undefined && h.hourMul !== 1) parts.push('作息×' + h.hourMul);
  if (h.driftMul !== undefined && h.driftMul !== 1) parts.push('兴致×' + h.driftMul);
  if (h.refractoryMul !== undefined && h.refractoryMul !== 1) parts.push('刚说过×' + h.refractoryMul);
  if (h.recoverMul !== undefined && h.recoverMul !== 1) parts.push('憋了×' + h.recoverMul);
  return parts.length ? `此刻×${h.mul}（${parts.join('·')}）` : `此刻×${h.mul}`;
}

// ── 落盘：每个会话一行，坏了当没有，写失败只警告（和 reply-budget 同一套纪律） ──

/** chatKey -> { drift, skips, hits, updatedAt } */
let state = null;

function load() {
  if (state) return state;
  state = {};
  const raw = readJsonSafe(FILE, null);
  const chats = raw && typeof raw === 'object' && raw.chats && typeof raw.chats === 'object' ? raw.chats : {};
  const now = Date.now();
  for (const [key, v] of Object.entries(chats)) {
    const k = String(key || '').trim();
    if (!k || !v || typeof v !== 'object') continue;
    const updatedAt = Number(v.updatedAt) || 0;
    if (updatedAt > 0 && now - updatedAt > STALE_MS) continue;
    state[k] = {
      drift: num(v.drift, 1, DEFAULTS.drift.min, DEFAULTS.drift.max),
      skips: Math.max(0, Math.floor(Number(v.skips) || 0)),
      hits: Math.max(0, Math.floor(Number(v.hits) || 0)),
      updatedAt
    };
  }
  return state;
}

/** 读一个会话此刻的兴致（没有就是中性 1 / 0 连跳）。 */
export function chanceOf(chatKey) {
  const s = load()[String(chatKey || '').trim()];
  return s ? { drift: s.drift, skips: s.skips, hits: s.hits, updatedAt: s.updatedAt } : { drift: 1, skips: 0, hits: 0, updatedAt: 0 };
}

/**
 * 记一次裁决的结果（走概率路的批次才该调）。
 * @returns {{drift:number, skips:number, hits:number, updatedAt:number}}
 */
export function recordChance(chatKey, { hit = false, now = Date.now(), rng = Math.random } = {}, cfg = {}) {
  const key = String(chatKey || '').trim();
  if (!key) return chanceOf(key);
  const s = load();
  const prev = s[key] || { drift: 1, skips: 0, hits: 0, updatedAt: 0 };
  const drift = nextDrift(prev.drift, { hit, now, updatedAt: prev.updatedAt, rng }, cfg);
  const next = {
    drift,
    skips: hit ? 0 : prev.skips + 1,
    hits: prev.hits + (hit ? 1 : 0),
    updatedAt: Number(now) || Date.now()
  };
  s[key] = next;
  return { ...next };
}

/** 落盘（失败只警告）。 */
export function saveChanceState() {
  if (!state) return false;
  try {
    writeJsonAtomic(FILE, { chats: state, updatedAt: Date.now() }, { pretty: 1 });
    return true;
  } catch (error) {
    console.warn('[reply-chance] 落盘失败（不影响主流程）：', error?.message ?? error);
    return false;
  }
}

/** 测试/退出前强制落盘。 */
export function flushChanceState() {
  return saveChanceState();
}

/** 测试用：丢掉内存状态（不删文件）。 */
export function resetChanceStateForTest() {
  state = null;
}

/** 面板/排查用：每个会话此刻的兴致快照。 */
export function chanceSnapshot() {
  const s = load();
  return Object.entries(s)
    .map(([chat, v]) => ({ chat, ...v }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}