// 原子写 —— 全项目**唯一**一份实现。
//
// ── 为什么要有这个文件（P0-3，2026-10-31）──────────────────────────────────
// 改造前实测：`grep -l 'renameSync' src/*.js` 命中 17 个文件，每个都自己抄了一遍
// "先写 .tmp 再 rename"。抄得多不是主要问题 —— 抄**漏**才是：
//
//   · 7 个文件根本没做 EPERM 重试（action-planner / config / playlist /
//     scheduled-tasks / skip-log / stickers / dsh-task / napcat-onebot-config）
//   · 3 个文件用**固定**的 tmp 名（config.js 的 `${CONFIG_FILE}.tmp`、
//     sessions.js 的 `usage-today.json.tmp`）—— Electron 和控制台
//     `npm run server` 同时写配置时，两个进程写同一个 tmp 文件，
//     后写的那份会把前一份的 tmp 内容当成自己的 rename 走，**结果是谁也没写对**
//   · 0 个文件设过文件权限（0o600）。配置里有 apiKey 明文
//   · 0 个文件清理过自己留下的陈旧 tmp（`data/messages` 里躺着两个
//     9 月 30 日以来的 `*.json.<pid>.tmp`，见 tmp-janitor.js 的头注释）
//
// 这些都不报错。原子写写坏了的表现是"某天配置回退了""某条记忆消失了"，
// 而不是异常栈 —— 正是契约扫描器要防的那一类（C2 现在钉住它：
// 除本文件与 json-store.js 之外，任何文件同时出现 writeFileSync + renameSync 就报红）。
//
// ── 三条纪律 ──────────────────────────────────────────────────────────────
// ① **tmp 必须与目标同目录**。跨目录 rename 在跨盘时是 EXDEV，不是"慢一点"而是
//    直接失败；同目录才能保证 rename 是原子的。
// ② **只重试 EPERM / EACCES / EBUSY**。Windows 上杀软扫描、索引器、另一个句柄
//    都会让 rename over 失败，这几类是**瞬态**的，退避重试能救；其余错误
//    （ENOSPC / ENOENT / EXDEV）重试一百次也一样，早报早发现。
// ③ **独占创建用 link，不用 open('wx')**。`openSync(file,'wx')` 会先创建出一个
//    空文件、然后才写内容，中间那几毫秒别的进程读到空文件，会判成"锁文件损坏，
//    于是接管"。`link(tmp, target)` 的语义是"目标已存在就失败"，且目标一旦出现
//    就一定是**完整内容**（内容在 tmp 里已经写完了）。
//
// 零依赖叶子：只 import node:。（test/lint-contracts.mjs 的 C4 盯着这一条。）
// 唯一的例外是 `sleepSync` 用 `Atomics.wait` 而不是 while 忙等 —— 忙等会吃满一个核。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 陈旧 tmp 的默认判定寿命：1 小时。短于此的可能是别的进程正在写的。 */
export const TMP_STALE_MS = 60 * 60 * 1000;

/** rename 的默认退避序列（毫秒）。实测 Windows 上杀软扫描窗口通常在 200ms 内。 */
export const RENAME_DELAYS = Object.freeze([0, 25, 75, 200]);

/** 新建文件的默认权限：只有本用户可读写。配置里有 apiKey 明文。 */
export const FILE_MODE = 0o600;

/**
 * 同步睡眠。`Atomics.wait` 是唯一不需要忙等、也不需要 await 的同步睡眠。
 * （本文件刻意全同步：写盘发生在消息处理链路上，异步化会引入"写到一半下一个请求进来了"。）
 */
