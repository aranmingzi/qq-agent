// 原子写的自测（P0-3）。
//
// 为什么这个文件值得存在：原子写是**唯一一个"写错了也不会立刻报错"**的基础设施。
// 它的失败形态是"某天配置回退了""某条记忆不见了""两个进程互相把对方的账覆盖了"，
// 而不是异常栈。所以每一条纪律都要有一条断言钉住，而不是"看着对"。
//
// 全部在系统临时目录里跑，不碰 data/。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TMP_STALE_MS, RENAME_DELAYS, FILE_MODE,
  tmpPathOf, writeTextAtomic, writeJsonAtomic, renameWithRetry,
  linkExclusiveSync, sweepStaleTemps, truncateLinesAtomic
} from '../src/atomic-write.js';

let pass = 0;
function ok(name, fn) { fn(); pass += 1; console.log('  ✓', name); }

console.log('[atomic-write]');

const TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-atomic-'));
const sub = (name) => {
  const d = path.join(TMPROOT, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const tmpLeftovers = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));

ok('tmpPathOf 与目标同目录（跨盘 rename 是 EXDEV，不是慢一点）', () => {
  const dir = sub('same-dir');
  const target = path.join(dir, 'a.json');
  const tmp = tmpPathOf(target);
  assert.strictEqual(path.dirname(tmp), dir);
  assert.ok(tmp.startsWith(`${target}.`));
});

ok('tmpPathOf 同一进程内连续调用不重复（固定名是两个写者互踩的根因）', () => {
  const target = path.join(sub('uniq'), 'a.json');
  const names = new Set(Array.from({ length: 50 }, () => tmpPathOf(target)));
  assert.strictEqual(names.size, 50);
});

ok('writeTextAtomic 写出内容且不留 .tmp', () => {
  const dir = sub('text');
  const f = path.join(dir, 'a.txt');
  const r = writeTextAtomic(f, 'hello');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'hello');
  assert.deepStrictEqual(tmpLeftovers(dir), []);
  assert.strictEqual(r.chars, 5);
});

ok('writeTextAtomic 目标目录不存在时自动建（递归）', () => {
  const dir = path.join(sub('nested'), 'x', 'y');
  const f = path.join(dir, 'a.txt');
  writeTextAtomic(f, 'deep');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'deep');
});

ok('writeJsonAtomic 末尾补换行（无换行的文件在 diff / tail 时像"最后一行丢了"）', () => {
  const f = path.join(sub('json'), 'a.json');
  writeJsonAtomic(f, { a: 1 });
  const raw = fs.readFileSync(f, 'utf8');
  assert.ok(raw.endsWith('\n'));
  assert.deepStrictEqual(JSON.parse(raw), { a: 1 });
  assert.ok(raw.includes('\n  "a": 1'), 'pretty=2 应按两空格缩进');
});

ok('writeJsonAtomic 支持 pretty:1（高频小文件省字节）', () => {
  const f = path.join(sub('json1'), 'a.json');
  writeJsonAtomic(f, { a: 1 }, { pretty: 1 });
  assert.ok(fs.readFileSync(f, 'utf8').includes('\n "a": 1'));
});

ok('原子性：目标永远要么是旧内容要么是新内容，不存在半截', () => {
  const f = path.join(sub('atomicity'), 'a.txt');
  writeTextAtomic(f, 'v1');
  let sawPartial = false;
  for (let i = 0; i < 30; i += 1) {
    writeTextAtomic(f, `v2-${i}`);
    const now = fs.readFileSync(f, 'utf8');
    if (now !== 'v1' && !now.startsWith('v2-')) sawPartial = true;
  }
  assert.strictEqual(sawPartial, false);
});

ok('renameWithRetry 成功时返回 attempts >= 1', () => {
  const dir = sub('rename-ok');
  const from = path.join(dir, 'a.tmp');
  const to = path.join(dir, 'a.txt');
  fs.writeFileSync(from, 'x');
  const r = renameWithRetry(from, to);
  assert.strictEqual(r.ok, true);
  assert.ok(r.attempts >= 1);
  assert.strictEqual(fs.readFileSync(to, 'utf8'), 'x');
});

ok('renameWithRetry 非瞬态错误直接抛，不做无意义重试', () => {
  const dir = sub('rename-enoent');
  assert.throws(
    () => renameWithRetry(path.join(dir, 'nope.tmp'), path.join(dir, 'a.txt')),
    /ENOENT/
  );
});

ok('renameWithRetry 的退避序列是 [0,25,75,200]（第一次不睡）', () => {
  assert.deepStrictEqual([...RENAME_DELAYS], [0, 25, 75, 200]);
  assert.strictEqual(RENAME_DELAYS[0], 0);
});

ok('linkExclusiveSync 首次创建成功', () => {
  const f = path.join(sub('lock-a'), 'lock');
  const r = linkExclusiveSync(f, '{"pid":1}');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), '{"pid":1}');
});

ok('linkExclusiveSync 目标已存在时失败，且**不改动**已有内容', () => {
  const dir = sub('lock-b');
  const f = path.join(dir, 'lock');
  linkExclusiveSync(f, 'first');
  const r = linkExclusiveSync(f, 'second');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.existed, true);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'first');
  assert.deepStrictEqual(tmpLeftovers(dir), [], '失败时不许留下 .tmp');
});

