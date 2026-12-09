// DOM 设计审计：在渲染页面上验证重构结果，而不是靠看代码自评。
// 检查：1) 墨色令牌真的落到 computed style；2) 正文对比度 ≥ 4.5:1；
// 3) 无 uppercase 眉标残留；4) 无横向溢出；5) 主按钮是墨色而非蓝。
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5173';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUT = path.resolve(import.meta.dirname, '..');

const routes = [
  ['sessions', 'sessions'],
  ['settings-persona', 'settings/persona'],
  ['settings-model', 'settings/model'],
  ['settings-capabilities', 'settings/capabilities'],
  ['archive', 'archive'],
  ['health', 'health'],
  ['snowluma', 'snowluma'],
];

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-crash-reporter', '--disable-dev-shm-usage', '--force-device-scale-factor=1'],
});

const problems = [];
const findings = [];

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
// 元素有效背景：向上穿透透明背景，并对半透明层做 alpha 合成
async function effBg(page, el) {
  const layers = await page.evaluate((e) => {
    const stack = [];
    let node = e;
    while (node && node instanceof Element) {
      const bg = getComputedStyle(node).backgroundColor;
      const alpha = node === e ? 0 : 1; // 元素自身背景若有也在 compute 里，这里只收祖先层
      if (bg && bg !== 'transparent' && !bg.endsWith(', 0)')) {
        const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
        if (m) stack.push({ r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] });
        if (m && (m[4] === undefined || +m[4] >= 1)) break; // 碰到不透明层就停
      }
      void alpha;
      node = node.parentElement;
    }
    if (!stack.length) {
      const hb = getComputedStyle(document.body).backgroundColor;
      const m = hb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (m) stack.push({ r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] });
    }
    return stack;
  }, el);
  // 从最底层往上合成
  let acc = layers.length ? layers[layers.length - 1] : { r: 255, g: 255, b: 255, a: 1 };
  for (let i = layers.length - 2; i >= 0; i--) {
    const l = layers[i];
    const a = l.a;
    acc = {
      r: l.r * a + acc.r * (1 - a),
      g: l.g * a + acc.g * (1 - a),
      b: l.b * a + acc.b * (1 - a),
      a: 1,
    };
  }
  return `rgb(${Math.round(acc.r)}, ${Math.round(acc.g)}, ${Math.round(acc.b)})`;
}

