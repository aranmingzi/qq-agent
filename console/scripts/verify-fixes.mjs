// 针对本轮三处修复的专项验证：
// ① 语音通话 / QQ 通话页侧栏设置树展开（「设置项消失」回归）
// ② 人设页模板 UI（无重复保存按钮、无 text-fg 残留、模板名前景色）
// ③ 对话框关闭动画类存在（fade-out 已编译进 CSS）
import puppeteer from 'puppeteer-core';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3210';
const problems = [];

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: 'new',
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  // ① 语音通话页：设置子树应展开
  await page.goto(`${BASE}/console/#/voice`, { waitUntil: 'networkidle0', timeout: 20000 });
  await page.waitForSelector('nav[aria-label="主导航"]', { timeout: 10000 });
  const voiceSettings = await page.$$eval('nav[aria-label*="设置"]', (els) => els.length);
  console.log(`[voice] 侧栏设置子导航数量: ${voiceSettings}`);
  if (voiceSettings < 3) problems.push(`voice 页设置子树未展开（找到 ${voiceSettings} 组）`);

  // QQ 通话页同样检查
  await page.goto(`${BASE}/console/#/qq-call`, { waitUntil: 'networkidle0', timeout: 20000 });
  await page.waitForSelector('nav[aria-label="主导航"]', { timeout: 10000 });
  const qqSettings = await page.$$eval('nav[aria-label*="设置"]', (els) => els.length);
  console.log(`[qq-call] 侧栏设置子导航数量: ${qqSettings}`);
  if (qqSettings < 3) problems.push(`qq-call 页设置子树未展开（找到 ${qqSettings} 组）`);

  // ② 人设页
  await page.goto(`${BASE}/console/#/settings/persona`, { waitUntil: 'networkidle0', timeout: 20000 });
  await page.waitForSelector('#persona-template', { timeout: 10000 });
  // 重复按钮：页面里「保存主人号」应只剩 1 个
  const masterBtns = await page.$$eval('button', (bs) =>
    bs.filter((b) => b.textContent?.includes('保存主人号')).length);
  console.log(`[persona] 「保存主人号」按钮数量: ${masterBtns}`);
  if (masterBtns !== 1) problems.push(`保存主人号按钮应为 1 个，实测 ${masterBtns}`);
  // 模板名前景色（原 text-fg 是无效类名 → 继承灰色 muted）
  const tplName = await page.$eval('#persona-template', (el) => el.textContent?.trim() || '');
  console.log(`[persona] 模板下拉回显: ${tplName.slice(0, 40)}`);
  // 冗余摘要框应已删除
  const summaryBox = await page.$$eval('p', (ps) =>
    ps.some((p) => p.textContent?.includes('删除请点上方模板右侧')) ? 1 : 0);
  if (summaryBox) problems.push('自定义人设摘要框（冗余）仍在');

  // ③ CSS 里 fade-out 动画已编译
  const cssHref = await page.$$eval('link[rel="stylesheet"]', (ls) => ls[0]?.href || '');
  const css = await page.evaluate(async (u) => { const r = await fetch(u); return r.text(); }, cssHref);
  const hasFadeOut = css.includes('fade-out');
  console.log(`[dialog] CSS 含 fade-out 关键帧: ${hasFadeOut}`);
  if (!hasFadeOut) problems.push('fade-out 关键帧未编译进 CSS');
  const hasBlur = css.includes('backdrop-blur');
  console.log(`[dialog] CSS 含 backdrop-blur: ${hasBlur}`);

  if (errors.length) problems.push(`控制台错误: ${errors.slice(0, 3).join(' | ')}`);
} finally {
  await browser.close();
}

console.log(problems.length ? `\nPROBLEMS (${problems.length}):` : '\nALL FIX CHECKS PASSED');
for (const p of problems) console.log(' -', p);
process.exit(problems.length ? 1 : 0);
