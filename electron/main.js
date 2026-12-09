import { app, BrowserWindow, Tray, Menu, nativeImage, nativeTheme, session, clipboard, ipcMain } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { installCallMediaHandlers as installCallMedia } from '../src/call-media.js';
import { decideStartFailure, readFailureState, recordStartFailure, recordStartOk } from '../src/boot-rollback.js';
import { verifyCritical } from '../src/verify-payload.js';
// 终端日志脱敏：不展示群聊/好友信息（群名/群号/昵称/QQ号/正文），只留运行状态。
// 必须在 createApp 之前装，启动早期（单实例锁、integrity 等）的日志也一并覆盖。
import { installTerminalLogFilter } from '../src/terminal-log-filter.js';
installTerminalLogFilter();

app.setName('QQ Agent');
app.setAppUserModelId('com.qqagent.desktop');
app.disableHardwareAcceleration();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ICON_PNG = path.join(ROOT, 'assets', 'icon.png');
const ICON_ICO = path.join(ROOT, 'assets', 'icon.ico');
const APP_ICON = fs.existsSync(ICON_ICO) ? ICON_ICO : ICON_PNG;
// Electron 私有数据（缓存、GPU 缓存、单实例锁）落在哪里，两种情况必须一起处理：
//   · 版本化安装：启动器设了 QQ_AGENT_DATA_DIR，数据在安装根 data/ 下。
//     **不重定向的话，Electron 默认用 %APPDATA%\QQ Agent** —— 那么两个安装根
//     （比如用户留着的旧版和刚装的新版）会抢同一把单实例锁，表现是"双击没反应"。
//   · 便携版（包根有 portable.flag）：数据收回包内 data/electron，
//     换电脑直接拷文件夹，也不和同机另一副本抢锁。
// 顺序：先认 env，再认 portable.flag，都没有就保持 Electron 默认（开发树行为不变）。
{
  const dataDirEnv = String(process.env.QQ_AGENT_DATA_DIR || '').trim();
  const userDataDir = dataDirEnv
    ? path.join(dataDirEnv, 'electron')
    : (fs.existsSync(path.join(ROOT, 'portable.flag')) ? path.join(ROOT, 'data', 'electron') : '');
  if (userDataDir) {
    try {
      fs.mkdirSync(userDataDir, { recursive: true });
      app.setPath('userData', userDataDir);
    } catch (error) {
      console.warn('[userData] 重定向失败，退回默认目录：', error?.message);
    }
  }
}
// 新版 React 控制台是默认入口；QQAGENT_UI=legacy 可临时回退旧版。
const UI_PREFIX = process.env.QQAGENT_UI === 'legacy' ? '/legacy/' : '/console/';
const uiUrl = (port) => `http://127.0.0.1:${port}${UI_PREFIX}`;

let mainWindow = null;
let core = null;
let tray = null;
let quitting = false;

// ── 窗口地址解析 ────────────────────────────────────────────────────────────
// 🔴 白屏事故（2026-11-13，第二次复发）：core.start() 在单实例锁被拒时是
//   `return;`（返回 undefined），而 createWindow(port) 不做校验就往模板里塞，
//   拼出 "http://127.0.0.1:undefined/console/" → Chromium 判 ERR_INVALID_URL
//   → 窗口起来了但内容一片空白，并且 did-fail-load 每 1.5 秒重试一次同样的
//   非法 URL，永远白着。用户看到的就是「QQagent 进去白屏」。
//   两条独立闸：① 端口必须是合法数字才拿来拼 URL；② 拼出来之前先确实探到
//   有实例在应答 /api/health，否则宁可显示一张写清原因的页，也不给空白。
const PORT_MIN = 1;
const PORT_MAX = 65535;
const PORT_SCAN_SPAN = 10;   // 与 core.start() 的端口自适应窗口保持一致（basePort..basePort+9）

/** 端口是否是可以直接拼进 URL 的合法值。undefined / NaN / 0 / 负数是常见污染源。 */
function isValidPort(port) {
  const n = Number(port);
  return Number.isInteger(n) && n >= PORT_MIN && n <= PORT_MAX;
}

