// 在真实浏览器里验证「服务端 Schema → 前端搜索 → 参数展示」这一条链路。
// 先启动 console 的 Vite dev server；可用 BASE_URL 指向其它兼容控制台。
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5173';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
});

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.setViewport({ width: 1440, height: 960, deviceScaleFactor: 1 });
  await page.goto(`${BASE}/#settings/capabilities`, { waitUntil: 'networkidle0', timeout: 30000 });
  await page.waitForSelector('[aria-label="搜索工具"]', { timeout: 15000 });

  const payload = await page.evaluate(async () => {
    const response = await fetch('/api/capabilities');
    if (!response.ok) throw new Error(`/api/capabilities → ${response.status}`);
    return response.json();
  });
  const tools = (Array.isArray(payload.tools) ? payload.tools : []).map((tool) => ({
    ...tool,
    // 已安装旧版可能仍只回参数名；浏览器回归必须同时覆盖这条兼容路径。
    params: (tool.params || []).map((param) =>
      typeof param === 'string' ? { name: param } : param,
    ),
  }));
  const usage = new Map();
  for (const tool of tools) {
    for (const param of tool.params) {
      if (!param || typeof param !== 'object' || !param.name) continue;
      const names = usage.get(param.name) || [];
      names.push(tool.name);
      usage.set(param.name, names);
    }
  }
  // 选一个只属于一件工具的参数；其它工具仍可能因用途文本命中，所以断言
  // 「父工具出现且结果收窄」，而不是错误地要求全页只剩一项。
  // 新接口优先挑带说明/可选值的参数；旧接口则明确验证参数名回退，不伪装成元数据验证。
  const candidates = tools
    .flatMap((tool) => tool.params.map((param) => ({ tool, param })))
    .filter(({ tool, param }) =>
      param && typeof param === 'object' && param.name && usage.get(param.name)?.length === 1 && tool.name,
    );
  const candidate = candidates.find(({ param }) => param.description || param.options?.length) || candidates[0];
  assert.ok(candidate, '实时能力接口没有可用于浏览器验证的唯一参数');

  const keyword = candidate.param.name;
  await page.click('[aria-label="搜索工具"]');
  await page.type('[aria-label="搜索工具"]', keyword);
  await new Promise((resolve) => setTimeout(resolve, 250));
  const names = await page.$$eval('button[data-state] code', (items) => items.map((item) => item.textContent.trim()));
  assert.ok(names.includes(candidate.tool.name), `按参数名 ${keyword} 搜索没有找到父工具`);
  assert.ok(names.length < tools.length, `按参数名 ${keyword} 搜索后结果没有收窄`);

  await page.$$eval('button[data-state]', (buttons, toolName) => {
    const target = buttons.find((button) => button.textContent.includes(toolName));
    if (!target) throw new Error(`找不到工具 ${toolName}`);
    target.click();
  }, candidate.tool.name);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const detail = await page.$eval('button[data-state="open"]', (button) => button.parentElement.parentElement.textContent || '');
  assert.ok(detail.includes(keyword), '展开后没有参数名');
  if (candidate.param.type) assert.ok(detail.includes(candidate.param.type), '展开后没有参数类型');
  if (candidate.param.description) assert.ok(detail.includes(candidate.param.description), '展开后没有参数说明');
  for (const option of candidate.param.options || []) {
    assert.ok(detail.includes(String(option)), `展开后缺少可选值 ${option}`);
  }

  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, `390px 参数详情横向溢出 ${overflow}px`);
  assert.deepEqual(errors, [], '浏览器出现脚本或控制台错误');
  const rich = Boolean(candidate.param.type || candidate.param.description || candidate.param.options?.length);
  console.log(
    rich
      ? `✓ 参数 ${candidate.tool.name}.${keyword} 可搜索，类型/说明/可选值可见`
      : `✓ 旧接口参数 ${candidate.tool.name}.${keyword} 可搜索，兼容回退正常（本接口未提供元数据）`,
  );
  console.log('✓ 390px 参数详情无横向溢出，浏览器 errors(0)');
} finally {
  await browser.close();
}
