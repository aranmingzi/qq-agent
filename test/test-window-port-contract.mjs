// 白屏回归判据（2026-11-13，第 2 次复发）
//
// 事故复现链（两处独立故障，都会让用户看到「进去白屏」）：
//
//   ① 构建基路径写歪
//      ui-console/index.html 的资源引用 + bundle 内联的 modulepreload base
//      被写成本机绝对路径（历史上是 /Users/<user>/.dsh/.../console/）。
//      入口 <script src> 404 → 模块永不执行 → #root 永远空 = 白屏。
//      → 由 test-console-build-base.mjs 守。
//
//   ② core.start() 被单实例锁拒绝时裸 return（undefined）
//      调用方 createWindow(port) 不做校验就往模板里塞，拼出
//      "http://127.0.0.1:undefined/console/" → Chromium ERR_INVALID_URL
//      → 窗口起来了但一片空白，且 did-fail-load 每 1.5s 重试同一个非法地址，
//      永远白着。这条最阴：文件全对、服务也在跑，纯粹是返回值契约破了。
//      → 由本文件守。
//
// 本测试是**源码级契约测试**：不联网、不起服务、不建窗口。
// 它钉的是「返回值契约」与「拼 URL 前必须校验」这两件事，
// 因为这两件事正是两次白屏的真正成因，而不是某个具体端口号。
//
// 用法：node test/test-window-port-contract.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
const serverSrc = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');

// ── 1. 端口校验助手必须存在，且真的挡住非法值 ──────────────────────────────
check('electron/main.js 定义了 isValidPort', /function isValidPort\s*\(/.test(mainSrc));
check('isValidPort 校验整数且在 1..65535', /Number\.isInteger\(n\)/.test(mainSrc) && /PORT_MIN/.test(mainSrc) && /PORT_MAX/.test(mainSrc));

// ── 2. 绝不允许把未经校验的端口直接塞进 URL 模板 ─────────────────────────────
// 事故写法： uiUrl(port) / loadURL(uiUrl(port))，其中 port 可能是 undefined。
// 允许的写法只有经过 isValidPort / core.lastPort / startedPort 之一。
const rawUiUrl = [...mainSrc.matchAll(/loadURL\(\s*uiUrl\(\s*([^)]*?)\s*\)\s*\)/g)].map((m) => m[1].trim());
const badRaw = rawUiUrl.filter((arg) => arg === 'port');
check(
  '没有 loadURL(uiUrl(port)) 这种未校验直塞',
  badRaw.length === 0,
  `发现 ${badRaw.length} 处：uiUrl(port)`
);

// 所有 uiUrl(...) 调用点都必须带校验来源
const allUiUrlArgs = [...mainSrc.matchAll(/uiUrl\(([^)]*)\)/g)].map((m) => m[1].trim());
const suspicious = allUiUrlArgs.filter((arg) => {
  if (!arg) return false;
  // 合法的形参来源：windowPort / core.lastPort / startedPort / target / found / NUMBER
  if (/^windowPort$|^core\.lastPort$|^startedPort$|^target$|^found$|^\d+$/.test(arg)) return false;
  // 其余一律可疑（尤其裸 port）
  return true;
});
check(
  'uiUrl() 的实参都经过校验（windowPort / core.lastPort / startedPort / target / found）',
  suspicious.length === 0,
  suspicious.join(', ')
);

// ── 3. createWindow 内部必须把端口过一遍 isValidPort ─────────────────────────
const createWindowBody = (() => {
  const start = mainSrc.indexOf('function createWindow(');
  if (start < 0) return '';
  const end = mainSrc.indexOf('\nfunction ', start + 10);
  return mainSrc.slice(start, end > 0 ? end : mainSrc.length);
})();
check('createWindow 存在', createWindowBody.length > 0);
check(
  'createWindow 用 isValidPort 收口端口',
  /isValidPort\(\s*port\s*\)/.test(createWindowBody),
  '窗口拿到的 port 必须被校验，undefined 不许进 URL'
);
check(
  'createWindow 有「没有端口」的兜底路径',
  /resolveAndLoad/.test(createWindowBody),
  '缺端口时要去找已运行实例 / 显示说明页，而不是拼 undefined'
);