/** 探一个端口上的 /api/health，确认它确实是本产品、且报的端口就是它自己。 */
async function probeAgentAt(port) {
  if (!isValidPort(port)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: controller.signal,
      headers: { accept: 'application/json' }
    });
    if (!res.ok) return null;
    const body = await res.json();
    if (!body || body.appId !== 'com.qqagent.desktop') return null;
    // 以 body.port 为准：它由服务端 server.address() 得出，是它真正在听的那个口。
    return { port: isValidPort(body.port) ? Number(body.port) : Number(port), pid: body.pid, version: body.version };
  } catch {
    return null;   // 连不上 / 超时 / 不是 JSON —— 都当这个端口没实例
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 找一个已经在跑的本产品实例。
 * 用于「本进程没能成为服务宿主」的场景（单实例锁被拒、端口全被占）。
 * 按配置端口起的自适应窗口逐个探，探不到返回 null —— 由调用方决定显示什么。
 */
async function findRunningAgentPort() {
  let base = 3210;
  try {
    base = Number(core?.getConfig()?.server?.port) || 3210;
  } catch { /* 配置读不出来就用默认口 */ }
  if (!isValidPort(base)) base = 3210;
  for (let p = base; p < base + PORT_SCAN_SPAN; p += 1) {
    const hit = await probeAgentAt(p);
    if (hit) return hit.port;
  }
  return null;
}

/** 兜底页面：不打 URL、不重试，把「为什么没起来」写在脸上，并给一颗重试按钮。 */
function errorPageUrl({ title, detail }) {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>QQ Agent · ${title}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
    font:15px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;
    background:#f8fafc; color:#0f172a; }
  @media (prefers-color-scheme: dark) { body { background:#080b11; color:#e2e8f0; } }
  .card { max-width:640px; padding:32px 36px; border-radius:14px; background:rgba(127,127,127,.06);
    border:1px solid rgba(127,127,127,.18); }
  h1 { margin:0 0 12px; font-size:18px; }
  p { margin:0 0 10px; opacity:.82; white-space:pre-wrap; }
  code { font-family:ui-monospace,Consolas,monospace; font-size:13px; opacity:.9; }
  button { margin-top:16px; padding:8px 18px; border-radius:8px; border:1px solid rgba(127,127,127,.35);
    background:rgba(127,127,127,.1); color:inherit; font-size:14px; cursor:pointer; }
</style></head><body><div class="card">
  <h1>${title}</h1><p>${detail}</p>
  <button onclick="location.reload()">重试</button>
</div></body></html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

// 单实例锁：正常双击只允许一个实例；但"重启"时 app.relaunch 会**先起新进程**，
// 旧进程还要 120ms 才退，新进程这时拿不到锁。早期写法直接 app.quit()，
// 结果"重启"变成"静默关掉、再也起不来"（日志里只有 exit 0，没有任何输出，很难查）。
// 所以拿不到锁时先重试等旧进程释放，实在等不到才退。
const focusOnly = process.argv.includes('--focus-only');
let gotLock = app.requestSingleInstanceLock();
if (!gotLock && !focusOnly) {
  for (let i = 0; i < 24 && !gotLock; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    gotLock = app.requestSingleInstanceLock();
  }
  if (gotLock) console.log('[lock] 重启中：等旧实例释放后拿到单实例锁');
}
if (!gotLock) {
  console.warn('[lock] 已有实例在运行，本进程退出');
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

function applyAutoStart() {
  if (!core) return;
  const cfg = core.getConfig();
  // 开机自启走谁：版本化安装里必须走 launcher（它负责读指针、健康检查、失败回退）。
  // 直接挂 electron.exe + 版本目录的话，等于绕过了整套判据 —— 起不来就只是"开机会员无反应"。
  const installRoot = String(process.env.QQAGENT_INSTALL_ROOT || '').trim();
  const launcherVbs = installRoot ? path.join(installRoot, 'launcher', 'QQAgent.vbs') : '';
  const useLauncher = launcherVbs && fs.existsSync(launcherVbs);
  app.setLoginItemSettings({
    openAtLogin: !!cfg.server?.autoStart,
    path: useLauncher ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe') : process.execPath,
    args: useLauncher ? ['//B', launcherVbs] : [ROOT]
  });
}

function showWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    // Windows 前台焦点保护下，后台进程单调 focus() 往往只在任务栏闪一下；
    // 瞬时置顶再取消能稳妥把窗口拉到最前面，同时不粘顶。
    if (process.platform === 'win32') {
      try {
        mainWindow.setAlwaysOnTop(true);
        mainWindow.setAlwaysOnTop(false);
      } catch { /* ignore */ }
    }
    if (typeof mainWindow.moveTop === 'function') {
      try { mainWindow.moveTop(); } catch { /* ignore */ }
    }
    mainWindow.focus();
    return;
  }
  createWindow(core?.lastPort ?? 3210);
}

function titleBarOverlayFor(isDark) {
  return {
    color: isDark ? '#141312' : '#FAF9F7',
    symbolColor: isDark ? '#EBE9E6' : '#1C1917',
    height: 52,
  };
}

function sendTrayAction(action) {
  showWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const dispatch = () => {
    try { mainWindow?.webContents.send('desktop:tray-action', action); } catch { /* ignore */ }
  };
  if (mainWindow.webContents.isLoading()) {
    mainWindow.webContents.once('did-finish-load', dispatch);
  } else {
    dispatch();
  }
}

ipcMain.on('desktop:theme-overlay', (_event, resolvedTheme) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const isDark = resolvedTheme === 'dark';
  try {
    mainWindow.setBackgroundColor(isDark ? '#141312' : '#FAF9F7');
    if (process.platform === 'win32' && typeof mainWindow.setTitleBarOverlay === 'function') {
      mainWindow.setTitleBarOverlay(titleBarOverlayFor(isDark));
    }
  } catch { /* 老版本或无覆盖栏时忽略 */ }
});

function createTray() {
  const icon = nativeImage.createFromPath(APP_ICON);
  tray = new Tray(icon);
  tray.setToolTip('QQ Agent');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主界面', click: () => showWindow() },
    { label: '发起语音通话', click: () => sendTrayAction('open-voice') },
    { label: '切换隐私 / 录屏模式', click: () => sendTrayAction('toggle-privacy') },
    {
      label: '暂停 / 恢复机器人',
      click: () => {
        if (!core) return;
        core.orchestrator.setPaused(!core.orchestrator.paused);
      }
    },
    { type: 'separator' },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: !!core?.getConfig().server?.autoStart,
      click: (item) => {
        if (!core) return;
        core.updateConfig({ server: { autoStart: item.checked } });
        applyAutoStart();
      }
    },
    { type: 'separator' },
    {
      label: '重启 QQ Agent',
      click: () => {
        if (!core) return;
        Promise.resolve(core.restart({ reason: '托盘菜单' })).catch((error) => {
          console.error('[tray] restart failed:', error);
        });
      }
    },
    { type: 'separator' },
    {
      label: '退出 QQ Agent',
      click: () => {
        quitting = true;
        app.quit();
      }
    }
  ]));
  tray.on('double-click', () => showWindow());
}