function sleepSync(ms) {
  if (!(ms > 0)) return;
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

/**
 * 给目标文件配一个同目录、**进程内唯一**的 tmp 路径。
 *
 * 带 pid 是为了跨进程不撞；带递增序号 + 随机后缀是为了**同进程内**不撞 ——
 * 固定名时代，同一进程里两次写（比如 updateConfig 里先写一次、400ms 防抖又写一次）
 * 也会互相覆盖 tmp，只是窗口更小、更难复现。
 */
let tmpSeq = 0;
export function tmpPathOf(file) {
  tmpSeq += 1;
  const rand = crypto.randomBytes(3).toString('hex');
  return `${file}.${process.pid}.${tmpSeq}.${rand}.tmp`;
}

/** 是不是"瞬态占用"型错误（值得退避重试）。 */
function isTransient(error) {
  return ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
}

/**
 * rename，带瞬态错误退避重试。
 *
 * 注意 `delays[0]` 是 0 —— 第一次不睡，绝大多数情况一次就过。
 * 全部重试用尽后**才**退到"删目标再 rename"：那一步会丢掉目标的旧内容，
 * 只能在"重试已经证明这条路径走不通"之后做，不能拿来当第一手段
 * （改造前的 8 个调用点是直接删，于是"偶发丢写"变成了"偶发丢旧数据"）。
 *
 * @param {string} from 源（tmp）
 * @param {string} to 目标
 * @param {{delays?:number[], allowReplace?:boolean}} [opts]
 */
export function renameWithRetry(from, to, { delays = RENAME_DELAYS, allowReplace = true } = {}) {
  let lastError = null;
  for (const delay of delays) {
    sleepSync(delay);
    try {
      fs.renameSync(from, to);
      return { ok: true, removed: false, attempts: delays.indexOf(delay) + 1 };
    } catch (error) {
      lastError = error;
      if (!isTransient(error)) throw error;
    }
  }
  if (!allowReplace) {
    throw new Error(`rename 失败（${lastError?.code || '未知'}）：${from} → ${to}`);
  }
  // 最后一招：目标被独占打开时，delete-on-close 往往比 rename-over 更容易成功。
  try { fs.rmSync(to, { force: true }); } catch { /* 下一行会给出真实错误 */ }
  fs.renameSync(from, to);
  return { ok: true, removed: true, attempts: delays.length + 1 };
}

/** 让文件只有本用户可读写。失败不抛（某些文件系统 / Windows 上的 SMB 挂载不支持）。 */
function tighten(file) {
  try { fs.chmodSync(file, FILE_MODE); } catch { /* 非关键：权限收紧失败不该让写盘失败 */ }
}

/**
 * 原子写文本。**这是本文件的主入口**，其余都是它的薄封装。
 *
 * @param {string} file 目标绝对路径
 * @param {string} text 要写的全文
 * @param {{mode?:number}} [opts]
 * @returns {{ok:true, path:string, chars:number, replaced:boolean}}
 */
export function writeTextAtomic(file, text, { mode = FILE_MODE } = {}) {
  const body = String(text ?? '');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = tmpPathOf(file);
  try {
    fs.writeFileSync(tmp, body, { encoding: 'utf8', mode });
    const r = renameWithRetry(tmp, file);
    tighten(file);
    return { ok: true, path: file, chars: body.length, replaced: r.removed };
  } catch (error) {
    // 失败时把 tmp 清掉：留着它只会变成下一次 sweepStaleTemps 的垃圾。
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清不掉就交给 janitor */ }
    throw error;
  }
}

/**
 * 原子写 JSON。`pretty` 默认 2（人名可读）；高频小文件传 `{pretty:1}` 省字节。
 * 末尾补 `\n`：无换行结尾的文件在 diff / 人工 tail 时都会显示成"最后一行丢了"。
 */
export function writeJsonAtomic(file, data, { pretty = 2, mode = FILE_MODE } = {}) {
  const body = pretty ? JSON.stringify(data, null, pretty) : JSON.stringify(data);
  return writeTextAtomic(file, `${body}\n`, { mode });
}

/**
 * 独占创建：目标已存在则失败，且**失败时目标一定不存在**（不会留下空文件）。
 *
 * `openSync(file, 'wx')` 的问题：它先创建出空文件，再写内容。中间那几毫秒里
 * 另一个进程读到 0 字节，判成"锁文件损坏"就走了接管分支。`link` 没有这个窗口：
 * 内容在 tmp 里已经落盘，`link` 只是加一个目录项，要么完整要么不存在。
 *
 * @returns {{ok:true, path:string}|{ok:false, existed:true}}
 */