ok('linkExclusiveSync 失败时目标不会是空文件（open("wx") 的那个窗口）', () => {
  const dir = sub('lock-c');
  const f = path.join(dir, 'lock');
  linkExclusiveSync(f, 'x'.repeat(200));
  const before = fs.statSync(f).size;
  linkExclusiveSync(f, 'y');
  assert.strictEqual(fs.statSync(f).size, before);
  assert.ok(before > 0);
});

ok('sweepStaleTemps 只删够老的，不删刚写的', () => {
  const dir = sub('sweep-1');
  const old = path.join(dir, 'old.json.123.1.ab.tmp');
  const fresh = path.join(dir, 'fresh.json.123.2.cd.tmp');
  fs.writeFileSync(old, 'a');
  fs.writeFileSync(fresh, 'b');
  // ⚠️ 不能用 utimesSync 把 old 的 mtime 改到过去来造"陈旧"：
  //   utimes 只改 mtime，**ctime 会变成现在**，而判据取 max(mtime, ctime)，
  //   于是它照样被算成"刚写过"。这不是判据的 bug —— ctime 刚变说明元数据刚被
  //   谁动过，正是该保守对待的情况（宁可留一个垃圾，也不删正在用的文件）。
  //   所以这里反过来：把"现在"往后推（now 是注入参数，就是为这种断言留的），
  //   再把 fresh 的 mtime 对齐到那个"现在" —— 它 age=0，必须活着。
  const fakeNow = Date.now() + TMP_STALE_MS + 1_000;
  fs.utimesSync(fresh, new Date(fakeNow), new Date(fakeNow));
  const r = sweepStaleTemps(dir, { now: fakeNow });
  assert.strictEqual(r.removed, 1, '只该删掉 old 那一个');
  assert.ok(!fs.existsSync(old), 'old 必须被删');
  assert.ok(fs.existsSync(fresh), 'fresh 的 age 是 0，必须还在');
  assert.ok(r.freed > 0);
});

ok('sweepStaleTemps 不删目录（只删文件）', () => {
  const dir = sub('sweep-dir');
  const d = path.join(dir, 'sub.tmp');
  fs.mkdirSync(d);
  const future = Date.now() + TMP_STALE_MS + 120_000;
  const r = sweepStaleTemps(dir, { now: future });
  assert.strictEqual(r.removed, 0);
  assert.ok(fs.existsSync(d));
});

ok('sweepStaleTemps 支持 pattern（messages 目录只清 *.tmp）', () => {
  const dir = sub('sweep-pat');
  const a = path.join(dir, 'group_1.json');
  const b = path.join(dir, 'group_1.json.9.1.aa.tmp');
  fs.writeFileSync(a, '{}');
  fs.writeFileSync(b, '{}');
  const future = Date.now() + TMP_STALE_MS + 120_000;
  const r = sweepStaleTemps(dir, { pattern: /\.tmp$/, now: future });
  assert.strictEqual(r.removed, 1);
  assert.ok(fs.existsSync(a), '真正的数据文件绝不能被清扫碰到');
  assert.ok(!fs.existsSync(b));
});

ok('sweepStaleTemps 目录不存在时静默返回 0（第一次运行不该抛）', () => {
  const r = sweepStaleTemps(path.join(TMPROOT, 'no-such-dir'));
  assert.deepStrictEqual(r, { removed: 0, freed: 0, failed: 0 });
});

ok('truncateLinesAtomic 没超线时不动（每次 flush 都重写 = 天天空转）', () => {
  const f = path.join(sub('trunc-1'), 'log.jsonl');
  fs.writeFileSync(f, 'a\nb\nc\n');
  const r = truncateLinesAtomic(f, { maxLines: 10, keepLines: 5 });
  assert.strictEqual(r.changed, false);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'a\nb\nc\n');
});

ok('truncateLinesAtomic 超线时**留最后** keepLines 行（留前面 = 把最新证据删了）', () => {
  const f = path.join(sub('trunc-2'), 'log.jsonl');
  const lines = Array.from({ length: 30 }, (_, i) => `line-${i}`);
  fs.writeFileSync(f, `${lines.join('\n')}\n`);
  const r = truncateLinesAtomic(f, { maxLines: 20, keepLines: 10 });
  assert.strictEqual(r.changed, true);
  assert.strictEqual(r.before, 30);
  assert.strictEqual(r.after, 10);
  const kept = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
  assert.deepStrictEqual(kept, lines.slice(-10));
  assert.strictEqual(kept[kept.length - 1], 'line-29');
});

ok('truncateLinesAtomic 文件不存在时返回 changed:false（ENOENT 不该抛）', () => {
  const r = truncateLinesAtomic(path.join(sub('trunc-3'), 'nope.jsonl'));
  assert.strictEqual(r.changed, false);
});

ok('FILE_MODE 是 0o600（配置里有 apiKey 明文）', () => {
  assert.strictEqual(FILE_MODE, 0o600);
});

ok('写出来的文件不带其他用户的位（POSIX；Windows 上 chmod 无效但也不该抛）', () => {
  if (process.platform === 'win32') return;
  const f = path.join(sub('mode'), 'secret.json');
  writeJsonAtomic(f, { apiKey: 'x' });
  const mode = fs.statSync(f).mode & 0o777;
  assert.strictEqual(mode, 0o600);
});

// 收尾：清掉整个临时根目录
fs.rmSync(TMPROOT, { recursive: true, force: true });

console.log(`✓ atomic-write 自测通过（${pass} 项）`);
