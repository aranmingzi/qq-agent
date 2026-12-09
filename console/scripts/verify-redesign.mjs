#!/usr/bin/env node
/**
 * 全面交互重构端到端验收脚本：
 * 默认直接静态托管最新构建产物 ../ui-console（基路径 /console/），避免误连到旧版本运行实例；
 * 也可传入自定义 URL（如 node scripts/verify-redesign.mjs http://127.0.0.1:3210/console/）。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '../../ui-console');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

let server = null;
let BASE = (process.argv[2] || process.env.CONSOLE_BASE || '').replace(/\/$/, '');

if (!BASE) {
  server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    let rel = u.pathname;
    if (rel === '/console' || rel === '/console/') rel = '/console/index.html';
    if (rel.startsWith('/console/')) {
      const sub = rel.slice('/console/'.length);
      const file = path.resolve(DIST_DIR, sub);
      if (file.startsWith(DIST_DIR) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        const ext = path.extname(file);
        res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
        return fs.createReadStream(file).pipe(res);
      }
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  BASE = `http://127.0.0.1:${addr.port}/console`;
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-crash-reporter', '--disable-dev-shm-usage'],
});

const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 920 });
page.on('dialog', (dialog) => void dialog.accept());

const failures = [];
const pageErrors = [];
const failedAssets = [];

page.on('pageerror', (err) => pageErrors.push(err.message));
page.on('requestfailed', (req) => {
  const url = req.url();
  if (url.includes('/api/') || req.failure()?.errorText === 'net::ERR_ABORTED') return;
  failedAssets.push(`${url} — ${req.failure()?.errorText ?? ''}`);
});
page.on('response', (res) => {
  const url = res.url();
  if (url.includes('/console/assets/') && res.status() >= 400) {
    failedAssets.push(`${url} — HTTP ${res.status()}`);
  }
});

function check(name, ok, detail = '') {
  if (ok) console.log(`✓ ${name}`);
  else {
    console.error(`✗ ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
  }
}

async function nav(hash) {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
  await new Promise((r) => setTimeout(r, 450));
}

try {
  await page.goto(`${BASE}/?mode=demo#/`, { waitUntil: 'networkidle0', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 500));

  // 1. 极简 5 入口侧边栏 + 顶栏净化
  const navLabels = await page.$$eval('aside nav a', (els) => els.map((e) => e.textContent?.trim()));
  check(
    '侧边栏收敛为 5 大一级工作台',
    JSON.stringify(navLabels) === JSON.stringify(['首页', '通话与声音', '角色与记忆', '聊天动态', '偏好与连接']),
    JSON.stringify(navLabels),
  );

  const headerText = await page.$eval('header', (el) => el.textContent || '');
  check(
    '顶栏已移除常驻「演示数据」与「旧版控制台」噪音',
    !headerText.includes('演示数据') && !headerText.includes('旧版控制台'),
    headerText,
  );

  // 2. 伴侣首页
  const homeText = await page.evaluate(() => document.body.innerText);
  check(
    '伴侣首页渲染核心陪伴卡片与语音通话入口',
    homeText.includes('语音通话') && homeText.includes('最近互动') && homeText.includes('待处理小事'),
  );

  // 3. 全局一键隐私 / 录屏模式（Ctrl+Shift+P）
  await page.keyboard.down('Control');
  await page.keyboard.down('Shift');
  await page.keyboard.press('KeyP');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Control');
  await new Promise((r) => setTimeout(r, 250));
  const privacyActiveText = await page.evaluate(() => document.body.innerText);
  check(
    'Ctrl+Shift+P 一键开启全局隐私 / 录屏模式并脱敏群名',
    privacyActiveText.includes('隐私 / 录屏模式已开启') && !privacyActiveText.includes('周末摸鱼小队'),
  );

  // 关闭隐私模式
  await page.click('button[aria-label="关闭隐私模式"]');
  await new Promise((r) => setTimeout(r, 200));
  const reopenedBtn = await page.$('button[aria-label="开启隐私模式"]');
  const mainTextAfterOff = await page.$eval('main', (el) => el.textContent || '');
  check(
    '顶栏按钮一键退出隐私模式并恢复群名',
    Boolean(reopenedBtn) && mainTextAfterOff.includes('周末摸鱼小队'),
  );

  // 4. Ctrl+K 快捷命令面板
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyK');
  await page.keyboard.up('Control');
  await new Promise((r) => setTimeout(r, 250));
  const paletteOpen = await page.$('input[placeholder*="搜索页面"]');
  check('Ctrl+K 唤起全局快捷命令面板', Boolean(paletteOpen));
  if (paletteOpen) {
    await paletteOpen.type('语音');
    await new Promise((r) => setTimeout(r, 150));
    const optionCount = await page.$$eval('[role="option"]', (els) => els.length);
    check('命令面板关键词过滤正常', optionCount > 0, `匹配 ${optionCount} 项`);
    await page.keyboard.press('Escape');
    await new Promise((r) => setTimeout(r, 150));
  }

  // 5. 通话与声音（3 分栏 + 拆解后的声音与唱歌 3 分区）
  await nav('/voice');
  await new Promise((r) => setTimeout(r, 350));
  const voiceText = await page.evaluate(() => document.body.innerText);
  check('通话与声音：语音通话舞台与实时字幕渲染', voiceText.includes('开始通话') && voiceText.includes('实时字幕'));

  await nav('/voice/qq-call');
  await new Promise((r) => setTimeout(r, 350));
  const qqCallText = await page.evaluate(() => document.body.innerText);
  check('通话与声音：QQ 接听电话渲染', qqCallText.includes('QQ 接听电话'));

  await nav('/voice/studio');
  await new Promise((r) => setTimeout(r, 450));
  const studioText = await page.evaluate(() => document.body.innerText);
  check(
    '通话与声音：声音与唱歌三分区切换器渲染',
    studioText.includes('说话声音') && studioText.includes('唱歌与队列') && studioText.includes('进阶引擎与训练'),
  );

  // 6. 角色与记忆
  await nav('/persona');
  await new Promise((r) => setTimeout(r, 450));
  const personaText = await page.evaluate(() => document.body.innerText);
  check('角色与记忆：人设与性格渲染且已去除旧版按钮', personaText.includes('人设与性格') && !personaText.includes('旧版设置'));

  // 7. 聊天动态 + 内嵌决策诊断抽屉
  await nav('/chats');
  await new Promise((r) => setTimeout(r, 500));
  const chatsText = await page.evaluate(() => document.body.innerText);
  check(
    '聊天动态：消息流与「为什么回/没回」入口渲染',
    chatsText.includes('消息流') && chatsText.includes('思考过程') && chatsText.includes('为什么回/没回'),
  );

  // 验证右侧消息流默认贴底显示最新消息
  const scrollMetrics = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="archive-message-scroll"]');
    if (!el) return null;
    return {
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollTop: el.scrollTop,
      distance: el.scrollHeight - el.scrollTop - el.clientHeight,
    };
  });
  check(
    '聊天动态：右侧消息流默认自动滚动到底部显示最新消息',
    Boolean(scrollMetrics && scrollMetrics.distance <= 8 && (scrollMetrics.scrollHeight <= scrollMetrics.clientHeight || scrollMetrics.scrollTop > 0)),
    JSON.stringify(scrollMetrics),
  );

  const whyBtn = await page.evaluateHandle(() =>
    Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('为什么回/没回')),
  );
  if (whyBtn) {
    await whyBtn.asElement()?.click();
    await new Promise((r) => setTimeout(r, 250));
    const drawerVisible = await page.evaluate(() => document.body.innerText.includes('刚才为什么回 / 没回'));
    check('聊天动态：事发现场诊断抽屉正常打开', drawerVisible);
    await page.keyboard.press('Escape');
    await new Promise((r) => setTimeout(r, 150));
  }

  // 8. 偏好与连接：白名单默认明文可见 + 开发者选项收口
  await nav('/settings/chat');
  await new Promise((r) => setTimeout(r, 500));
  const allowText = await page.evaluate(() => document.body.innerText);
  check(
    '白名单默认明文展示真实群名（不再强锁打码）',
    allowText.includes('允许聊天的群和好友') && allowText.includes('相亲相爱一家龙'),
  );

  await nav('/settings/advanced?tab=dev');
  await new Promise((r) => setTimeout(r, 350));
  const devText = await page.evaluate(() => document.body.innerText);
  check('开发者选项收纳数据源切换（本地 / 演示）', devText.includes('数据源切换') && devText.includes('本地演示快照'));

  // 9. 旧路由平滑重定向兼容
  await nav('/sessions');
  await new Promise((r) => setTimeout(r, 300));
  check('旧路由 #/sessions 平滑重定向至 #/chats/runs', page.url().includes('#/chats/runs'), page.url());

  await nav('/snowluma');
  await new Promise((r) => setTimeout(r, 300));
  check('旧路由 #/snowluma 平滑重定向至 #/settings/qq', page.url().includes('#/settings/qq'), page.url());

  // 10. 桌面半屏（860px）自动折叠侧栏 + 无横向溢出
  await page.setViewport({ width: 860, height: 800 });
  await new Promise((r) => setTimeout(r, 300));
  const railWidth = await page.$eval('aside', (el) => Math.round(el.getBoundingClientRect().width));
  const halfOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
  check('桌面半屏（860px）侧边栏自动收起为 68px 图标轨', railWidth <= 72 && railWidth >= 60, `实际宽度 ${railWidth}px`);
  check('桌面半屏（860px）无横向溢出', !halfOverflow);

  // 11. 手机端（390px）自适应 + 无横向溢出
  await page.setViewport({ width: 390, height: 844 });
  await nav('/');
  await new Promise((r) => setTimeout(r, 350));
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
  const mobileMenuBtn = await page.$('button[aria-label="打开导航"]');
  check('手机端（390px）显示抽屉按钮且无横向溢出', Boolean(mobileMenuBtn) && !mobileOverflow);

  // 12. 零运行时报错 & 零资源 404
  check('全程零未捕获页面异常', pageErrors.length === 0, pageErrors.join(' | '));
  check('全程零静态资源加载失败', failedAssets.length === 0, failedAssets.join(' | '));
} finally {
  await browser.close();
  if (server) server.close();
}

if (failures.length > 0) {
  console.error(`\nFAIL: ${failures.length} 项未通过`);
  process.exitCode = 1;
} else {
  console.log('\n全部 19 项端到端交互验收通过！');
}