export function linkExclusiveSync(file, text, { mode = FILE_MODE } = {}) {
  const body = String(text ?? '');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = tmpPathOf(file);
  fs.writeFileSync(tmp, body, { encoding: 'utf8', mode });
  try {
    fs.linkSync(tmp, file);
    tighten(file);
    return { ok: true, path: file };
  } catch (error) {
    if (error?.code === 'EEXIST') return { ok: false, existed: true };
    // 不支持硬链接的文件系统（FAT32 / 某些网络盘）退化成 wx：
    // 语义弱一档（有那个空文件窗口），但比"这个功能在这里不可用"好。
    if (['EPERM', 'ENOSYS', 'EXDEV', 'EOPNOTSUPP'].includes(error?.code)) {
      try {
        const fd = fs.openSync(file, 'wx', mode);
        try { fs.writeSync(fd, body); } finally { fs.closeSync(fd); }
        tighten(file);
        return { ok: true, path: file, fallback: 'wx' };
      } catch (inner) {
        if (inner?.code === 'EEXIST') return { ok: false, existed: true };
        throw inner;
      }
    }
    throw error;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清不掉就交给 janitor */ }
  }
}

/**
 * 清扫目录里的陈旧 tmp。**只删文件、只删够老的、不递归**。
 *
 * 判据用 `max(mtime, ctime)` 而不是 mtime：写入中的文件 mtime 会变，但某些文件系统
 * 上 mtime 精度只有 1–2 秒；ctime 在"被 rename 覆盖"时会更新，两者取大更保守。
 * 宁可留下一个垃圾，也不删掉一个正在用的临时文件。
 *
 * @param {string} dir
 * @param {{maxAgeMs?:number, pattern?:RegExp|null, now?:number}} [opts]
 * @returns {{removed:number, freed:number, failed:number}}
 */
export function sweepStaleTemps(dir, { maxAgeMs = TMP_STALE_MS, pattern = null, now = Date.now() } = {}) {
  const out = { removed: 0, freed: 0, failed: 0 };
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (pattern && !pattern.test(name)) continue;
    const f = path.join(dir, name);
    try {
      const st = fs.statSync(f);
      if (!st.isFile()) continue;
      if (now - Math.max(st.mtimeMs, st.ctimeMs) < maxAgeMs) continue;
      fs.rmSync(f, { force: true });
      out.removed += 1;
      out.freed += st.size;
    } catch {
      out.failed += 1;   // 被占用就留给下一轮，别为了删干净把启动卡住
    }
  }
  return out;
}

/**
 * 环形文本文件（skip-log 那种一行一条的 jsonl）的原子裁剪。
 *
 * 为什么单独一个函数：它有**三个**容易各写一份的判据 ——
 *   ① 只在超过 `maxLines` 时才动手（每次 flush 都重写整个文件，等于天天空转）
 *   ② 留最后 `keepLines` 行（留前面 = 把最新的证据删掉，日志就白记了）
 *   ③ 裁剪本身也要原子（裁剪过程中进程被杀，日志会变成半截）
 *
 * @param {string} file
 * @param {{maxLines?:number, keepLines?:number, eol?:string}} [opts]
 * @returns {{changed:boolean, before:number, after:number}}
 */
export function truncateLinesAtomic(file, { maxLines = 2000, keepLines = 1000, eol = '\n' } = {}) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return { changed: false, before: 0, after: 0 };
    throw error;
  }
  const lines = text.split(eol).filter((line, i, all) => !(i === all.length - 1 && line === ''));
  if (lines.length <= maxLines) return { changed: false, before: lines.length, after: lines.length };
  const kept = lines.slice(-keepLines);
  writeTextAtomic(file, `${kept.join(eol)}${eol}`);
  return { changed: true, before: lines.length, after: kept.length };
}
