// 静态契约扫描器（P0-1）—— 学自 Estrella-Bot 的 `scripts/check-wb.mjs`。
//
// ── 为什么要有它 ────────────────────────────────────────────────────────────
// 本项目已经有 139 个 `test/*.mjs`，但它们全都只能验证**已经跑到的代码**。
// 有一整类故障它们天生看不见，因为**没有任何一行代码在运行时出错**：
//
//   · `src/prompt.js` 建了一个叫 `mediaSOP` 的段，却没在 `context-budget.js` 的
//     `SYSTEM_ORDER` 里登记 —— 顺序靠 push 的先后"意外"成立，配额走 4000 兜底。
//     2026-10-31 实测就是这样：`unregistered === ['mediaSOP']`，全程零报错。
//   · 某个模块自己手写了一份"写 tmp 再 rename" —— 逻辑本身对，但少了 chmod、
//     少了 EPERM 白名单重试、用了固定 tmp 名（两个进程同写会互踩）。
//   · 一个备份文件 `xxx.js.bak-gate` 躺在 `src/` 里 —— 任何按目录遍历的工具都会
//     把它当源码扫，于是真正的检查被大量假命中淹没。
//   · 后端账本写了 `cachedTokens`，接口的合计里没透出 —— 缓存命中率 54% 从没在界面上出现过。
//
// 这些都属于「**契约**」：A 文件承诺"我会建这个段"、B 文件承诺"我会排这个段"，
// 两边都在自己的文件里自洽，跨文件的那条线没人守。运行时不报错，测试跑不到，
// 只能靠静态扫描。这就是 Estrella 把这个脚本做到两万行的原因。
//
// ── 三条纪律（抄自它，也抄了它的两次翻车）────────────────────────────────
//  ① **锚点失效必须报红，不许静默通过**。本文件每一处都用"先定位再抽取"，
//     定位不到就 `throw '锚点失效：…'`。Estrella 的变异测试第 7 轮实测
//     53 份/524 条里有 35 条锚点已经失效，而四层回归全绿 —— 因为锚点失效时
//     那些断言"没得可查"，于是全部 vacuously 通过。
//  ② **数契约块，不数行**。C6 用 `MIN_CHECKS` 自证：有人删掉一个 check，
//     或者让某个 check 提前 return，退出码就变 1。
//  ③ **债务只许减少**。C2 的 `PENDING_MAX` 与 C8 的未接线数量都是"当前实测值"，
//     改造推进时把它们调小；一旦有人新写一份手写原子写，数量会超额，立刻报红。
//
// 用法：node test/lint-contracts.mjs
// 已接入 `npm test` 的第一位（在 lint-account-check 之后）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SYSTEM_ORDER, USER_ORDER, SYSTEM_BUDGET, USER_BUDGET, NEVER_DROP, EVICTION_ORDER
} from '../src/context-budget.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');

// ⚠️ C6 自证：改了下面的 check 数量就必须同步改这个数字。
// 反过来也一样 —— 这个数字只为"有人删了检查"报警，不代表质量指标。
const MIN_CHECKS = 10;

let checks = 0;
const failures = [];
const warnings = [];

function check(name, fn) {
  checks += 1;
  try {
    const out = fn();
    // ⚠️ 异步检查在这里是可失败的设计：`fn()` 返回 Promise 时，里面抛的错没人接，
    //   计数却已经 +1 —— "绿"得毫无根据（Estrella 的变异测试把这种叫 vacuous pass）。
    //   所以宁可当场报红，逼人改成同步（能静态读的 readSrc()，必须求值的顶层 import）。
    if (out && typeof out.then === 'function') {
      throw new Error('检查体返回了 Promise —— 本扫描器只接受同步检查，异步会静默变成"没执行但计数 +1"');
    }
  } catch (error) {
    failures.push({ name, msg: String(error?.message ?? error) });
  }
}

function warn(msg) { warnings.push(msg); }

/** 读一个源码文件；不存在就报红（"文件没了"绝不能等于"这条检查通过"）。 */
function readSrc(rel) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) throw new Error(`锚点失效：${rel} 不存在`);
  return fs.readFileSync(p, 'utf8');
}

/** 行号（1 基），给报错用。 */
function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') n += 1;
  return n;
}

