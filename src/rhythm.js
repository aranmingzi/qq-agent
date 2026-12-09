// 发言节奏 —— 让"连着发几条"看起来像人在打字，而不是机器在批量推送。
//
// ── 学自 Estrella「拟人对话逻辑」的 talk-pace.js / pace.js，两条合并成一个纯函数模块 ──
// ① **首条回复用"总延迟预算"，不是固定等待**。
//    目标不是"固定延迟"，而是"收到消息 → 第一条真的发出去"落在目标区间里。
//    模型生成本身已经花掉的时间要扣掉，所以不会出现"模型慢 2 秒 + 再硬等 1.2 秒 = 3.2 秒"。
//    两个档位：首次触发 1.2–2.0 秒；接着刚才那个人的话 0.9–1.5 秒（略快，像在接话）。
// ② **条间间隔带随机抖动**，按字数附加。
//    固定 700ms 意味着"发三条"永远是 700 + 700 —— 人不会这么整齐，
//    这是最容易被一眼看出来的机器特征之一。
//
// ⚠️ 下面的数字是**经验值**，不是 QQ 官方风控阈值（QQ 从未公开过发送频率上限）。
//    它们只负责"别那么整齐"，允许在 config.json 的 send.pace 段里改。
//
// ③ **读回话要花时间**：对方那条消息要是写了三行，第一条不该比他单句时更快。
//    所以首条延迟里再加一段"读对方那条"的基量（按对方消息字数，有上限），
//    深夜再乘一个系数（人困了回得慢，且夜里秒回归本身就是机器特征）。
//    这两段都是**加在目标总延迟里**的，照样扣掉模型已经花掉的时间。
//
// 纯函数：now / rng 全由入参给，测试不必等真实时间。
import { randInt } from './util.js';
import { typingExtraMs } from './waiting.js';

/** 首条消息的目标总延迟（毫秒）。 */
export const REPLY_TARGET_MS = Object.freeze({
  direct: Object.freeze({ min: 1200, max: 2000 }),
  continuation: Object.freeze({ min: 900, max: 1500 }),
  interject: Object.freeze({ min: 1800, max: 2800 })
});

/** 条间间隔默认值（以前散在 sender 里，现在只有这一份）。 */
export const GAP_DEFAULTS = Object.freeze({
  minMs: 1000,
  maxMs: 3000,
  perCharMs: 20
});

/**
 * 阅读基量的默认值。
 *
 * baseMs：**任何**一条消息都要先"看一眼"的固定开销（半个呼吸）。
 *   personification 用的是 uniform(0.5s, 1.2s)，取中点 800ms —— 但那是"总延迟"，
 *   本仓已经有目标区间（1.2–2.0s），两段相加会变成 2–3.2s，太久。
 *   所以这里只取其中"读"的那部分：固定 350ms + 每字 25ms，上限 3500ms。
 * perCharMs：对方的字要多看一会。25ms/字 ≈ 40 字/秒的扫读速度。
 * maxMs：一千字的长文也只多等 3.5 秒 —— 人不会因为对方写了一千字就盯着屏幕发呆。
 * night：23 点到次日 7 点，人困了反应慢；但**不是**"不回"，只是慢一点。
 */
export const READING_DEFAULTS = Object.freeze({
  baseMs: 350,
  perCharMs: 25,
  maxMs: 3500,
  nightFromHour: 23,
  nightToHour: 7,
  nightFactor: 1.5
});

/** 是不是"夜里"（跨零点区间：23..24 与 0..7）。 */
export function isNightHour(hour, { nightFromHour = READING_DEFAULTS.nightFromHour, nightToHour = READING_DEFAULTS.nightToHour } = {}) {
  const h = Number(hour);
  if (!Number.isFinite(h)) return false;
  const from = num(nightFromHour, READING_DEFAULTS.nightFromHour, 0, 23);
  const to = num(nightToHour, READING_DEFAULTS.nightToHour, 0, 23);
  return from <= to ? (h >= from && h < to) : (h >= from || h < to);
}

/**
 * "读对方那条消息"要多久 —— 加在首条延迟里，不替代目标区间。
 *
 * @param {string|number} trigger 对方发来的那条（或多条拼起来）的正文；传长度也可以
 * @param {object} [opts] send.pace 段（可选 reading 子段覆盖默认）
 * @returns {number} 毫秒（0..maxMs）
 */
export function readingDelayMs(trigger, opts = {}) {
  const src = typeof trigger === 'number' ? '' : String(trigger ?? '');
  const len = typeof trigger === 'number' ? Math.max(0, Math.trunc(trigger)) : src.length;
  const reading = opts?.reading || {};
  const baseMs = num(reading.baseMs, READING_DEFAULTS.baseMs, 0, 5000);
  const perCharMs = num(reading.perCharMs, READING_DEFAULTS.perCharMs, 0, 200);
  const maxMs = num(reading.maxMs, READING_DEFAULTS.maxMs, 0, 20000);
  return Math.min(maxMs, Math.round(baseMs + len * perCharMs));
}

