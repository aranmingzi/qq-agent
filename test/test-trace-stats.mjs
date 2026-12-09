/**
 * test-trace-stats.mjs —— 缓存命中率判据自测（P1-2）。
 *
 * 背景：cachedTokens 早就记在账本里（data/usage/<day>.json），但从未变成
 * "命中率"给人看。这个文件钉的是"一行数字 → 一行结论"的判据本身，以及
 * "按天平均 vs 重新聚合"那个最常见的第一坑。
 */
import assert from 'node:assert';
import { cacheHitRate, dailyCacheStats, prefixRatioOf } from '../src/trace-stats.js';

let pass = 0;
function ok(name, fn) { fn(); pass += 1; console.log('  ✓', name); }

console.log('[trace-stats 缓存命中率]');

ok('基本命中率：334,464 / 617,505 ≈ 0.5416（今日真机账本）', () => {
  const rate = cacheHitRate({ promptTokens: 617_505, cachedTokens: 334_464 });
  assert.ok(Math.abs(rate - 0.5416) < 0.001, String(rate));
});

ok('分母是 promptTokens 不是 totalTokens（completion 永远不命中）', () => {
  const rate = cacheHitRate({ promptTokens: 1000, cachedTokens: 500, totalTokens: 2000 });
  assert.strictEqual(rate, 0.5);
});

ok('分母为 0 / 缺字段 / null → 0，不炸', () => {
  assert.strictEqual(cacheHitRate({ promptTokens: 0, cachedTokens: 100 }), 0);
  assert.strictEqual(cacheHitRate({}), 0);
  assert.strictEqual(cacheHitRate(null), 0);
});

ok('cached 超过 prompt 时按分母封顶（上游多报不放大）', () => {
  assert.strictEqual(cacheHitRate({ promptTokens: 100, cachedTokens: 500 }), 1);
});

// ── dailyCacheStats：按天平均 vs 重新聚合 ─────────────────────────────
ok('overall 是重新聚合，不是逐日平均（100/99 + 100000/10 的天）', () => {
  const s = dailyCacheStats([
    { dayKey: '2026-10-30', promptTokens: 100_000, cachedTokens: 10_000 },
    { dayKey: '2026-10-31', promptTokens: 100, cachedTokens: 99 }
  ]);
  // 逐日平均 = (0.1 + 0.99)/2 = 0.545 —— 大错特错
  // 真实 = 10_099 / 100_100 ≈ 0.10089
  assert.ok(Math.abs(s.overall.hitRate - 0.10089) < 0.0001, String(s.overall.hitRate));
  assert.strictEqual(s.overall.promptTokens, 100_100);
});

ok('乱序输入按 dayKey 排好再输出', () => {
  const s = dailyCacheStats([
    { dayKey: '2026-10-31', promptTokens: 10, cachedTokens: 5 },
    { dayKey: '2026-10-29', promptTokens: 10, cachedTokens: 1 }
  ]);
  assert.deepStrictEqual(s.days.map((d) => d.dayKey), ['2026-10-29', '2026-10-31']);
});

ok('空数组 / null → overall 全 0 且 hitRate 0', () => {
  assert.deepStrictEqual(dailyCacheStats([]).overall, { promptTokens: 0, cachedTokens: 0, hitRate: 0 });
  assert.strictEqual(dailyCacheStats(null).days.length, 0);
});

ok('逐日 hitRate 各自正确（缺 cached 的天记 0 命中）', () => {
  const s = dailyCacheStats([
    { dayKey: '2026-10-31', promptTokens: 400, cachedTokens: 100 },
    { dayKey: '2026-11-01', promptTokens: 50 }
  ]);
  assert.strictEqual(s.days[0].hitRate, 0.25);
  assert.strictEqual(s.days[1].hitRate, 0);
  assert.strictEqual(s.days[1].cachedTokens, 0);
});

// ── prefixRatioOf：命中率的天花板指标 ─────────────────────────────────
ok('prefixRatioOf：前缀占比', () => {
  assert.strictEqual(prefixRatioOf({ systemChars: 3000, totalChars: 10000 }), 0.3);
});

ok('prefixRatioOf：没数据返回 null（不猜 0）', () => {
  assert.strictEqual(prefixRatioOf({}), null);
  assert.strictEqual(prefixRatioOf({ totalChars: 0, systemChars: 100 }), null);
});

ok('prefixRatioOf：system 超过总量时封顶 1', () => {
  assert.strictEqual(prefixRatioOf({ systemChars: 12_000, totalChars: 10_000 }), 1);
});

console.log(`✓ trace-stats 自测通过（${pass} 项）`);
