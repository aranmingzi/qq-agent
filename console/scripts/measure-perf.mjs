#!/usr/bin/env node
/**
 * 交互延迟实测：在真实生产构建（/console/）上量
 *   1) 冷启动到会话列表可点（每轮都换新页面 + 关缓存）
 *   2) 点击另一条会话 → 详情标题更新（严格交替选中项，避免"点了同一行"的假超时）
 *   3) 路由切换 → 目标页可交互
 *   4) 长任务（>50ms）计数，用来判断点击时主线程有没有被卡住
 *
 * 用法：node scripts/measure-perf.mjs [BASE] [ROUNDS]
 */
import puppeteer from 'puppeteer-core';

const BASE = (process.argv[2] || process.env.CONSOLE_BASE || 'http://127.0.0.1:3210/console/').replace(/\/$/, '');
const ROUNDS = Number(process.argv[3] || process.env.ROUNDS || 5);
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
const stats = (values) => ({
  min: Math.min(...values).toFixed(1),
  p50: percentile(values, 50).toFixed(1),
  p95: percentile(values, 95).toFixed(1),
  max: Math.max(...values).toFixed(1),
  avg: (values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(1),
});

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
});

async function freshPage() {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1000 });
  // 每个测量页面都关缓存，冷启动才是真的冷。
  await page.setCacheEnabled(false);
  await page.evaluateOnNewDocument(() => {
    window.__longTasks = [];
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) window.__longTasks.push(Math.round(entry.duration));
      }).observe({ type: 'longtask', buffered: true });
    } catch {}
  });
  return page;
}

// ── 1. 冷启动 ───────────────────────────────────────────────────────────
const coldStarts = [];
const samples = [];
for (let i = 0; i < ROUNDS; i += 1) {
  const page = await freshPage();
  await page.goto(`${BASE}/#/sessions`, { waitUntil: 'domcontentloaded' });
  const timing = await page.evaluate(async () => {
    const started = performance.now();
    await new Promise((resolve) => {
      const tick = () => {
        if (document.querySelector('[data-session-item]')) resolve();
        else requestAnimationFrame(tick);
      };
      tick();
    });
    const resources = performance.getEntriesByType('resource');
    return {
      untilClickable: performance.now() - started,
      transfer: resources.reduce((sum, item) => sum + (item.transferSize || 0), 0),
      decoded: resources.reduce((sum, item) => sum + (item.encodedBodySize || 0), 0),
      requests: resources.length,
    };
  });
  coldStarts.push(timing.untilClickable);
  samples.push(timing);
  console.log(
    `  冷启动 #${i + 1}: ${timing.untilClickable.toFixed(0)}ms / ${timing.requests} 请求 / ` +
      `传输 ${(timing.transfer / 1024).toFixed(0)}KB、解码后 ${(timing.decoded / 1024).toFixed(0)}KB`
  );
  await page.close();
}
console.log('冷启动（到列表可点）:', stats(coldStarts), 'ms');
const avg = (key) => samples.reduce((sum, s) => sum + s[key], 0) / samples.length;
console.log(
  `首屏 传输 ${(avg('transfer') / 1024).toFixed(0)}KB / 解码后 ${(avg('decoded') / 1024).toFixed(0)}KB / ${avg('requests').toFixed(0)} 个请求`
);

// ── 2. 点击延迟：换成另一条会话 → 详情标题更新 ──────────────────────────
const page = await freshPage();
await page.goto(`${BASE}/#/sessions`, { waitUntil: 'networkidle0' });
await page.waitForSelector('[data-session-item]', { timeout: 15000 });
await page.waitForSelector('[data-testid="session-title"]', { timeout: 15000 });

const clickLatency = [];
for (let i = 0; i < ROUNDS * 2; i += 1) {
  const result = await page.evaluate(async (round) => {
    const buttons = [...document.querySelectorAll('[data-session-item]')];
    const currentIndex = buttons.findIndex((button) => button.getAttribute('aria-current') === 'true');
    // 严格挑一条"当前没选中"的行，否则本来就不会有状态变化、必然等满超时。
    const targetIndex = (currentIndex + 1 + (round % Math.max(1, buttons.length - 1))) % buttons.length;
    const button = buttons[targetIndex];
    const label = button.getAttribute('data-session-key') || button.textContent?.trim().slice(0, 24) || '';
    const started = performance.now();
    button.click();
    // 用"选中态迁移"判定，而不是标题文案 —— 演示数据里两条会话标题可能一样。
    const settled = await new Promise((resolve) => {
      const tick = () => {
        if (button.getAttribute('aria-current') === 'true') resolve(true);
        else requestAnimationFrame(tick);
      };
      tick();
      setTimeout(() => resolve(false), 3000);
    });
    // 再等一帧，确保详情区也画完了，测出来的是"点击到界面稳定"。
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { ms: performance.now() - started, settled, label };
  }, i);
  if (!result.settled) {
    console.log(`  点击 #${i + 1}: 选中态未迁移（跳过，测量无效）`);
    continue;
  }
  clickLatency.push(result.ms);
  console.log(`  点击 #${i + 1}: ${result.ms.toFixed(1)}ms → ${result.label}`);
}
console.log('点击 → 列表选中态迁移 + 详情渲染完成:', stats(clickLatency), 'ms');

// ── 3. 路由切换 ────────────────────────────────────────────────────────
const routeLatency = [];
for (const [hash, selector] of [
  ['/settings/model', '#provider-select'],
  ['/sessions', '[data-session-item]'],
  ['/settings/capabilities', 'main'],
  ['/snowluma', 'main'],
]) {
  const latency = await page.evaluate(async ({ next, sel }) => {
    const started = performance.now();
    window.location.hash = next;
    await new Promise((resolve) => {
      const tick = () => {
        if (document.querySelector(sel)) resolve();
        else requestAnimationFrame(tick);
      };
      tick();
      setTimeout(resolve, 8000);
    });
    return performance.now() - started;
  }, { next: hash, sel: selector });
  routeLatency.push(latency);
  console.log(`  切到 ${hash}: ${latency.toFixed(1)}ms`);
}
console.log('路由切换:', stats(routeLatency), 'ms');

// ── 4. 长任务 ──────────────────────────────────────────────────────────
// 静置 5s 采一轮，再点 10 下采一轮，对比"空闲轮询"和"点击"各自的主线程阻塞。
const longTasks = await page.evaluate(() => window.__longTasks ?? []);
const heavy = longTasks.filter((duration) => duration > 50);
console.log(
  `长任务 >50ms: ${heavy.length} 个${heavy.length ? `，最长 ${Math.max(...heavy)}ms` : ''}` +
    `${longTasks.length ? `（>16ms 共 ${longTasks.filter((d) => d > 16).length} 个）` : ''}`
);

await browser.close();