function num(v, def, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
}

function r01(rng) {
  const v = Number(rng());
  if (!Number.isFinite(v)) return 0.5;
  return Math.min(1, Math.max(0, v));
}

/**
 * 第一条消息还要等多久。
 *
 * @param {string} tier  档位：direct / continuation / interject（未知按 direct）
 * @param {number} elapsedMs 从收到消息到"准备发第一条"已经过去多久（模型生成耗时）
 * @param {() => number} [rng]
 * @param {object} [opts]
 * @param {string} [opts.text]  首条消息正文：**按字数**追加一点打字的时间（有上限）
 * @param {string} [opts.trigger] 对方那条（或多条）的正文：**按字数**追加读的时间（有上限）
 * @param {number} [opts.hour] 当地小时（0–23）；夜里会把"读 + 打"的总时长乘 nightFactor
 * @param {object} [opts.pace] send.pace 段（可选 reading / night 覆盖默认）
 * @returns {number} 毫秒；模型已经超过目标就返回 0（绝不倒扣成负数）
 *
 * 夜里**只放大"读 + 打"这两段，不放大目标区间本身**：
 * 把 1.2–2.0s 直接乘 1.5 会变成 1.8–3.0s，那是"回复变慢"；真人的深夜是
 * "该回还是回，只是手上慢一点"。放大基量的做法把两个语义分开了。
 */
export function firstSendDelayMs(tier, elapsedMs, rng = Math.random, opts = {}) {
  const band = REPLY_TARGET_MS[tier] || REPLY_TARGET_MS.direct;
  const target = band.min + Math.round(r01(rng) * (band.max - band.min));
  const spent = Math.max(0, Number(elapsedMs) || 0);
  // 按字数附加：长消息读完要多花点时间，但**有上限**（一千字也不该等十几秒）。
  // 判据在 waiting.js（唯一实现），这里只是把它加进"目标总延迟"。
  const typing = typingExtraMs(opts.text, { perCharMs: opts.perCharMs, maxExtraMs: opts.maxExtraMs });
  // 读对方那条：以前完全没有这一项，于是"回一个字"和"回三行"的等待时间一模一样。
  const reading = opts.trigger === undefined ? 0 : readingDelayMs(opts.trigger, opts.pace || {});
  const nightCfg = (opts.pace && opts.pace.night) || {};
  const night = (opts.hour === undefined || nightCfg.enabled === false)
    ? false
    : isNightHour(opts.hour, {
      nightFromHour: nightCfg.fromHour ?? READING_DEFAULTS.nightFromHour,
      nightToHour: nightCfg.toHour ?? READING_DEFAULTS.nightToHour
    });
  const scale = night ? num(nightCfg.factor, READING_DEFAULTS.nightFactor, 1, 4) : 1;
  return Math.max(0, target + Math.round((typing + reading) * scale) - spent);
}

/**
 * 两条消息之间停多久。
 *
 * 下限**不为 0**：0 延迟等于连着刷屏，那正是要避免的东西。
 * `send.minGapMs` 是**下限**而非被绕过的旧字段：用户在配置里写下的数字，
 * 不该被代码里的默认值悄悄压掉；反过来，节奏也不会比用户设的那条底线更快。
 *
 * @param {string} text 刚发出去那一条的正文（按字数附加延迟）
 * @param {object} [cfg] config.send 段
 * @param {() => number} [rng]
 */
export function sendGapMs(text, cfg = {}, rng = Math.random) {
  // 显式关掉节奏 → 回落旧行为：固定 minGapMs~maxGapMs 的整数随机。
  if (cfg?.pace && cfg.pace.enabled === false) {
    const min = Math.max(200, num(cfg.minGapMs, GAP_DEFAULTS.minMs, 0, 60000));
    const max = Math.max(min, num(cfg.maxGapMs, GAP_DEFAULTS.maxMs, min, 60000));
    return randInt(min, max);
  }
  const pace = cfg?.pace || {};
  const legacy = Math.max(0, num(cfg?.minGapMs, 0, 0, 60000));
  const minMs = Math.max(200, num(pace.minMs, GAP_DEFAULTS.minMs, 0, 60000));
  const maxMs = Math.max(minMs, num(pace.maxMs, GAP_DEFAULTS.maxMs, minMs, 60000));
  const perCharMs = num(pace.perCharMs, GAP_DEFAULTS.perCharMs, 0, 200);
  const jitter = minMs + Math.round(r01(rng) * (maxMs - minMs));
  return Math.min(15000, Math.max(legacy, jitter) + String(text ?? '').length * perCharMs);
}
