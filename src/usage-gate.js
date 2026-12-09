/**
 * 用量熔断的三档判据（学自 Estrella `src/usage.js` 的 `usageLevelOf`，2026-10-31 调研 P1-1）。
 *
 * ── 为什么不是"一个布尔" ────────────────────────────────────────────────
 * 改造前只有一个 `overBudget()`：今日花费 ≥ 上限 → **整个机器人暂停**。
 * 那个判据只有两个状态，于是超限之后连"有人 @ 她"都不回 —— 用户看到的是"它死了"，
 * 而真正想表达的只是"今天太贵了，别再主动找话说"。
 *
 * Estrella 的分档（原注释）：`ok` / `trim` / `degrade`，其中
 *   · `trim`   只砍**可重算**的段（摘要是从消息里算出来的、表情库是本地文件、
 *              参与度参考是纯统计）—— 砍掉不丢信息，只是这一轮少一点风味；
 *   · `degrade` **只降档不哑掉**：停主动发言，被 @ / 私聊照常回。
 *              用户 2026-09-26 的裁决原话是「只降档不哑掉」。
 *
 * ── 本项目的落法（刻意与"预算保险丝"分工）────────────────────────────────
 * `budget.dailyCostYuan` 那一条**保持原样**：它是用户显式打开的开关，到顶就暂停，
 * 面板上显示 `pauseReason='budget'`（`test/selftest.mjs` 场景 16 钉着它）。
 * 本文件新增的是**档位**这一维：`budget.dailyTokens` / `budget.trimAt`。
 * 两者默认值分别是 0 和 0.85，而 0 表示"没有这条上限" ⇒ **默认配置下
 * `usageGate()` 永远返回 `ok`，与改造前逐字等价**。这是这次改造的硬约束：
 * 加一层判据不能让"什么都没配"的人看到任何行为变化。
 *
 * ── 为什么是零依赖叶子 ────────────────────────────────────────────────
 * 成本折算要 `estimateCost()`，而它 import config（会把启动链拖进来）。所以本文件
 * **不自己算钱**，只接收调用方算好的 `cost`。这样它才能被 `test-usage-gate.mjs`
 * 直接 import，不必起服务、不必有配置文件。
 */

/** trim 档要砍掉的段（段名必须是 `context-budget.js` 的 USER_ORDER 里登记过的）。 */
export const SAVING_DROP = Object.freeze(['pastSummary', 'diary', 'stickers', 'participation']);

/** 默认在 85% 处开始 trim。不设 100% 是因为"到顶才发现"时这一轮已经花完了。 */
export const DEFAULT_TRIM_AT = 0.85;

/** 三档的稳定枚举（判据认这些字符串，不认中文文案）。 */
export const USAGE_LEVELS = Object.freeze(['ok', 'trim', 'degrade']);

function numOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 算今日用量落在哪一档。
 *
 * @param {object} input
 * @param {{promptTokens?:number, completionTokens?:number, totalTokens?:number, cachedTokens?:number, runs?:number}} input.usage 今日用量
 * @param {number} [input.cost]     今日估算成本（元）；不给就只按 token 判
 * @param {object} [input.budget]   config.budget（只读 dailyTokens / trimAt / dailyCostYuan）
 * @returns {{level:'ok'|'trim'|'degrade', dayCost:number, dayTokens:number,
 *            ratio:number, capKind:'token'|'cost'|'none', reason:string,
 *            trimAt:number, dropSections:string[]}}
 *
 * `ratio` 取**所有已配置上限里最紧的那一个**：同时配了钱和 token 时，
 * 谁先到就是谁。`capKind` 说出是哪一条触发的 —— 否则面板上写一句"已达 87%"，
 * 没人知道 87% 是钱还是字数，调参只能靠猜。
 */