function listSrc() {
  return fs.readdirSync(SRC).filter((f) => f.endsWith('.js')).sort();
}

/**
 * 按 `function` 声明切出函数区间，用来判断"这行 push 发生在哪个函数里"。
 * 只认顶层声明（`^function` / `^export function`），够用且不会被子串骗到。
 */
function functionRanges(text) {
  const out = [];
  const re = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push({ name: m[1], start: m.index, end: text.length });
  }
  for (let i = 0; i < out.length - 1; i += 1) out[i].end = out[i + 1].start;
  return out;
}

function ownerOf(ranges, index) {
  for (const r of ranges) if (index >= r.start && index < r.end) return r.name;
  return '';
}

// ───────────────────────────────────────────────────────────────────────────
// C1. 建了段就必须登记：prompt.js 里 push 出的每个段名都要在 ORDER 里
//
// 这是 Estrella 真栽过的那一坑（extensions 段建了没登记 → 扩展包提示词被静默丢掉）。
// 本项目 2026-10-31 实测同样栽了一次（mediaSOP）。
// ───────────────────────────────────────────────────────────────────────────
check('C1 段名登记：prompt.js 建出的每个段都在对应的 ORDER 里', () => {
  const src = readSrc('src/prompt.js');
  const ranges = functionRanges(src);
  const systemOrder = new Set(SYSTEM_ORDER);
  const userOrder = new Set(USER_ORDER);

  // 两种写法都要认：
  //   ① `sections.push({ name: 'base', text: … })` / 数组字面量里的 `{ name: 'base', … }`
  //   ② user 侧的别名 `const push = (name, text) => sections.push({ name, text })`，
  //      调用点写成 `push('time', …)` —— 这里拿到的才是真实段名
  const found = [];
  const reObj = /\{\s*name:\s*'([A-Za-z_$][\w$]*)'/g;
  let m;
  while ((m = reObj.exec(src)) !== null) found.push({ name: m[1], at: m.index });
  const reAlias = /\bpush\(\s*'([A-Za-z_$][\w$]*)'\s*,/g;
  while ((m = reAlias.exec(src)) !== null) found.push({ name: m[1], at: m.index });

  if (found.length < 20) {
    throw new Error(`锚点失效：只从 prompt.js 抽到 ${found.length} 个段名（预期 ≥20），抽取规则可能已经不匹配写法`);
  }

  const bad = [];
  let systemSeen = 0;
  let userSeen = 0;
  for (const f of found) {
    const owner = ownerOf(ranges, f.at);
    // 只检查两个真正的装配函数；别的函数里出现 name: 字样（如工具返回结构）不属于本次判据
    if (owner === 'buildSystemBundle') {
      systemSeen += 1;
      if (!systemOrder.has(f.name)) bad.push(`buildSystemBundle:${lineOf(src, f.at)} 的段 '${f.name}' 不在 SYSTEM_ORDER 里`);
    } else if (owner === 'buildUserBundle') {
      userSeen += 1;
      if (!userOrder.has(f.name)) bad.push(`buildUserBundle:${lineOf(src, f.at)} 的段 '${f.name}' 不在 USER_ORDER 里`);
    }
  }
  if (systemSeen < 10 || userSeen < 20) {
    throw new Error(`锚点失效：system 侧只认出 ${systemSeen} 段、user 侧只认出 ${userSeen} 段（预期 10/20 以上），函数切分或抽取规则已不匹配`);
  }
  if (bad.length) {
    throw new Error(`${bad.length} 个段没登记（顺序不可控、配额走 4000 兜底，且运行时不报错）：\n     - ${bad.join('\n     - ')}\n     → 在 src/context-budget.js 的 SYSTEM_ORDER / USER_ORDER 里补上，并在 SYSTEM_BUDGET / USER_BUDGET 里给一个实测字数 ×1.5 的配额`);
  }
});

check('C1b 配额与淘汰表的每个键都能在 ORDER 里找到（反向自洽）', () => {
  // 这一条 context-budget 自己的测试也有（test-context-budget.mjs:101）。
  // 在这里再写一遍不是重复：那条只在有人跑那个测试时生效，这条在每次提交都生效。
  //
  // ⚠️ 必须是同步检查。写成 `async () => { const m = await import(...) }` 时，
  //   `check()` 拿到的是一个 Promise，`fn()` 立刻返回 → 里面的断言一条都不会被执行，
  //   而计数器照样 +1，于是"绿"得毫无根据。异步在这个文件里唯一合法的用法是
  //   **在检查体内同步完成**：能静态读的走 readSrc()，必须求值的一律顶层 import。
  const known = new Set([...SYSTEM_ORDER, ...USER_ORDER]);
  const bad = [];
  for (const name of Object.keys(SYSTEM_BUDGET)) {
    if (!SYSTEM_ORDER.includes(name)) bad.push(`SYSTEM_BUDGET.${name} 不在 SYSTEM_ORDER`);
  }
  for (const name of Object.keys(USER_BUDGET)) {
    if (!USER_ORDER.includes(name)) bad.push(`USER_BUDGET.${name} 不在 USER_ORDER`);
  }
  for (const name of EVICTION_ORDER) {
    if (!known.has(name)) bad.push(`EVICTION_ORDER 里的 ${name} 谁都认领不了`);
  }
  for (const name of NEVER_DROP) {
    if (!known.has(name)) bad.push(`NEVER_DROP 里的 ${name} 谁都认领不了`);
  }
  if (bad.length) throw new Error(`预算表/淘汰表与 ORDER 不自洽：\n     - ${bad.join('\n     - ')}`);
});

// ───────────────────────────────────────────────────────────────────────────
// C2. 原子写不许各写一份：同时出现 writeFileSync + renameSync 的文件必须白名单
//
// 白名单只有三类，且每类都要能说清理由；PENDING 是待改造清单，**只许减少**。
// ───────────────────────────────────────────────────────────────────────────
const ATOMIC_ALLOW = new Map([
  ['atomic-write.js', '实现本体（P0-3 新建）'],
  ['json-store.js', '唯一入口，内部再转调 atomic-write'],
  ['tools.js', '写媒体二进制（音频/图片/视频），不是 JSON 状态文件'],
  ['dsh-task.js', '写任务产物与任务描述文件，不是宿主状态'],
  // 2026-11-13：C2 的判据是"同一文件里既出现 writeFileSync 又出现 renameSync"，
  // 属于**存在性**判定而非**语义**判定。app.js 命中的三处都不写宿主状态：
  //   · 打开 NapCat 自己的 config/napcat.json 的 fileLog 开关（外部工具的配置）
  //   · 生成 NapCat 的引导脚本（一次性注入文件）
  //   · 把 ABI 不兼容的 ffmpegAddon.win32.x64.node 改名为 .bak 停用（自愈动作，
  //     是**改名**不是"先写 tmp 再 rename"的原子写）
  // 三者都没有"两个进程抢同一个 tmp"或"半截文件被当成完整内容"的风险，
  // 因为它们写的都不是宿主数据目录下的状态文件。列进白名单是为了让这条契约
  // 继续对**真正的**宿主状态写保持零容忍，而不是把 app.js 整份豁免。
  ['app.js', '只写外部工具配置 / 引导脚本 / 改插件名，不写宿主状态文件']
]);

// 2026-10-31 实测的待改造数。P0-3 当天从 17 逐个改成调用 atomic-write.js → 0。
// ⚠️ 只许调小。有人新写一份手写原子写 → 数字变大 → 这里报红。
// 反过来，改完一处却没同步调小 → 也是红 —— "债务只许减少，但账要跟上"，
// 否则这个数字会变成一句好听的空话（Estrella 的 MIN_CONTRACTS 就是这个道理）。
const PENDING_MAX = 0;

check('C2 原子写唯一实现：手写 tmp+rename 只许出现在白名单与待改造清单里', () => {
  const pending = [];
  for (const f of listSrc()) {
    const text = fs.readFileSync(path.join(SRC, f), 'utf8');
    const hasWrite = text.includes('writeFileSync');
    const hasRename = text.includes('renameSync');
    if (!hasWrite || !hasRename) continue;
    if (ATOMIC_ALLOW.has(f)) continue;
    pending.push(f);
  }
  if (pending.length > PENDING_MAX) {
    throw new Error(`手写原子写从 ${PENDING_MAX} 个涨到 ${pending.length} 个 —— 新增的那份请改成调用 src/atomic-write.js：\n     当前列表：${pending.join(', ')}`);
  }
  if (pending.length < PENDING_MAX) {
    // 变少了是好事，但必须同步收紧上限，否则"上限"会变成一句空话
    throw new Error(`手写原子写只剩 ${pending.length} 个，但 PENDING_MAX 还写着 ${PENDING_MAX} —— 请把它改成 ${pending.length}（债务只许减少，但账要跟上）`);
  }
});

check('C2b 白名单里的文件都真的存在（改名不许静默丢掉这条检查）', () => {
  const missing = [...ATOMIC_ALLOW.keys()].filter((f) => !fs.existsSync(path.join(SRC, f)));
  // atomic-write.js 在 P0-3 之前还不存在，单独放行
  const really = missing.filter((f) => f !== 'atomic-write.js');
  if (really.length) throw new Error(`白名单里的文件不见了：${really.join(', ')} —— 名字改了就把白名单一起改，否则这条检查会静默失效`);
});

// ───────────────────────────────────────────────────────────────────────────
// C3. 源码目录里不许有备份文件
//
// 2026-10-31 P0-2 实测：src/ 57 个、test/ 15 个、根 2 个、console/src 1 个。
// 它们会被任何"按目录遍历源码"的工具当源码扫（本文件就是这样一个工具）。
// ───────────────────────────────────────────────────────────────────────────
const BAK_SCAN_DIRS = ['src', 'test', 'scripts', 'tools', 'console/src'];

check('C3 源码目录不许有 .bak* 备份文件', () => {
  const hits = [];
  for (const rel of BAK_SCAN_DIRS) {
    const dir = path.join(ROOT, rel);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (/\.bak($|-|_|\.)/i.test(name)) hits.push(`${rel}/${name}`);
    }
  }
  if (hits.length) {
    throw new Error(`发现 ${hits.length} 个备份文件混在源码里（会被扫描器当源码，也会被 git 之外的打包工具漏掉）：\n     - ${hits.join('\n     - ')}\n     → 移到 _backup/<目录>-bak-<日期>/ 下（_backup/ 已在 .gitignore 里）`);
  }
});

// ───────────────────────────────────────────────────────────────────────────
// C4. 零依赖叶子只许 import `node:`
//
// 为什么手写清单而不是图论：判定"是不是叶子"需要完整的 import 图（谁 import 它），
// 而一个模块"该不该是叶子"是设计决定，不是可从代码推出的事实。
// 所以这里只钉住"已经宣布是叶子的这几个"，并检查它们**还在、还干净**。
// 加一个叶子 = 在这里加一行，这是有意的摩擦。
// ───────────────────────────────────────────────────────────────────────────
const LEAF_MODULES = [
  'tier.js',              // 档位收缩：只做 Math.min，不许知道配置从哪来
  'context-budget.js',    // 预算表：纯函数，不读配置不碰磁盘
  'gate-scan.js',         // 特征表：同一语义只有一处实现
  'token-meter.js',       // 字符↔token 估算
  'tool-result-budget.js',// 工具结果头尾截断
  'text-hygiene.js',      // 孤立代理项防护
  'hook-bus.js',          // 钩子总线
  'boot-rollback.js',     // 启动失败计数与回滚判定：启动路径上第一个跑的东西，
                          // 拖进任何项目模块 = 它自己就能成为启动失败的原因
  'install-layout.js'     // 安装布局判据（指针/版本目录/共享运行时）：启动器要拿它
                          // 判断"指针指向的版本还能不能跑"。它一旦拖进项目模块，
                          // 版本目录坏了的时候连"该回退"都判不出来
];

check('C4 零依赖叶子只 import `node:`（且必须还在）', () => {
  const bad = [];
  for (const f of LEAF_MODULES) {
    const p = path.join(SRC, f);
    if (!fs.existsSync(p)) { bad.push(`${f} 不存在（叶子清单过期了）`); continue; }
    const text = fs.readFileSync(p, 'utf8');
    const re = /^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
    let m;
    while ((m = re.exec(text)) !== null) {
      const spec = m[1];
      if (spec.startsWith('node:')) continue;
      bad.push(`${f}:${lineOf(text, m.index)} import '${spec}' —— 叶子不许依赖别的项目模块`);
    }
  }
  if (bad.length) throw new Error(`叶子被污染（它会把这些依赖一路拖进启动路径）：\n     - ${bad.join('\n     - ')}`);
});

// ───────────────────────────────────────────────────────────────────────────
// C5. 写→读→显 三段一致：用量接口的合计里必须透出账本写过的键
//
// 这就是 Estrella 那个 `r.chat` vs `r.k` 的坑：账本按会话分账写了 `k`，
// 面板读 `r.chat`，于是"按会话分账"永远只有一行「未标注」，而限额判档读 `k` 是对的。
// 两边各自自洽，跨文件那条线没人守 —— 门禁全绿，功能半死。
// ───────────────────────────────────────────────────────────────────────────
const REQUIRED_USAGE_TOTAL_KEYS = ['promptTokens', 'completionTokens', 'totalTokens', 'cachedTokens', 'cost'];

/** 切出一段 handler 源码：从 marker 到下一个 /api/ 路由为止。 */
function handlerBlock(src, marker) {
  const start = src.indexOf(marker);
  if (start < 0) return null;
  const next = src.indexOf("pathname === '/api/", start + marker.length);
  return src.slice(start, next < 0 ? src.length : next);
}

check('C5 用量接口的合计键 ⊇ 账本写过的键（cachedTokens 不许在中途丢）', () => {
  const app = readSrc('src/app.js');
  const routes = [
    ["pathname === '/api/usage/by-model'", 'by-model'],
    ["pathname === '/api/usage/history'", 'history']
  ];
  const bad = [];
  for (const [marker, label] of routes) {
    const block = handlerBlock(app, marker);
    if (!block) throw new Error(`锚点失效：app.js 里找不到 ${marker}`);

    // 两处都要看，少看一处就漏掉半条链：
    //   ① reduce 的初值对象 `{ promptTokens: 0, … }` —— 键少了，累加值会被丢掉
    //   ② reduce 的累加函数 `promptTokens: acc.promptTokens + (d.promptTokens || 0)`
    //      —— 初值里有、累加里没有，结果恒为 0（**第一版只看了 ①，
    //      于是"把累加行删掉"这个变异它抓不到，变异自检当场抓出了这个空壳**）
    const initKeys = new Set();
    const reInit = /([A-Za-z_$][\w$]*)\s*:\s*0\b/g;
    let m;
    while ((m = reInit.exec(block)) !== null) initKeys.add(m[1]);
    if (initKeys.size < 4) throw new Error(`锚点失效：${label} 的合计初值只认出 ${initKeys.size} 个键（预期 ≥4）`);

    const accKeys = new Set();
    const reAcc = /([A-Za-z_$][\w$]*)\s*:\s*acc\.\1\b/g;
    while ((m = reAcc.exec(block)) !== null) accKeys.add(m[1]);
    if (accKeys.size < 3) throw new Error(`锚点失效：${label} 的累加函数只认出 ${accKeys.size} 个键（预期 ≥3）`);

    for (const need of REQUIRED_USAGE_TOTAL_KEYS) {
      if (!initKeys.has(need)) bad.push(`/api/usage/${label} 的合计初值缺 ${need}`);
      if (!accKeys.has(need)) bad.push(`/api/usage/${label} 的累加函数缺 ${need}（初值里有它、累加里没有 ⇒ 结果恒为 0）`);
    }
  }
  if (bad.length) {
    throw new Error(`用量合计字段不齐（账本写了、接口没透出 ⇒ 界面上永远看不到）：\n     - ${bad.join('\n     - ')}`);
  }
});

check('C5b 账本写侧确实累加了 cachedTokens（写侧不写，读侧一定是 0）', () => {
  const s = readSrc('src/sessions.js');
  const re = /acc\.cachedTokens\s*=/g;
  const n = (s.match(re) || []).length;
  if (n < 1) throw new Error('src/sessions.js 里找不到 `acc.cachedTokens =` —— 按天归档已经不再累加缓存命中，界面上的命中率会恒为 0');
  // 每一处 acc.cachedTokens 累加都必须自带 Number() 兜底：旧账本里这个字段可能压根不存在
  const bad = [];
  const re2 = /acc\.cachedTokens\s*=\s*\(Number\(acc\.cachedTokens\)\s*\|\|\s*0\)\s*\+/g;
  const good = (s.match(re2) || []).length;
  if (good < n) bad.push(`有 ${n - good} 处累加没写 (Number(acc.cachedTokens) || 0) —— 旧账本没有这个字段时会变成 NaN，整份账报废`);
  if (bad.length) throw new Error(bad.join('；'));
});

// ───────────────────────────────────────────────────────────────────────────
// C7. 扫描器自己必须接线
//
// 一条谁都不运行的检查 = 不存在。Estrella 的 `check-wb.mjs` 也把这条写进自己里面。
// ───────────────────────────────────────────────────────────────────────────
check('C7 本扫描器已接入 npm test', () => {
  const pkg = JSON.parse(readSrc('package.json'));
  const test = String(pkg?.scripts?.test || '');
  if (!test.includes('test/lint-contracts.mjs')) {
    throw new Error('package.json 的 scripts.test 里没有 test/lint-contracts.mjs —— 扫描器没接线，等于没写');
  }
});

// ───────────────────────────────────────────────────────────────────────────
// C8. 未接线的测试点名（只 warn，不报红）
//
// 为什么要 warn 而不是报红：实测 139 个 test 文件里 31 个没接线，其中大部分
// 是 `_probe-*` / `verify-*` 这类**故意**要手动跑的一次性探针（要联网、要模型 key）。
// 但"故意"和"忘了"在代码里长得一模一样 —— 所以列出来，让人每次提交都看见，
// 不假装它们不存在。Estrella 的显式跳过机制同理：「常驻假红 = 训练人忽略红」。
// ───────────────────────────────────────────────────────────────────────────
const NOT_A_TEST = /^(_|probe-|verify-)/;

check('C8 未接线的测试点名（只警告）', () => {
  const pkg = JSON.parse(readSrc('package.json'));
  const test = String(pkg?.scripts?.test || '');
  const files = fs.readdirSync(path.join(ROOT, 'test')).filter((f) => f.endsWith('.mjs'));
  const unwired = files.filter((f) => !NOT_A_TEST.test(f) && !test.includes(`test/${f}`));
  if (unwired.length) {
    warn(`有 ${unwired.length} 个 test/*.mjs 没接进 npm test：${unwired.join(', ')}`);
    warn('  → 要么接线，要么重命名成 _probe-*/verify-* 明说"这是手动跑的"');
  }
});

// ───────────────────────────────────────────────────────────────────────────
// C6. 自证：真的跑了这么多条
//
// 两道，都要有：
//  ① 这里的**内联**判据 —— 放在打印"通过"之前，否则会出现"先说通过了，
//     下一行才说少跑了三条"的荒唐输出（第一版就是这样）。
//  ② `process.on('exit')` 里的兜底 —— 万一以后有人在中间 `process.exit(0)`
//     或者抛出未捕获异常，内联那段根本轮不到执行。
// 用改 `process.exitCode` 而不是 `process.exit()`：后者会掐掉 stdout 缓冲，
// 最后几行报错就看不到了 —— 而"看不到报错"正是这个文件要防的故障。
// ───────────────────────────────────────────────────────────────────────────
function countMismatch() {
  return checks < MIN_CHECKS
    ? `只跑了 ${checks} 条检查，MIN_CHECKS 是 ${MIN_CHECKS} —— 有人删了检查，或某一条提前 return 掉了。`
    : '';
}

process.on('exit', () => {
  const msg = countMismatch();
  if (msg && !process.exitCode) {
    console.log(`❌ ${msg}`);
    process.exitCode = 1;
  }
});

// 全部检查都是同步的（异步检查会静默变成"没执行但计数 +1"，见 C1b 的注释）。
// 所以这里不需要 await，直接汇总。
for (const w of warnings) console.log(`⚠️  ${w}`);
for (const f of failures) {
  console.log(`❌ ${f.name}`);
  console.log(`     ${f.msg}`);
}
const mismatch = countMismatch();
if (mismatch) console.log(`❌ ${mismatch}`);
if (failures.length) {
  console.log(`\n${failures.length} 条契约被破坏（这些都不会在运行时报错，只会在某天表现为"它今天怪怪的"）。`);
  process.exitCode = 1;
} else if (!mismatch) {
  console.log(`✔ 契约扫描通过（${checks} 条${warnings.length ? `，${warnings.length} 条警告` : ''}）`);
} else {
  process.exitCode = 1;
}
