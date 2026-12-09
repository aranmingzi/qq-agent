// 基线/对比截图：连 Vite dev (5173)，对关键路由出「改造前」图。
// 用法：node scripts/design-shots.mjs [prefix]
// prefix 默认 "before"，重设计后跑 "after" 再人工对比。
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'screenshots');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:5173';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PREFIX = process.argv[2] || 'before';

fs.mkdirSync(OUT, { recursive: true });

const routes = [
  ['sessions', 'sessions'],
  ['settings-persona', 'settings/persona'],
  ['settings-model', 'settings/model'],
  ['settings-capabilities', 'settings/capabilities'],
  ['settings-allowlist', 'settings/allowlist'],
  ['settings-voice', 'settings/voice'],
  ['archive', 'archive'],
  ['health', 'health'],
  ['snowluma', 'snowluma'],
];

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-crash-reporter', '--disable-dev-shm-usage', '--force-device-scale-factor=1'],
});

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${String(e).split('\n')[0]}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console.error: ${m.text().split('\n')[0]}`);
  });
  await page.setViewport({ width: 1440, height: 960, deviceScaleFactor: 1 });

  for (const [name, hash] of routes) {
    await page.goto(`${BASE}/#${hash}`, { waitUntil: 'networkidle2', timeout: 30000 }).catch((e) => {
      errors.push(`goto ${name}: ${String(e).split('\n')[0]}`);
    });
    await new Promise((r) => setTimeout(r, 900));
    await page
      .waitForFunction(() => document.fonts.status === 'loaded', { timeout: 6000 })
      .catch(() => {});
    await page.screenshot({ path: path.join(OUT, `${PREFIX}-${name}.png`) });
    console.log(`shot ${PREFIX}-${name}.png`);
  }

  // 本轮改动涉及预设卡片与参数表，移动端也必须留下可复核的渲染证据。
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
  for (const hash of ['sessions', 'settings/model', 'settings/capabilities']) {
    const name = hash.replaceAll('/', '-');
    await page.goto(`${BASE}/#${hash}`, { waitUntil: 'networkidle2', timeout: 30000 }).catch((e) => {
      errors.push(`goto ${name}-mobile: ${String(e).split('\\n')[0]}`);
    });
    await new Promise((r) => setTimeout(r, 900));
    await page.screenshot({ path: path.join(OUT, `${PREFIX}-${name}-mobile.png`) });
    console.log(`shot ${PREFIX}-${name}-mobile.png`);
  }

  console.log(`\nerrors(${errors.length}):`);
  for (const e of errors.slice(0, 10)) console.log('  ' + e);
} finally {
  await browser.close();
}
console.log('DONE');
