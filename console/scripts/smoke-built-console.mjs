#!/usr/bin/env node
/**
 * 生产构建（ui-console/）冒烟：确认懒加载分包在 /console/ 基路径下能正常取到，
 * 并且路由切换后页面真的渲染出来（dev 下 verify.mjs 覆盖不到 base=/console/ 这一段）。
 *
 * 用法：node scripts/smoke-built-console.mjs [BASE]
 * 默认 BASE=http://127.0.0.1:3210/console/
 */
import puppeteer from 'puppeteer-core';

const BASE = (process.argv[2] || process.env.CONSOLE_BASE || 'http://127.0.0.1:3210/console/').replace(/\/$/, '');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-crash-reporter', '--disable-dev-shm-usage'],
});

const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 1000 });
page.on('dialog', (dialog) => void dialog.accept());

const failures = [];
const requests = [];
const failedRequests = [];
page.on('request', (request) => {
  const url = request.url();
  if (url.includes('/console/assets/')) requests.push(url.split('/console/assets/')[1]);
});
page.on('requestfailed', (request) => failedRequests.push(`${request.url()} — ${request.failure()?.errorText ?? ''}`));
page.on('pageerror', (error) => failures.push(`pageerror: ${error.message}`));

async function goto(hash) {
  await page.goto(`${BASE}/#${hash}`, { waitUntil: 'networkidle0', timeout: 30000 });
  await page.waitForFunction(() => document.fonts.status === 'loaded', { timeout: 10000 }).catch(() => {});
}

function check(name, ok, detail = '') {
  if (ok) console.log(`✓ ${name}`);
  else {
    console.error(`✗ ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(name);
  }
}

// 1) 首屏：只应该拉入口 + 3 个 vendor + 会话页分片，不该把 19 个页面全下下来。
await goto('/sessions');
await page.waitForSelector('[data-session-item]', { timeout: 15000 });
const firstPaint = [...requests];
const initialChunks = firstPaint.filter((name) => name.endsWith('.js'));
check('首屏渲染会话列表', (await page.$$('[data-session-item]')).length > 0);
// 入口 + 3 个 vendor + 会话页 + 它共享的几个小组件分片（input/copy-button/use-media-query）。
// 关键不是数字小，而是别把 19 个页面全下下来 —— 下面那条断言守的就是这个。
check(
  '首屏 js 分片数受控（≤ 10）',
  initialChunks.length <= 10,
  `${initialChunks.length} 个：${initialChunks.join(', ')}`
);
check('首屏不含未访问页面的分片', !firstPaint.some((name) => /snowluma-page|model-api-page|voice-settings-page/.test(name)),
  firstPaint.filter((name) => /page-/.test(name)).join(', '));

// 2) 路由切换：点侧栏进设置页，该页分片按需加载并渲染出来。
requests.length = 0;
await page.evaluate(() => { window.location.hash = '/settings/model'; });
await page.waitForFunction(() => !!document.querySelector('#provider-select'), { timeout: 20000 });
check('切换 /settings/model 后页面渲染', true);
check(
  '按需加载 model-api-page 分片',
  [...requests].some((name) => name.startsWith('model-api-page')),
  [...requests].join(', ')
);

// 3) SnowLuma 页（最大分片 113 kB）同样按需。
requests.length = 0;
await page.evaluate(() => { window.location.hash = '/snowluma'; });
await page.waitForFunction(() => document.body.innerText.includes('SnowLuma'), { timeout: 20000 });
check(
  '按需加载 snowluma-page 分片',
  [...requests].some((name) => name.startsWith('snowluma-page')),
  [...requests].join(', ')
);

check('无失败请求', failedRequests.length === 0, failedRequests.join(' | '));
check('无页面异常', !failures.some((item) => item.startsWith('pageerror')), failures.join(' | '));

await browser.close();

if (failures.length) {
  console.error(`\nFAIL: ${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
