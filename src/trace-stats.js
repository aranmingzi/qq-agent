/**
 * trace-stats.js —— 缓存命中率的判据（P1-2，学自 Estrella `trace-stats.js` 的
 * `cacheHitRate` / `dailyCacheStats`，2026-10-31 调研）。
 *
 * ── 这个文件要回答的唯一问题 ────────────────────────────────────────────
 * 「今天 617,505 个 prompt token 里，334,464 个是缓存价（1/50 的输入价）」
 * 这件事**早就被记下来了**（llm.js 的 addUsage → data/usage/<day>.json 的
 * cachedTokens），但从来没有一个地方把它变成"命中率"给人看。后果是：
 *   · 某次改提示词把前缀搞碎了，命中率从 54% 掉到 5%，账单翻倍 ——
 *     没有任何数字会报警，只有月底的账单会说话；
 *   · "system 段为什么要压到最后一行才放时间"这种纪律，永远只有写注释的人
 *     自己信。
 * 命中率被看见，缓存纪律才有裁判。
 *
 * ── 为什么是零依赖叶子 ─────────────────────────────────────────────────
 * 输入是**已经聚合好的日行**（sessions.usageHistory() 的返回值），
 * 本文件不读盘、不算钱、不 import config —— 只负责"一行数字 → 一行结论"。
 * 读盘与聚合是 sessions.js 的事（它已经会做），混进来只会造出第二个读法。
 */

/**
 * 单日缓存命中率。
 *
 * @param {{promptTokens?:number, cachedTokens?:number}} day
 * @returns {number} 0..1；分母为 0 或字段缺失时返回 0
 *
 * 分母用 promptTokens 不用 totalTokens：completion 永远不会命中缓存，
 * 把它算进分母会系统性低估命中率（本仓 completion 只占 ~1.2%，但分母错了
 * 就是错了）。cachedTokens 超过 promptTokens 时按分母封顶 —— 上游多报
 * 不该由我们的图表来放大。
 */
export function cacheHitRate(day) {
  const prompt = Math.max(0, Number(day?.promptTokens) || 0);
  if (prompt <= 0) return 0;
  const cached = Math.min(prompt, Math.max(0, Number(day?.cachedTokens) || 0));
  return cached / prompt;
}

/**
 * 最近 N 天的命中率序列（给图表 / 逐日表格用）。
 *
 * @param {Array<{dayKey:string, promptTokens?:number, cachedTokens?:number, [k:string]:unknown}>} rows
 *        sessions.usageHistory() 的返回值，按日期升序或乱序都可以（内部会按 dayKey 排）
 * @returns {{days: Array<{dayKey:string, promptTokens:number, cachedTokens:number, hitRate:number}>,
 *            overall: {promptTokens:number, cachedTokens:number, hitRate:number}}}
 *
 * overall 是**重新聚合后再算**，不是逐日命中率的平均：
 * 一天 100 token 命中 99、另一天 100,000 token 命中 10 —— 平均命中率 54.5%，
 * 真实命中率 10.001%。"按天平均"是这类统计最常见的第一坑。
 */
export function dailyCacheStats(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const days = list
    .slice()
    .sort((a, b) => String(a?.dayKey || '').localeCompare(String(b?.dayKey || '')))
    .map((row) => {
      const promptTokens = Math.max(0, Number(row?.promptTokens) || 0);
      const cachedTokens = Math.min(promptTokens, Math.max(0, Number(row?.cachedTokens) || 0));
      return {
        dayKey: String(row?.dayKey || ''),
        promptTokens,
        cachedTokens,
        hitRate: promptTokens > 0 ? cachedTokens / promptTokens : 0
      };
    });
  const overallPrompt = days.reduce((s, d) => s + d.promptTokens, 0);
  const overallCached = days.reduce((s, d) => s + d.cachedTokens, 0);
  return {
    days,
    overall: {
      promptTokens: overallPrompt,
      cachedTokens: overallCached,
      hitRate: overallPrompt > 0 ? overallCached / overallPrompt : 0
    }
  };
}

/**
 * 前缀占比（可选进阶指标，先立判据不接图表）。
 *
 * system 段是逐字节稳定的前缀，它占整轮提示词的比例决定了命中率的**天花板**：
 * 前缀只占 30% 的会话，命中率再怎么调也到不了 80%。这个数字的意义是
 * "命中率上不去时，先看是前缀太短还是前缀被搅碎"。
 *
 * @param {{systemChars?:number, totalChars?:number}} budget
 * @returns {number|null} 0..1；总量为 0 时返回 null（没数据，不猜 0）
 */
export function prefixRatioOf(budget) {
  const total = Math.max(0, Number(budget?.totalChars) || 0);
  if (total <= 0) return null;
  const system = Math.min(total, Math.max(0, Number(budget?.systemChars) || 0));
  return system / total;
}
