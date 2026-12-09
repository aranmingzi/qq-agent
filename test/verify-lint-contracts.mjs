// 变异自检：`test/lint-contracts.mjs` 里每一条检查都必须真的能红。
//
// ── 为什么需要这个文件 ──────────────────────────────────────────────────────
// 「检查写了」不等于「检查会红」。Estrella 的变异测试第 7 轮实测：
// 53 份/524 条变异里有 **35 条锚点已经失效**，而四层回归全绿、发布审计 0 阻断、
// 真机照常运行 —— 因为锚点失效时那些断言"没得可查"，于是全部 vacuously 通过。
//
// 这个文件把每一类契约都**真的破坏一次**，确认扫描器当场报红、且报的是那一条。
// 做法：备份 → 改 → 跑 → 逐字比对退出码与输出 → 还原（finally 里必须还原，
// 中途 throw 也要还原，否则工作树会留下一个被改坏的文件而没人知道）。
//
// 命名成 `verify-*` 是有意的：C8 会把未接进 npm test 的 `verify-*` 认作
// 「手动跑的一次性探针」，不催接线。这个文件会改源码，不该进 CI 主链。
//
// 用法：node test/verify-lint-contracts.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const abs = (rel) => path.join(ROOT, rel);

let pass = 0;
const failed = [];