/**
 * 编辑菜单（Electron 角色项）：保证 Ctrl/Cmd + C/V/X/A/Z 在输入框、消息区都能用。
 * 菜单栏本身由 BrowserWindow 的 autoHideMenuBar 隐藏，不占界面（按 Alt 才会露出来）。
 */
function installEditMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    }
  ]));
}

/**
 * 给「耳朵」开口子：允许渲染进程用 getDisplayMedia 抓系统混音（loopback）。
 *
 * 逻辑本体在 src/call-media.js（那边能用假 session 真跑测试，
 * 这里只负责把 Electron 的 session 递进去）。
 */
function installCallMediaHandlers() {
  const handlers = installCallMedia({
    session: session.defaultSession,
    log: (...args) => console.log(...args)
  });
  console.log('[通话] 媒体权限处理器已安装（loopback 系统混音采集）');
  return handlers;
}

/** 右键菜单：Electron 默认没有，所以"右键复制/粘贴"必须自己挂。 */
function attachContextMenu(win) {
  win.webContents.on('context-menu', (_event, params) => {
    const items = [];
    const hasSelection = String(params.selectionText || '').trim().length > 0;
    if (params.isEditable) {
      items.push({ role: 'cut', label: '剪切', enabled: params.editFlags ? params.editFlags.canCut : true });
      items.push({ role: 'copy', label: '复制', enabled: params.editFlags ? params.editFlags.canCopy : true });
      items.push({ role: 'paste', label: '粘贴', enabled: params.editFlags ? params.editFlags.canPaste : true });
      items.push({ type: 'separator' });
      items.push({ role: 'selectAll', label: '全选' });
    } else if (hasSelection) {
      items.push({ role: 'copy', label: '复制' });
      items.push({
        label: '复制（去掉换行）',
        click: () => clipboard.writeText(String(params.selectionText).replace(/\s*\n\s*/g, ' '))
      });
      items.push({ type: 'separator' });
      items.push({ role: 'selectAll', label: '全选' });
    } else {
      items.push({ role: 'selectAll', label: '全选' });
    }
    Menu.buildFromTemplate(items).popup({ window: win });
  });
}