// ── 4. resolveAndLoad 必须存在且会探测已在跑的实例 ──────────────────────────
check('定义了 resolveAndLoad', /async function resolveAndLoad\s*\(/.test(mainSrc));
check('定义了 findRunningAgentPort', /async function findRunningAgentPort\s*\(/.test(mainSrc));
check(
  'findRunningAgentPort 通过 /api/health 认定身份',
  /\/api\/health/.test(mainSrc) && /com\.qqagent\.desktop/.test(mainSrc),
  '不能只靠端口通不通判断，否则会把别的服务当成自己'
);

// ── 5. did-fail-load 不许在端口未知时无限重试 ───────────────────────────────
// 事故写法：did-fail-load 里无条件 setTimeout 重载同一个（非法）URL。
check(
  'did-fail-load 区分主框架（子框架失败不重载整页）',
  /isMainFrame\s*===\s*false/.test(mainSrc)
);
check(
  'did-fail-load 在无合法端口时改走说明页而非空转',
  /errorPageUrl\s*\(/.test(mainSrc) && /retryable\s*\(/.test(mainSrc),
  '重试必须是「有合法目标」才发生'
);

// ── 6. core.start() 被拒时必须返回明确对象，不许裸 return ────────────────────
// 定位 start() 里的 refused 分支
const refusedBlock = (() => {
  const idx = appSrc.indexOf("if (lock.status === 'refused')");
  if (idx < 0) return '';
  const end = appSrc.indexOf('\n    }', idx);
  return appSrc.slice(idx, end > 0 ? end : idx + 2000);
})();
check("app.js 有 refused 分支", refusedBlock.length > 0);
check(
  'refused 分支返回结构化对象（refused:true + port:null）',
  /refused:\s*true/.test(refusedBlock) && /port:\s*null/.test(refusedBlock),
  '裸 return 会让调用方拿到 undefined 并拼出 ERR_INVALID_URL'
);
check(
  'refused 分支带出 ownerPid 便于指认占用者',
  /ownerPid/.test(refusedBlock)
);
// 该分支内不允许出现裸 return; （return 后紧跟 ; 或换行）
check(
  'refused 分支没有裸 return;',
  !/return\s*;\s*(\r?\n|$)/.test(refusedBlock),
  '这是第二次白屏的根因'
);

// ── 7. server.js 不许把 undefined 当启动成功 ────────────────────────────────
check(
  'server.js 校验 start() 返回值是合法端口',
  /typeof port === 'number'/.test(serverSrc) && /Number\.isInteger\(startPort\)/.test(serverSrc),
  '以前无条件 recordStartOk + 打「启动成功（port undefined）」'
);
// recordStartOk 必须在端口校验之后（位置判据，防回退）
const idxCheck = serverSrc.indexOf('Number.isInteger(startPort)');
const idxRecordOk = serverSrc.indexOf('recordStartOk(DATA_DIR, VERSION)');
check(
  'recordStartOk 在端口校验之后才调用',
  idxCheck > 0 && idxRecordOk > idxCheck,
  `check=${idxCheck} recordOk=${idxRecordOk}`
);

// ── 8. electron 侧认得两种 start() 返回形态 ─────────────────────────────────
check(
  'electron 侧同时接受数字与对象两种返回',
  /typeof startResult === 'number'/.test(mainSrc) && /startResult\?\.port/.test(mainSrc),
  '只认数字会让拒绝路径拿到 NaN 继续往下走'
);
check(
  '被拒绝时不写 recordStartOk（不算启动成功）',
  /if \(core\.lastPort != null\) \{/.test(mainSrc),
  '被拒绝 ≠ 成功；清零失败计数会掩盖真故障'
);

const failed = checks.filter((item) => !item.ok);
if (failed.length) {
  console.error(`\nFAIL: ${failed.length} 项`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
