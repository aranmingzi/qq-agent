#!/usr/bin/env node
/**
 * 点击时到底发生了什么：逐帧记录点击后的 DOM 状态。
 * 用来确认"切换会话 → 详情区"中间有没有骨架屏闪烁（那是最容易被感知成"卡顿"的东西）。
 *
 * 用法：node scripts/probe-click-frames.mjs [BASE]
 */
import puppeteer from 'puppeteer-core';

const BASE = (process.argv[2] || process.env.CONSOLE_BASE || 'http://127.0.0.1:3210/console/').replace(/\/$/, '');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 1000 });
await page.goto(`${BASE}/#/sessions`, { waitUntil: 'networkidle0' });
await page.waitForSelector('[data-session-item]');

const frames = await page.evaluate(async () => {
  const buttons = [...document.querySelectorAll('[data-session-item]')];
  const currentIndex = buttons.findIndex((button) => button.getAttribute('aria-current') === 'true');
  const target = buttons[(currentIndex + 1) % buttons.length];
  const detail = document.querySelector('[data-testid="session-detail"]');
  const titleBefore = detail?.querySelector('[data-testid="session-title"]')?.textContent ?? '';

  const log = [];
  const sample = (tag) => {
    const node = document.querySelector('[data-testid="session-detail"]');
    const title = node?.querySelector('[data-testid="session-title"]')?.textContent ?? null;
    const skeleton = !!document.querySelector('.animate-pulse');
    const empty = !node;
    log.push({ tag, title: title ? title.slice(0, 18) : null, skeleton, empty, t: Math.round(performance.now()) });
  };

  sample('before');
  target.click();
  sample('sync-after-click');
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    sample(`frame${i + 1}`);
  }
  return { titleBefore: titleBefore.slice(0, 18), log };
});

console.log('点击前标题:', frames.titleBefore);
for (const frame of frames.log) {
  const state = frame.empty ? '详情区被移除' : frame.skeleton ? '骨架屏' : `详情: ${frame.title}`;
  console.log(`  ${frame.tag.padEnd(18)} t=${String(frame.t).padStart(5)}ms  ${state}`);
}

await browser.close();