function createWindow(port) {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;

  // 端口非法就不拼 URL。以前这里直接把 undefined 塞进模板，Chromium 抛
  // ERR_INVALID_URL，窗口白着，did-fail-load 又每 1.5 秒重试同一个非法地址。
  // 现在改成：非法/缺失 → 先去找已在跑的实例；还找不到就显示一张说明页。
  const windowPort = isValidPort(port) ? Number(port) : null;

  const isDark = nativeTheme.shouldUseDarkColors;
  const preloadPath = path.join(__dirname, 'preload.cjs');
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 760,
    minHeight: 600,
    title: 'QQ Agent',
    backgroundColor: isDark ? '#141312' : '#FAF9F7',
    ...(process.platform === 'win32'
      ? { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlayFor(isDark) }
      : {}),
    autoHideMenuBar: true,
    icon: APP_ICON,
    show: false,
    webPreferences: {
      preload: fs.existsSync(preloadPath) ? preloadPath : undefined,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  installEditMenu();
  attachContextMenu(mainWindow);
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow) return;
    mainWindow.show();
    mainWindow.focus();
  });
  // 只有「目标端口已知且合法」时才允许自动重试。
  // 端口都拿不到的时候重试是没有意义的空转（旧行为就是在这里无限刷同一行错）。
  const retryable = () => (isValidPort(mainWindow.__qqPort) ? mainWindow.__qqPort : null);
  mainWindow.webContents.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
    // 子框架失败（一个图标、一个懒加载分包）不该触发整页重载。
    if (isMainFrame === false) {
      console.warn('[window] subframe load failed:', code, desc, url);
      return;
    }
    console.error('[window] load failed:', code, desc, url);
    const target = retryable();
    if (target == null) {
      // 没有可重试的合法端口：换一张说明页，别对着白屏空转。
      loadWindowPage(mainWindow, errorPageUrl({
        title: 'QQ Agent 没有起来',
        detail: '服务没有监听任何端口，窗口没有可加载的地址。\n请查看日志里的 [boot] / [qq] 行，或点击下面的重试。'
      }));
      return;
    }
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        loadWindowPage(mainWindow, uiUrl(target));
      }
    }, 1500);
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[window] renderer gone:', JSON.stringify(details));
  });
  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 2) console.log(`[renderer] ${message} (${sourceId}:${line})`);
  });
  mainWindow.on('close', (event) => {
    if (!quitting && core?.getConfig().server?.closeToTray !== false) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  if (windowPort != null) {
    loadWindowPage(mainWindow, uiUrl(windowPort));
  } else {
    // 没有端口 → 异步找已在跑的实例；找不到就上说明页。
    // 窗口先建出来（用户至少能看到界面在），内容稍后填。
    void resolveAndLoad(mainWindow);
  }
  return mainWindow;
}

/** 统一的载入出口：记住当前端口，便于 did-fail-load 判断能不能重试。 */
function loadWindowPage(win, url) {
  if (!win || win.isDestroyed()) return;
  const match = /^http:\/\/127\.0\.0\.1:(\d+)\//.exec(url);
  win.__qqPort = match ? Number(match[1]) : null;
  win.loadURL(url).catch((error) => {
    console.error('[window] loadURL failed:', error?.message ?? error, url);
  });
}

/**
 * 没有拿到端口时的补救路径。
 * 这里才是「白屏」真正被消灭的地方：
 *   ① 本机上已有别的实例在服务（单实例锁被拒 / headless 先起）→ 直接接上它；
 *   ② 都没有 → 显示说明页 + 重试按钮，而不是让 Chromium 去加载 undefined。
 */
async function resolveAndLoad(win) {
  const found = await findRunningAgentPort();
  if (!win || win.isDestroyed()) return;
  if (found) {
    console.log(`[window] 本进程没成为服务宿主，接上已在运行的实例：port ${found}`);
    loadWindowPage(win, uiUrl(found));
    return;
  }
  console.error('[window] 既没有本进程端口，也没有已运行的实例 —— 显示说明页');
  loadWindowPage(win, errorPageUrl({
    title: 'QQ Agent 后端没有起来',
    detail: '这个窗口连不上本机的服务端口（3210 起）。\n常见原因：\n · 上一次退出没退干净，端口被残留进程占着\n · data/ 目录不可写，启动在更早的步骤就失败了\n完整原因在日志的 [boot] / [qq] / [startup failed] 行。'
  }));
}

app.whenReady().then(async () => {
  if (!gotLock) return;
  try {
    // 启动抽样校验：只核对关键文件（入口 + 校验器自身），发现被改只告警不阻断 ——
    // 装机后真要全量核对（O(载荷大小)）交给 scripts/diag.mjs 第⑧节。
    // 不阻断原因：开发树运行本就没有清单，这里必须容忍"无签名"这一正常态。
    try {
      // 版本化安装：清单相对安装根，程序在 versions/<v>/app/ 里，所以要拿安装根当校验根、
      // 再带上版本前缀去比关键文件。开发树/便携版没有 QQAGENT_INSTALL_ROOT，行为不变。
      const installRoot = String(process.env.QQAGENT_INSTALL_ROOT || '').trim();
      let versionForPrefix = '';
      if (installRoot) {
        try { versionForPrefix = String(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))?.version || ''); } catch {}
      }
      const crit = installRoot && versionForPrefix
        ? await verifyCritical(installRoot, { prefix: 'versions/' + versionForPrefix + '/app/' })
        : await verifyCritical(ROOT);
      if (crit.signed && !crit.ok) {
        console.warn('[integrity] ⚠️ 关键文件被篡改：' + (crit.bad || []).join('、'));
      }
    } catch (error) {
      console.warn('[integrity] 启动抽样校验异常（不阻断启动）：', error?.message ?? error);
    }
    // UIA 死锁防护（2026-11-01 真机事故）：QQ 等外部进程被强杀时，其挂起的
    // UIA 跨进程 COM 调用会变孤儿，Chromium 主线程在 UIAutomationCore 里
    // 死等 ALPC 回复 → 整个进程 hung。禁用 renderer 侧无障碍树能显著降低
    // 主窗口作为 UIA provider 的暴露面（面板不需要屏幕阅读器支持）。
    app.commandLine.appendSwitch('disable-renderer-accessibility');
    await session.defaultSession.setProxy({ mode: 'direct' });
    // 语音通话的「耳朵」要抓系统混音，必须先把 display-capture 的权限口子开对。
    // 放在 createApp 之前：控制台页面一起来就可能要开麦。
    try {
      installCallMediaHandlers();
    } catch (error) {
      console.warn('[call] 媒体权限处理器安装失败（语音通话的耳朵会不可用）：', error?.message ?? error);
    }
    const { createApp } = await import('../src/app.js');
    core = createApp({
      log: (...args) => console.log(...args),
      showWindowHook: () => showWindow(),
      // 面板/托盘点"重启"时由 core.restart() 调用：停服完成后 Electron 自己换一个新进程。
      // 注意：core.restart() 已经先布了外部看守（armRestartWatchdog），这里 hook 是
      // 优雅路径；若本函数没跑完（主线程被 UIA 挂死等），看守 30s 后兜底强杀重启。
      restartHook: () => {
        quitting = true;
        const args = process.argv.slice(1);
        try {
          console.log('[restart] 交给 Electron 换进程，args =', JSON.stringify(args));
          app.relaunch(args.length ? { args } : {});
        } catch (error) {
          console.error('[restart] app.relaunch failed:', error);
        }
        // 立刻退：拖得越久，主线程撞上跨进程死锁的窗口越大。
        // 单实例锁的等待逻辑（24×250ms 重试）由新进程自己处理，不需要这里让路。
        setTimeout(() => app.exit(0), 100);
      }
    });
    const startResult = await core.start();
    // start() 成功返回端口数字；单实例锁被拒返回 { ok:false, refused:true, port:null, ... }。
    // 两种形态都要认 —— 只认数字会让拒绝路径拿到 NaN 并继续往下走（旧白屏事故）。
    const startedPort = typeof startResult === 'number'
      ? startResult
      : Number(startResult?.port ?? NaN);
    const refused = Boolean(startResult && typeof startResult === 'object' && startResult.refused);
    core.lastPort = isValidPort(startedPort) ? Number(startedPort) : null;
    // P2-8（2026-11-02，学 Estrella rollback.mjs）：启动成功清零失败计数。
    // 只在**真的拿到了端口**时清零 —— 被拒绝不是"启动成功"，清零会让连续失败计数失真。
    if (core.lastPort != null) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        recordStartOk(process.env.QQ_AGENT_DATA_DIR || path.join(ROOT, 'data'), String(pkg?.version || ''));
      } catch { /* 计数失败不影响启动 */ }
    } else {
      console.warn(
        refused
          ? `[boot] 单实例锁被已有实例拒绝${startResult?.ownerPid ? `（占用 pid ${startResult.ownerPid}）` : ''} —— 窗口将接上已运行实例或显示说明页`
          : '[boot] core.start() 没有返回可用端口 —— 窗口将接上已运行实例或显示说明页'
      );
      // 端口没拿到时 Electron 的单实例锁也要兜一层：
      // 若本进程其实没拿到 requestSingleInstanceLock，就不该再建窗口去抢焦点。
      // （正常双击路径已在上面的 lock 分支里 return，这里是防御性兜底。）
    }
    applyAutoStart();
    createWindow(core.lastPort);
    createTray();
  } catch (error) {
    console.error('[electron] startup failed:', error);
    // P2-8：计数 + 判定 —— 连续失败要喊出来，不能只闪退。无版本化目录可切，
    // rollback 现阶段等价 terminal + 提示回退旧安装包。
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      const version = String(pkg?.version || '');
      const dataDir = process.env.QQ_AGENT_DATA_DIR || path.join(ROOT, 'data');
      const state = readFailureState(dataDir);
      const verdict = decideStartFailure({ current: version, previous: state.lastVersion, failures: state.failures });
      recordStartFailure(dataDir, version);
      if (verdict.action === 'rollback') {
        console.error(`[boot] ⛔ ${verdict.reason}（v${version}）—— 重启救不了：请回退到上一个能用的安装包，或携带日志反馈。`);
      } else if (verdict.action === 'terminal') {
        console.error(`[boot] ⛔ ${verdict.reason} —— 请携带日志反馈。`);
      } else {
        console.error(`[boot] ${verdict.reason}。再失败一次将升级处理。`);
      }
    } catch { /* 判定失败不影响退出 */ }
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && quitting) app.quit();
});

// 退出前要**等** stop() 跑完再退。
// ★ 原来这里是 `try { core?.stop(); }` —— 不 await。app.stop() 头一件事就是
//   `await stopRvcService()` / `await stopGsvService()`，全是异步 taskkill。
//   before-quit 一返回 Electron 就往下走，那些 await 后面的代码根本没机会跑，
//   结果：角色本音（python api_v2.py）、RVC 全变成孤儿进程留在后台占着 9880/3211。
//   下次启动时旧进程还在加载（端口没绑上）→ 又拉起一个 → 两个 cold-start
//   抢 2~3GB → 一个 DefaultCPUAllocator OOM、一个 [Errno 10048]。
//   所以这里必须 preventDefault + await，收干净了再用 app.exit() 真退。
let stopping = false;
app.on('before-quit', (event) => {
  quitting = true;
  if (stopping) return;
  stopping = true;
  event.preventDefault();
  (async () => {
    try {
      // 兜底超时：某个子服务卡死也不能让"退出"变成"关不掉"
      await Promise.race([
        Promise.resolve(core?.stop()),
        new Promise((resolve) => setTimeout(resolve, 8000))
      ]);
    } catch { /* 退出路径不纠结 */ }
    app.exit(0);
  })();
});
