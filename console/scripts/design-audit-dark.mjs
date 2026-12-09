// 深色模式审计：给 body 加 .dark 类后重跑同样的检查。
import puppeteer from 'puppeteer-core';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5173';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const routes = [
  ['sessions', 'sessions'],
  ['settings-persona', 'settings/persona'],
  ['archive', 'archive'],
  ['snowluma', 'snowluma'],
];

function hex(c) {
  if (!c) return null;
  const m = c.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
  if (!m) return null;
  return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
}
function lum({ r, g, b }) {
  const f = (v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(fg, bg) {
  const l1 = lum(fg);
  const l2 = lum(bg);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--force-device-scale-factor=1'],
});

const problems = [];
const findings = [];

try {
  for (const [name, hash] of routes) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 960, deviceScaleFactor: 1 });
    await page.goto(`${BASE}/#${hash}`, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 800));
    // 强制深色：html 加 .dark（项目用 .dark 类切换）
    await page.evaluate(() => {
      document.documentElement.classList.add('dark');
      // 若有主题持久化（localStorage），也写上防止被 React 覆盖
      try { localStorage.setItem('theme', 'dark'); } catch {}
    });
    await new Promise((r) => setTimeout(r, 500));

    const bodyBg = hex(await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
    findings.push(`[${name}] dark body bg rgb(${bodyBg.r},${bodyBg.g},${bodyBg.b})`);
    if (bodyBg.r < 60) {
      // 深色生效
    } else {
      problems.push(`[${name}] 深色未生效 body=${bodyBg.r},${bodyBg.g},${bodyBg.b}`);
    }

    // 对比度抽查（限量 30 元素/页）
    const els = await page.$$('body *');
    let checked = 0;
    for (const el of els) {
      if (checked >= 30) break;
      const info = await el.evaluate((e) => {
        const cs = getComputedStyle(e);
        const ownText = Array.from(e.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim());
        if (!ownText) return null;
        if (cs.display === 'none' || cs.visibility === 'hidden') return null;
        return { color: cs.color, fs: parseFloat(cs.fontSize), bg: cs.backgroundColor };
      });
      if (!info) continue;
      checked++;
      const fg = hex(info.color);
      const bg = hex(info.bg);
      if (!fg || !bg || bg.a === 0) continue;
      if (bg.a < 1) continue; // 半透明底跳过（本模式只验证令牌反转）
      const ratio = contrast(fg, bg);
      if (ratio < 4.5 && info.fs < 18.5) {
        const text = await el.evaluate((e) => e.textContent.trim().slice(0, 24));
        problems.push(`[${name}] dark 对比度 ${ratio.toFixed(2)} "${text}"`);
      }
    }
    await page.close();
  }
} finally {
  await browser.close();
}

console.log('=== DARK FINDINGS ===');
for (const f of findings) console.log(f);
console.log(`\n=== DARK PROBLEMS (${problems.length}) ===`);
for (const p of problems.slice(0, 20)) console.log(p);
if (!problems.length) console.log('（无）');