export function usageGate({ usage = {}, cost = 0, budget = {} } = {}) {
  // 默认值只管 `undefined` 不管 `null` —— 调用方拿到 `sessions.todayUsage()`
  // 返回 null（账本文件刚坏掉、被 json-store 隔离成空）时，`usage.totalTokens`
  // 会当场抛，而这条判据是在**每轮消息**的路径上，抛一次就是整轮不回。
  const u = usage && typeof usage === 'object' ? usage : {};
  const b = budget && typeof budget === 'object' ? budget : {};

  const dayTokens = Math.max(0, numOr(u.totalTokens, 0));
  const dayCost = Math.max(0, numOr(cost, 0));

  const tokenCap = Math.max(0, numOr(b.dailyTokens, 0));
  const costCap = Math.max(0, numOr(b.dailyCostYuan, 0));

  // trimAt 只接受 (0,1]：0 会让 trim 档恒成立（等于"默认就砍"，把等价性毁掉），
  // 大于 1 则永远退化成 ok（用户以为配了、其实没生效）—— 两种都当没配。
  const rawTrimAt = numOr(b.trimAt, DEFAULT_TRIM_AT);
  const trimAt = rawTrimAt > 0 && rawTrimAt <= 1 ? rawTrimAt : DEFAULT_TRIM_AT;

  const ratios = [];
  if (tokenCap > 0) ratios.push({ kind: 'token', ratio: dayTokens / tokenCap });
  if (costCap > 0) ratios.push({ kind: 'cost', ratio: dayCost / costCap });

  if (!ratios.length) {
    return {
      level: 'ok',
      dayCost,
      dayTokens,
      ratio: 0,
      capKind: 'none',
      reason: '没有配置用量上限（budget.dailyTokens / dailyCostYuan 都是 0）',
      trimAt,
      dropSections: []
    };
  }

  const worst = ratios.reduce((a, b) => (b.ratio > a.ratio ? b : a));
  const ratio = worst.ratio;

  if (ratio >= 1) {
    return {
      level: 'degrade',
      dayCost,
      dayTokens,
      ratio,
      capKind: worst.kind,
      reason: worst.kind === 'token'
        ? `今日 token 已达上限（${dayTokens}/${tokenCap}）`
        : `今日花费已达上限（${dayCost.toFixed(3)}/${costCap} 元）`,
      trimAt,
      dropSections: [...SAVING_DROP]
    };
  }

  if (ratio >= trimAt) {
    return {
      level: 'trim',
      dayCost,
      dayTokens,
      ratio,
      capKind: worst.kind,
      reason: worst.kind === 'token'
        ? `今日 token 已用到 ${Math.round(ratio * 100)}%（${dayTokens}/${tokenCap}），这一轮只砍可重算的段`
        : `今日花费已用到 ${Math.round(ratio * 100)}%（${dayCost.toFixed(3)}/${costCap} 元），这一轮只砍可重算的段`,
      trimAt,
      dropSections: [...SAVING_DROP]
    };
  }

  return {
    level: 'ok',
    dayCost,
    dayTokens,
    ratio,
    capKind: worst.kind,
    reason: '',
    trimAt,
    dropSections: []
  };
}

/**
 * 这一轮要不要砍段（trim 与 degrade 都要砍）。
 *
 * 单独一个函数的理由：调用点读的是"要不要砍"，不是"在哪一档"。
 * 写 `if (gate.level === 'trim')` 的地方，degrade 档就会被漏掉 ——
 * 而 degrade 是**更**该省的时候，漏掉正是最贵的那个 bug。
 */
export function shouldTrim(gate) {
  return gate?.level === 'trim' || gate?.level === 'degrade';
}

/**
 * 要不要停主动发言（degrade 才停；被 @ / 私聊不受这条约束）。
 *
 * 名字里带 `proactive` 是刻意的：这条判据**只许**用在主动开口的路径上。
 * Estrella 的原话是「只降档不哑掉」；写成 `if (degraded) return;` 塞进 wake()
 * 就等于把"太贵了"翻译成"我不理你了"。
 */
export function shouldPauseProactive(gate) {
  return gate?.level === 'degrade';
}

/** 一句话描述（面板 / 日志用；没有上限时返回空串，不刷屏）。 */
export function describeGate(gate) {
  if (!gate || gate.capKind === 'none' || gate.level === 'ok') return '';
  return `[用量·${gate.level}] ${gate.reason}`;
}