/** 跑一次扫描器，返回 {code, out}。 */
function runLint() {
  try {
    const out = execFileSync(process.execPath, [abs('test/lint-contracts.mjs')], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

/**
 * 改一个文件、跑扫描器、还原。
 *
 * 两种变异都要支持：
 *  · 改已有文件（备份 → 改 → 跑 → 还原）
 *  · **新建**一个本来不存在的文件（C2/C3 是"多出一个坏文件"型变异，
 *    它们没有原件可备份 —— 第一次写就忘了这点，`copyFileSync` 直接 ENOENT）
 *
 * @param {string} rel 相对 ROOT 的路径
 * @param {(src:string)=>string|null} mutate 返回改后的文本；原件不存在时传 null
 * @param {string} expect 期望在输出里出现的关键词（= 报的是那一条，不是随便哪条）
 * @param {string} label 人读的名字
 * @param {string} note 变异做了什么（报错时打印）
 */
function withMutation(rel, mutate, expect, label, note) {
  const target = abs(rel);
  const backup = `${target}.mutbak`;
  const existed = fs.existsSync(target);
  if (existed) fs.copyFileSync(target, backup);
  try {
    const original = existed ? fs.readFileSync(target, 'utf8') : null;
    const text = mutate(original);
    if (text === original) throw new Error(`变异没生效（锚点失配）：${rel}`);
    fs.writeFileSync(target, text);
    const { code, out } = runLint();
    if (code !== 0 && out.includes(expect)) {
      pass += 1;
      console.log(`  ✓ ${label} 会红（${note}）`);
    } else {
      failed.push({ label, note, code, out });
      console.log(`  ✗ ${label} 没红 —— 这条检查是空的`);
    }
  } catch (error) {
    failed.push({ label, note, code: -1, out: String(error?.message ?? error) });
    console.log(`  ✗ ${label} 变异过程中出错：${error?.message ?? error}`);
  } finally {
    if (existed) {
      fs.copyFileSync(backup, target);
      fs.unlinkSync(backup);
    } else if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  }
}

console.log('[变异自检] test/lint-contracts.mjs 的每一条都必须能红');

// 基线：未变异时必须绿。先确认这一点，否则下面所有"红"都可能是别的原因造成的。
{
  const { code, out } = runLint();
  if (code === 0) console.log('  ✓ 基线（未变异）是绿的');
  else {
    failed.push({ label: '基线', note: '未被破坏时就报红', code, out });
    console.log('  ✗ 基线就是红的 —— 先修好扫描器再谈变异');
  }
}

// C1：把 mediaSOP 从 SYSTEM_ORDER 里删掉。
// 这是 2026-10-31 真实发生过的那个 bug：prompt.js 建了段、ORDER 里没有，
// 运行时不报错，只是顺序靠 push 先后"意外"成立、配额走 4000 兜底。
withMutation(
  'src/context-budget.js',
  (s) => {
    // ⚠️ 锚点必须按行尾无关写：本仓库的工作树在这台机器上是 CRLF，
    //   第一次写成 `"  'mediaSOP'\n"` 时 `includes()` 直接 false ——
    //   "锚点失效"本身就是这个文件要防的那类故障，只不过这次是它自己踩了。
    const re = /^[ \t]*'mediaSOP',?[ \t]*\r?\n/m;
    if (!re.test(s)) throw new Error("找不到独立的 'mediaSOP' 行 —— 变异锚点已失效");
    return s.replace(re, '');
  },
  'C1 段名登记',
  'C1 段名未登记',
  'SYSTEM_ORDER 少登记 mediaSOP'
);

// C2：在 src/ 里新写一份手写原子写。
// 这条检查的意义是"债务只许减少"——P0-3 之后手写数已经是 0，
// 再冒出第 1 份就必须报红。
withMutation(
  'src/_mut-atomic-probe.js',
  () => "import fs from 'node:fs';\nexport function w(f, d) { fs.writeFileSync(`${f}.tmp`, d); fs.renameSync(`${f}.tmp`, f); }\n",
  'C2 原子写唯一实现',
  'C2 新增手写原子写',
  '新增 src/_mut-atomic-probe.js'
);

// C3：在 src/ 里放一个 .bak 文件（"多出一个坏文件"型变异，没有原件可备份）。
withMutation(
  'src/tier.js.bak-probe',
  () => '// backup\n',
  'C3 源码目录不许有',
  'C3 源码里的 .bak 文件',
  '新增 src/tier.js.bak-probe'
);

// C4：给一个零依赖叶子塞一条项目内 import。
withMutation(
  'src/tier.js',
  (s) => `import { getConfig } from './config.js';\n${s}`,
  'C4 零依赖叶子',
  'C4 叶子被污染',
  'tier.js 引入 config.js'
);

// C5b：去掉 cachedTokens 累加里的 Number 兜底。
// 旧账本里没有这个字段 → `undefined + n` → NaN → 整份账报废。
withMutation(
  'src/sessions.js',
  (s) => {
    const before = 'acc.cachedTokens = (Number(acc.cachedTokens) || 0) +';
    if (!s.includes(before)) throw new Error('找不到 cachedTokens 累加行 —— 变异锚点已失效');
    return s.replace(before, 'acc.cachedTokens = acc.cachedTokens +');  },
  'C5b 账本写侧',
  'C5b 累加缺 Number 兜底',
  '去掉 Number() 兜底'
);

// C5：把 cachedTokens 从 /api/usage/history 的合计里删掉。
// 这正是本轮 P0-1 顺手修掉的那个缺口（账本天天写、接口不汇总）。
withMutation(
  'src/app.js',
  (s) => {
    const re = /^[ \t]*cachedTokens: acc\.cachedTokens \+ \(d\.cachedTokens \|\| 0\),[ \t]*\r?\n/m;
    if (!re.test(s)) throw new Error('找不到 history 合计里的 cachedTokens 行 —— 变异锚点已失效');
    return s.replace(re, '');
  },
  'C5 用量接口的合计键',
  'C5 接口丢 cachedTokens',
  'history 合计丢掉 cachedTokens'
);

// C5 的第二刀：初值对象里留着 cachedTokens、累加函数里删掉 ——
// 结果恒为 0，界面显示"命中 0"。**这正是第一版 C5 抓不到的那一刀**
// （它只数了初值对象的键），变异自检当场把这层空壳戳穿了。
withMutation(
  'src/app.js',
  (s) => {
    const re = /^[ \t]*cachedTokens: acc\.cachedTokens \+ \(d\.cachedTokens \|\| 0\),[ \t]*\r?\n/m;
    if (!re.test(s)) throw new Error('找不到 history 合计里的 cachedTokens 累加行 —— 变异锚点已失效');
    return s.replace(re, '');
  },
  '用量合计字段不齐',
  'C5 累加行缺失（初值还在）',
  'history 只删累加行、初值留着'
);

// C7：把扫描器自己从 npm test 里摘掉。
withMutation(
  'package.json',
  (s) => {
    const before = 'node test/lint-contracts.mjs && ';
    if (!s.includes(before)) throw new Error('package.json 里找不到扫描器接线 —— 变异锚点已失效');
    return s.replace(before, '');
  },
  'C7 本扫描器已接入',
  'C7 扫描器未接线',
  '从 scripts.test 摘掉 lint-contracts'
);

// C6：把 MIN_CHECKS 调高，模拟"有人删了一条检查"。
withMutation(
  'test/lint-contracts.mjs',
  (s) => {
    const before = 'const MIN_CHECKS = 10;';
    if (!s.includes(before)) throw new Error('找不到 MIN_CHECKS 常量 —— 变异锚点已失效');
    return s.replace(before, 'const MIN_CHECKS = 99;');
  },
  'MIN_CHECKS',
  'C6 自证（少跑检查）',
  'MIN_CHECKS → 99'
);

console.log('');
if (failed.length) {
  for (const f of failed) {
    console.log(`❌ ${f.label}${f.note ? `（${f.note}）` : ''}`);
    console.log(String(f.out).split('\n').map((l) => `     ${l}`).join('\n'));
  }
  console.log(`✗ 变异自检失败：${failed.length} 条检查不会红（它们现在通过了，但什么也没守住）`);
  process.exitCode = 1;
} else {
  console.log(`✓ 变异自检通过（${pass} 条，逐条喂过反例）`);
}
