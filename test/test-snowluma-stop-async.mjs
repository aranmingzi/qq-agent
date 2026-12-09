// 停止/重启路径不许同步阻塞（2026-11-13）
//
// 事故形态：面板点「停止」→ /api/snowluma/stop → stopSnowluma()（同步）
//   → scanNativeSync（wmic + netstat + tasklist 三个 spawnSync，各 8s）
//   → killNativeSync（每个目标一次 taskkill spawnSync，15s）
//   → spawnSync(powershell) 兜底（再 15s）
// 加在一起最坏 30s+ 事件循环全冻：控制台所有请求、SSE、定时器、通话看门狗
// 一起停摆，用户看到的是「窗口开着、点哪都没反应」——和崩溃一样，但进程还活着。
//
// 为什么必须用测试钉住：这条路径平时跑得很快（干净机器上 <100ms），
// 只有在 QQ 进程树复杂 / UIA 调用卡壳 / wmic 慢的时候才暴露。
// 手工点一次是点不出来的，只能靠静态判据兜住。
//
// 用法：node test/test-snowluma-stop-async.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
const napcatSrc = fs.readFileSync(path.join(ROOT, 'src', 'napcat-process.js'), 'utf8');
// scanNative / killNative 本体在另一个文件里 —— 别拿 napcat-process.js 去切它们。
const scanSrc = fs.readFileSync(path.join(ROOT, 'src', 'napcat-scan-native.js'), 'utf8');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

/** 从源码里切出一个函数体（按缩进缩进的 `  function name(` 或 `  async function name(`）。 */
function bodyOf(src, name) {
  const re = new RegExp(`\\n  (?:async )?function ${name}\\(`);
  const m = re.exec(src);
  if (!m) return '';
  const start = m.index;
  // 找到下一个同缩进的 function / const 声明作为边界
  const rest = src.slice(start + 10);
  const next = /\n  (?:async )?function |\n  const [A-Za-z_$]+ = /.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

// ── 1. stopSnowluma 必须是 async ────────────────────────────────────────────
const stopIsAsync = /\n  async function stopSnowluma\(/.test(appSrc);
check('stopSnowluma 声明为 async', stopIsAsync, '同步版本会让停止按钮冻住整个服务');

const stopBody = bodyOf(appSrc, 'stopSnowluma');
check('能定位 stopSnowluma 函数体', stopBody.length > 0);

// ── 2. 它内部必须 await 异步版，不许调同步版 ────────────────────────────────
check(
  'stopSnowluma 调 stopNapcatProcessesAsync 并 await',
  /await\s+stopNapcatProcessesAsync\(/.test(stopBody),
  '必须走 spawn 版，spawnSync 会冻事件循环'
);
check(
  'stopSnowluma 不再调用同步 stopNapcatProcesses(',
  !/[^c]\bstopNapcatProcesses\(\s*\{/.test(stopBody),
  '同步版内部是 spawnSync + killNativeSync，最长 30s'
);

// ── 3. 路由必须 await 它 ────────────────────────────────────────────────────
// 不 await 拿到的是 Promise：result.stopped 恒为 undefined，面板永远显示"没关掉"。
const stopRoute = (() => {
  const i = appSrc.indexOf("pathname === '/api/snowluma/stop'");
  if (i < 0) return '';
  const end = appSrc.indexOf('\n      }', i);
  return appSrc.slice(i, end > 0 ? end : i + 1200);
})();
check('能定位 /api/snowluma/stop 路由', stopRoute.length > 0);
check(
  '/api/snowluma/stop 路由 await 了 stopSnowluma()',
  /await\s+stopSnowluma\(\)/.test(stopRoute),
  '漏 await 会让响应里 stopped 恒为 undefined'
);

// ── 4. restart 路径同样必须是异步 ───────────────────────────────────────────
const restartBody = (() => {
  const i = appSrc.indexOf('async function restart(');
  return i < 0 ? '' : appSrc.slice(i, i + 1200);
})();
check('能定位 restart 函数', restartBody.length > 0);
check(
  'restart 里 await 了 stopSnowluma*',
  /await\s+stopSnowluma(Async)?\(\)/.test(restartBody),
  '2026-11-01 真机事故：同步杀 QQ 树 + UIA 孤儿调用 = 永久卡死'
);

// ── 5. 兼容别名仍存在（restart 用它，语义可读性） ───────────────────────────
check(
  'stopSnowlumaAsync 仍可用（指向同一实现）',
  /const stopSnowlumaAsync = stopSnowluma/.test(appSrc) || /async function stopSnowlumaAsync\(/.test(appSrc),
  'restart() 调的是这个名字'
);

// ── 6. app.js 里不许再出现同步扫描/同步杀的调用 ─────────────────────────────
// 注释里提到函数名不算 —— 只查「调用形态」：名字后面紧跟 `(` 且不在注释行。
function findSyncCalls(src, names) {
  const hits = [];
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue;
    for (const n of names) {
      if (new RegExp(`\\b${n}\\(`).test(line)) hits.push(`${n}: ${line.slice(0, 90)}`);
    }
  }
  return hits;
}
const syncCalls = findSyncCalls(appSrc, ['scanNativeSync', 'killNativeSync', 'stopNapcatProcesses', 'findNapcatProcesses']);
check(
  'app.js 里没有同步扫描 / 同步杀的执行调用',
  syncCalls.length === 0,
  syncCalls.join(' | ')
);

// ── 7. 异步版本身必须真的用 spawn 而不是 spawnSync ──────────────────────────
const asyncStopBody = (() => {
  const i = napcatSrc.indexOf('export function stopNapcatProcessesAsync(');
  if (i < 0) return '';
  const end = napcatSrc.indexOf('\nfunction ', i + 10);
  return napcatSrc.slice(i, end > 0 ? end : i + 2500);
})();
check('stopNapcatProcessesAsync 存在', asyncStopBody.length > 0);
check(
  'stopNapcatProcessesAsync 不含 spawnSync',
  !/spawnSync/.test(asyncStopBody),
  '名字叫 Async 却用 spawnSync 是最坏情况：语义骗人、照样冻'
);
check(
  'stopNapcatProcessesAsync 走 scanNative（异步）',
  /scanNative\(/.test(asyncStopBody)
);
check(
  'stopNapcatProcessesAsync 走 killNative（异步）',
  /await\s+killNative\(/.test(asyncStopBody)
);

// ── 8. killNative / scanNative 本体不许退化成同步 ───────────────────────────
// 按「起始行 → 下一个 export 声明」切片，避免注释格式变化让边界找空。
function exportBody(src, signatureLine) {
  const lines = src.split(/\r?\n/);
  const start = lines.findIndex((l) => l.includes(signatureLine));
  if (start < 0) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^export (?:async )?function |^\/\*\*/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}

const scanNativeBody = exportBody(scanSrc, 'export async function scanNative(');
check(
  'scanNative 是 async 且本体不含 spawnSync',
  scanNativeBody.length > 0 && !/spawnSync/.test(scanNativeBody),
  scanNativeBody ? 'scanNative 本体里出现了 spawnSync' : '定位不到 scanNative'
);

const killNativeBody = exportBody(scanSrc, 'export async function killNative(');
check(
  'killNative 是 async 且本体不含 spawnSync',
  killNativeBody.length > 0 && !/spawnSync/.test(killNativeBody),
  killNativeBody ? 'killNative 本体里出现了 spawnSync' : '定位不到 killNative'
);

const failed = checks.filter((item) => !item.ok);
if (failed.length) {
  console.error(`\nFAIL: ${failed.length} 项`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