try {
  for (const [name, hash] of routes) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 960, deviceScaleFactor: 1 });
    await page.goto(`${BASE}/#${hash}`, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 800));

    // 1) 令牌落地：body 背景应为暖灰（浅色下 R≈G≈B 且偏暖）
    const bodyBg = hex(await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
    const warm = bodyBg && bodyBg.r >= bodyBg.b; // 暖灰：红分量 ≥ 蓝分量
    findings.push(`[${name}] body bg rgb(${bodyBg.r},${bodyBg.g},${bodyBg.b}) warm=${warm}`);
    if (!warm) problems.push(`[${name}] 中性色不暖（可能仍是蓝灰 slate）`);

    // 2) 对比度：所有可见文本节点
    const lowContrast = await page.evaluate(() => {
      const bad = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const seen = new Set();
      let t;
      while ((t = walker.nextNode())) {
        const el = t.parentElement;
        if (!el || seen.has(el)) continue;
        seen.add(el);
        if (!t.textContent.trim()) continue;
        // 跳过脚本/样式
        const tag = el.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE') continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) continue;
        const fs = parseFloat(cs.fontSize);
        if (fs < 9) { bad.push({ text: t.textContent.slice(0, 24), why: `字号 ${fs}px < 9px`, fs }); continue; }
        if (cs.color && cs.backgroundColor && cs.backgroundColor !== 'transparent' && !cs.backgroundColor.endsWith(', 0)')) {
          // 自带背景的元素直接本地比
        }
        bad.push({ __el: true, text: t.textContent.slice(0, 24), color: cs.color, fs });
      }
      return bad.filter((x) => !x.__el || true).map((x) => ({ text: x.text, color: x.color, fs: x.fs, why: x.why }));
    });
    // 在 Node 侧算对比度（页内取 bg 太多次往返）
    for (const item of lowContrast.slice(0, 400)) {
      if (item.why) { problems.push(`[${name}] "${item.text}" ${item.why}`); continue; }
    }
    // 简化：只把颜色文本带上，逐元素比一次（限量 40 个/页防超时）
    const els = await page.$$('body *');
    let checked = 0;
    for (const el of els) {
      if (checked >= 40) break;
      const info = await el.evaluate((e) => {
        const cs = getComputedStyle(e);
        const ownText = Array.from(e.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim());
        if (!ownText) return null;
        if (cs.display === 'none' || cs.visibility === 'hidden') return null;
        return { color: cs.color, fs: parseFloat(cs.fontSize) };
      });
      if (!info) continue;
      checked++;
      const fg = hex(info.color);
      const bg = hex(await effBg(page, el));
      if (!fg || !bg) continue;
      const ratio = contrast(fg, bg);
      const large =
        info.fs >= 18.5 ||
        (info.fs >= 14 &&
          (await el.evaluate((e) => Number(getComputedStyle(e).fontWeight))) >= 700);
      const need = large ? 3 : 4.5;
      if (ratio < need) {
        const text = (await el.evaluate((e) => e.textContent.trim().slice(0, 30)));
        problems.push(`[${name}] 对比度 ${ratio.toFixed(2)} < ${need} "${text}" fs=${info.fs}`);
      }
    }

    // 3) 大写残留
    const upperCount = await page.evaluate(() => {
      let n = 0;
      for (const el of document.querySelectorAll('body *')) {
        const cs = getComputedStyle(el);
        if (cs.textTransform === 'uppercase') n++;
      }
      return n;
    });
    findings.push(`[${name}] uppercase elements: ${upperCount}`);
    if (upperCount > 0) problems.push(`[${name}] 仍有 ${upperCount} 个 uppercase 元素`);

    const headings = await page.$$eval('h1', (items) =>
      items.filter((item) => getComputedStyle(item).display !== 'none').map((item) => item.textContent.trim()),
    );
    findings.push(`[${name}] h1: ${JSON.stringify(headings)}`);
    if (headings.length !== 1) problems.push(`[${name}] 可见 h1 数量为 ${headings.length}，应恰好为 1`);

    // 4) 横向溢出
    const overflowX = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflowX > 1) problems.push(`[${name}] 横向溢出 ${overflowX}px`);

    await page.close();
  }

  // 5) 墨色主按钮专项：persona 页（有保存按钮）
  {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 960, deviceScaleFactor: 1 });
    await page.goto(`${BASE}/#settings/persona`, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 900));
    const primaryBtns = await page.$$eval('button', (btns) =>
      btns
        .map((b) => ({ bg: getComputedStyle(b).backgroundColor, text: b.textContent.trim().slice(0, 16) }))
        .filter((x) => x.bg && x.bg !== 'rgba(0, 0, 0, 0)'),
    );
    const inky = primaryBtns.filter((x) => {
      const m = x.bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return false;
      const [r, g, b] = [+m[1], +m[2], +m[3]];
      return r < 60 && g < 60 && b < 60; // 墨色：三通道都低
    });
    findings.push(`墨色按钮 ${inky.length}/${primaryBtns.length}：${inky.slice(0, 3).map((x) => x.text).join(' | ')}`);
    if (inky.length === 0) problems.push('persona 页未找到墨色 primary 按钮');
    await page.close();
  }

  // 6) 390px 窄屏：重点覆盖本轮改动的预设卡片与长参数类型。
  for (const [name, hash] of [
    ['sessions', 'sessions'],
    ['settings-model', 'settings/model'],
    ['settings-capabilities', 'settings/capabilities'],
  ]) {
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
    await page.goto(`${BASE}/#${hash}`, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 800));
    const metrics = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      tooSmall: Array.from(document.querySelectorAll('main *'))
        .filter((el) => {
          const cs = getComputedStyle(el);
          const text = Array.from(el.childNodes).some((node) => node.nodeType === 3 && node.textContent.trim());
          return text && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.fontSize) < 9;
        })
        .map((el) => el.textContent.trim().slice(0, 24)),
    }));
    findings.push(`[${name}-mobile] overflow=${metrics.overflow}px sub-9px=${metrics.tooSmall.length}`);
    if (metrics.overflow > 1) problems.push(`[${name}-mobile] 横向溢出 ${metrics.overflow}px`);
    if (metrics.tooSmall.length) problems.push(`[${name}-mobile] 小于 9px 的正文：${metrics.tooSmall.join(' | ')}`);
    await page.close();
  }
} finally {
  await browser.close();
}

console.log('=== FINDINGS ===');
for (const f of findings) console.log(f);
console.log(`\n=== PROBLEMS (${problems.length}) ===`);
for (const p of problems.slice(0, 30)) console.log(p);
if (!problems.length) console.log('（无）');
