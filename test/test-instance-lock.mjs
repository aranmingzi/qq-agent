#!/usr/bin/env node
// [instance-lock] 单实例锁判据自测。
// 全部 IO 注入：pidAlive 用假探针（let alive = true 切换），锁文件放在 mkdtemp
// 临时目录里，不碰真实 data/。覆盖接管矩阵七个格 + 心跳 + 释放 + exit code 常量。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  acquireInstanceLock,
  beatInstanceLock,
  releaseInstanceLock,
  LOCK_HEARTBEAT_MS,
  LOCK_STALE_AFTER_BEATS,
  LOCK_REFUSE_EXIT_CODE,
  HEARTBEAT_KINDS,
} from '../src/instance-lock.js';

let pass = 0;
function ok(name, fn) {
  fn();
  pass += 1;
  console.log('  ✓', name);
}

console.log('[instance-lock]');

const TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-instance-lock-'));
const FRESH_DIR = path.join(TMPROOT, `d-${Date.now()}`); // 每条断言换新目录，避免互相污染
let dirSeq = 0;
function newDir() {
  dirSeq += 1;
  const dir = path.join(TMPROOT, `d-${dirSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

try {
  ok('常量：心跳 45s / 过期 2 拍 / 拒绝退出码 3（不是 1，面板要区分"自己崩了"）', () => {
    assert.strictEqual(LOCK_HEARTBEAT_MS, 45000);
    assert.strictEqual(LOCK_STALE_AFTER_BEATS, 2);
    assert.strictEqual(LOCK_REFUSE_EXIT_CODE, 3);
  });

  ok('首启：无锁文件 → running', () => {
    let alive = true;
    const r = acquireInstanceLock(path.join(newDir(), '.instance.lock'), { pidAlive: () => alive, pid: 111, bootToken: 'tok-A' });
    assert.strictEqual(r.status, 'running');
    assert.strictEqual(r.previous, null);
  });

  ok('第二实例：活实例 + 心跳新鲜 → refused，reason 带 exit 3', () => {
    let alive = true;
    const dir = newDir();
    const lockFile = path.join(dir, '.instance.lock');
    acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 111, bootToken: 'tok-A' });
    const r2 = acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 222 });
    assert.strictEqual(r2.status, 'refused');
    assert.ok(r2.reason.includes('3'), `reason 应提到退出码 3：${r2.reason}`);
    assert.ok(r2.reason.includes('111'), `reason 应带上占锁的 pid：${r2.reason}`);
    // refused 的 beat/release 是安全的空操作，不会误删别人的锁
    assert.strictEqual(r2.beat().kind, HEARTBEAT_KINDS.READ_FAIL);
    r2.release();
    assert.ok(fs.existsSync(lockFile), 'refused 一方不许删掉别人的锁');
  });

  ok('释放后再拿 → running', () => {
    let alive = true;
    const dir = newDir();
    const lockFile = path.join(dir, '.instance.lock');
    const a = acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 111, bootToken: 'tok-A' });
    a.release();
    assert.ok(!fs.existsSync(lockFile), 'release 后锁文件应消失');
    const b = acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 222, bootToken: 'tok-B' });
    assert.strictEqual(b.status, 'running');
  });

  ok('owner 已死 → 接管 running，previous 记下前任，锁体换成新 pid，旧锁留 .dead- 档', () => {
    let alive = true;
    const dir = newDir();
    const lockFile = path.join(dir, '.instance.lock');
    acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 111, bootToken: 'tok-A' });
    alive = false; // 前任死了，锁还躺在盘上
    const r = acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 333, bootToken: 'tok-C' });
    assert.strictEqual(r.status, 'running');
    assert.strictEqual(r.previous.pid, 111, 'previous 应记录前任 pid');
    const body = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    assert.strictEqual(body.pid, 333, '锁体应换成接管者');
    assert.strictEqual(body.bootToken, 'tok-C');
    assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('.instance.lock.dead-')), '旧锁应改名留档');
  });

  ok('pid 复用（活着但心跳停了 2+ 拍）→ 接管，旧锁留 .stale- 档', () => {
    let alive = true;
    const dir = newDir();
    const lockFile = path.join(dir, '.instance.lock');
    acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 111, bootToken: 'tok-A' });
    const raw = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    raw.beatAt = Date.now() - LOCK_HEARTBEAT_MS * (LOCK_STALE_AFTER_BEATS + 1);
    fs.writeFileSync(lockFile, JSON.stringify(raw));
    const r = acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 444, bootToken: 'tok-D' });
    assert.strictEqual(r.status, 'running');
    assert.strictEqual(r.previous.pid, 111);
    assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('.instance.lock.stale-')), '尸体锁应留档');
  });

  ok('损坏锁 → degraded 放行 + 留 .corrupt- 档，不拒绝启动', () => {
    let alive = true;
    const dir = newDir();
    const lockFile = path.join(dir, '.instance.lock');
    fs.writeFileSync(lockFile, '{not json');
    const r = acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 555, bootToken: 'tok-E' });
    assert.strictEqual(r.status, 'degraded');
    assert.ok(r.reason.length > 0);
    assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('.instance.lock.corrupt-')), '现场应留档');
    const body = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    assert.strictEqual(body.pid, 555, 'degraded 也要真正拿到锁');
  });

  ok('心跳：beat 真的刷新 beatAt 且 kind=beat', () => {
    let alive = true;
    const dir = newDir();
    const lockFile = path.join(dir, '.instance.lock');
    const a = acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 111, bootToken: 'tok-A', now: () => 1000 });
    const r = a.beat();
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.kind, HEARTBEAT_KINDS.BEAT);
    const body = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    assert.ok(body.beatAt >= 1000, `beatAt 应更新：${body.beatAt}`);
    assert.strictEqual(body.pid, 111, '心跳只刷时间不换身份');
    assert.strictEqual(body.bootToken, 'tok-A');
  });

  ok('心跳写失败 → {ok:false, kind:write-fail}，不抛、不退出', () => {
    let alive = true;
    const dir = newDir();
    const lockFile = path.join(dir, '.instance.lock');
    // 注入一个总是抛错的 writeTextAtomic 路径：把锁文件变成目录，写必炸
    const a = acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 111, bootToken: 'tok-A' });
    a.release();
    fs.mkdirSync(lockFile); // 同名目录：writeTextAtomic 的 rename 必失败
    const r = a.beat();
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.kind, HEARTBEAT_KINDS.WRITE_FAIL);
  });

  ok('beatInstanceLock 包装：非函数输入返回 read-fail 哨兵', () => {
    const r = beatInstanceLock(null);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.kind, HEARTBEAT_KINDS.READ_FAIL);
  });

  ok('释放：错 token 不删（锁已易主），对 token 才删', () => {
    let alive = true;
    const dir = newDir();
    const lockFile = path.join(dir, '.instance.lock');
    acquireInstanceLock(lockFile, { pidAlive: () => alive, pid: 111, bootToken: 'tok-H' });
    const wrong = releaseInstanceLock(lockFile, { bootToken: 'tok-WRONG' });
    assert.strictEqual(wrong.removed, false, '错 token 不许删');
    assert.ok(fs.existsSync(lockFile));
    const right = releaseInstanceLock(lockFile, { bootToken: 'tok-H' });
    assert.strictEqual(right.removed, true);
    assert.ok(!fs.existsSync(lockFile));
  });

  ok('改名失败时接管退化为 refused（宁可拒绝也不双活）', () => {
    let alive = false;
    const dir = newDir();
    const lockFile = path.join(dir, '.instance.lock');
    acquireInstanceLock(lockFile, { pidAlive: () => true, pid: 111, bootToken: 'tok-A' });
    // 注入一个总是抛错的 rename：尸体锁移不走
    const r = acquireInstanceLock(lockFile, {
      pidAlive: () => alive,
      pid: 333,
      bootToken: 'tok-C',
      rename: () => { throw new Error('EBUSY'); },
    });
    assert.strictEqual(r.status, 'refused', `rename 失败应 refused，实际 ${r.status}`);
    assert.ok(fs.existsSync(lockFile), '原锁保持原样');
  });

  console.log(`✓ instance-lock 自测通过（${pass} 项）`);
} finally {
  fs.rmSync(TMPROOT, { recursive: true, force: true });
}
