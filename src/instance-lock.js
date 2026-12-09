import fs from 'node:fs';
import { linkExclusiveSync, writeTextAtomic } from './atomic-write.js';

/**
 * headless 单实例锁（P1-3，学自 Estrella 的 bridge-lock.js，2026-10-31）。
 *
 * 为什么要有这个文件：
 *   Electron 壳有 `app.requestSingleInstanceLock()`（electron/main.js），
 *   但 `npm run server` / `node src/server.js` 这条 headless 路径没有 ——
 *   而 start() 的端口自适应（3210 占了就试 3211）会把第二个实例**静默**
 *   放到 3211 上去：白跑全部定时器、抢同一条 OneBot WS、每次回复发两遍，
 *   控制台还打开在 3210 那个（旧）实例上。端口自适应防的是"旧实例还没退干净
 *   新的就起不来"，不是"两个实例同时活着"，这两个需求需要两道不同的闸。
 *
 * 为什么用锁文件而不是端口：
 *   端口正是要自适应的东西，拿它当锁等于没锁。锁文件给的是"数据目录"这一
 *   更本质的边界 —— 两个实例真正的冲突点是同一个 data/ 目录（消息、会话、
 *   usage 账本、OneBot 连接），不是同一个端口号。
 *
 * 为什么独占创建用 link 不用 open(wx)：
 *   `openSync(file, 'wx')` 会先创建出一个空文件、然后才写内容。在这两步之间，
 *   另一个进程读到 0 字节的锁文件，判成"锁损坏"，于是接管 —— 两个实例都活着。
 *   `linkSync(tmp, file)` 是原子的：目标要么带着完整内容出现，要么不存在。
 *   （文件系统不支持硬链接时才退化成 wx，见 atomic-write.js。）
 *
 * 心跳（beatInstanceLock）：锁文件里的 pid 可能属于一个已经僵死但没退干净的
 *   进程，也可能属于**复用了 pid 的无关新进程**。所以判活不只需要 pidAlive，
 *   还需要锁内容里的 bootToken（进程启动时生成的一次性令牌）与心跳时间戳 ——
 *   心跳停在 2 个周期以前，即使 pid 还活着（被系统复用），也判死。
 *
 * 接管矩阵（acquireInstanceLock 的每种结局，方向分开定）：
 *   · 无锁文件               → 拿锁，running。
 *   · 有锁、owner 已死       → 拿锁，running（接管，淘汰的是尸体）。
 *   · 有锁、owner 活着       → refused（exit 3）。**不去接管一个活着的实例**
 *                              —— 它可能正在写盘，抢走锁 = 两个实例都以为
 *                              自己是唯一的。
 *   · 锁文件读不了/内容损坏   → degraded 放行 + 留档（把坏锁改名 .corrupt-*，
 *                              与 json-store 的坏文件隔离同一套做法）。
 *                              删掉重来 = 销毁唯一的现场证据。
 *   · 探针（pidAlive）不可用  → 放行 + 留档。锁的目的是防双活，不是把所有
 *                              拿不准的启动都卡死 —— headless 常驻后台，
 *                              拒绝启动 = 功能静默死掉，比偶尔双活更糟。
 *
 * exit code 3（LOCK_REFUSE_EXIT_CODE）：不用 1。exit 1 是"崩了"，调用方
 *   （Electron 壳、pm2、脚本）需要能区分"自己崩了"和"被拒绝"—— 后者不该
 *   触发重启策略，否则两个实例会互相拉起对方，锁反而制造了抖动。
 */

export const LOCK_HEARTBEAT_MS = 45_000;
/** 心跳超过几个周期没更新就判 owner 已死（含 pid 被复用的情形）。 */
export const LOCK_STALE_AFTER_BEATS = 2;
/** 被拒绝时的退出码。刻意不用 1 —— 见文件头注释。 */
export const LOCK_REFUSE_EXIT_CODE = 3;

/** 心跳原因枚举。判据认枚举不认文案 —— 文案改了判据不能跟着碎。 */
export const HEARTBEAT_KINDS = Object.freeze({
  BEAT: 'beat',
  WRITE_FAIL: 'write-fail',
  READ_FAIL: 'read-fail',
});

const STALE_MS = LOCK_HEARTBEAT_MS * LOCK_STALE_AFTER_BEATS;

function lockBodyOf({ pid, bootToken, startedAt, beatAt, kind }) {
  return JSON.stringify({ pid, bootToken, startedAt, beatAt, kind }) + '\n';
}

function parseLock(raw) {
  try {
    const body = JSON.parse(raw);
    if (!body || typeof body !== 'object') return null;
    return {
      pid: Number(body.pid) || 0,
      bootToken: String(body.bootToken || ''),
      startedAt: Number(body.startedAt) || 0,
      beatAt: Number(body.beatAt) || 0,
      kind: String(body.kind || ''),
    };
  } catch {
    return null;
  }
}

/**
 * 拿锁。所有 IO 可注入（linkExclusive / writeFile / readFile / rename / unlink /
 * pidAlive / now），测试用临时目录 + 假探针，不碰真实 data 目录。
 *
 * @returns {{ status:'running'|'degraded'|'refused',
 *             reason:string, previous?:object|null, beat:Function, release:Function }}
 */
export function acquireInstanceLock(lockFile, {
  pid = process.pid,
  bootToken,
  pidAlive = (p) => {
    try { process.kill(p, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
  },
  linkExclusive = linkExclusiveSync,
  readFile = null,
  rename = null,
  unlink = null,
  now = Date.now,
} = {}) {
  const readRaw = readFile ?? ((f) => fs.readFileSync(f, 'utf8'));
  const renameRaw = rename ?? ((from, to) => fs.renameSync(from, to));
  const unlinkRaw = unlink ?? ((f) => fs.unlinkSync(f));
  const token = bootToken || `boot-${now()}-${Math.random().toString(36).slice(2, 10)}`;
  const startedAt = now();

  const beat = () => {
    try {
      // 心跳必须重写整个锁文件（保留 owner 身份，刷新 beatAt）。
      // 用普通原子写而不是 link —— 锁已经是我们的了。
      writeTextAtomic(lockFile, lockBodyOf({ pid, bootToken: token, startedAt, beatAt: now(), kind: HEARTBEAT_KINDS.BEAT }));
      return { ok: true, kind: HEARTBEAT_KINDS.BEAT };
    } catch (error) {
      // 心跳写失败不打断运行：锁描述的是"谁在跑"，写不进去时贸然退出
      // 等于自己把自己的锁拆了。返回 write-fail 让调用方决定要不要告警。
      return { ok: false, kind: HEARTBEAT_KINDS.WRITE_FAIL, error };
    }
  };

  let raw = null;
  try {
    raw = readRaw(lockFile);
  } catch { /* 无锁文件：正常首启路径 */ }
  let takeoverRaw = null;

  if (raw != null) {
    const prev = parseLock(raw);
    if (!prev) {
      // 内容损坏 → degraded 放行 + 留档（不删，保留现场）。
      try { renameRaw(lockFile, `${lockFile}.corrupt-${startedAt}`); } catch { /* 连改名都失败就让它留着 */ }
      const r = acquireFresh();
      return { ...r, status: 'degraded', reason: '锁文件内容损坏，已留档后接管', previous: null };
    }
    const alive = prev.pid > 0 ? pidAlive(prev.pid) : false;
    const fresh = now() - prev.beatAt < STALE_MS;
    if (alive && fresh) {
      return {
        status: 'refused',
        reason: `已有实例在运行（pid ${prev.pid}，心跳 ${Math.round((now() - prev.beatAt) / 1000)}s 前）。退出码 ${LOCK_REFUSE_EXIT_CODE}`,
        previous: prev,
        beat: () => ({ ok: false, kind: HEARTBEAT_KINDS.READ_FAIL }),
        release: () => {},
      };
    }
    if (!alive) {
      // owner 已死 → 接管。旧锁文件必须先移走：linkExclusive 撞上 EEXIST
      // 会被 acquireFresh 判成"被别人抢了"，接管路径就永远走不通。
      // 改名留档而不是直接删 —— 死掉的 owner 也可能死于一场没查清的事故。
      try { renameRaw(lockFile, `${lockFile}.dead-${startedAt}`); } catch { /* 删不掉就让它挡路：refused 比双活安全 */ }
      takeoverRaw = raw;
    } else {
      // pid 活着但心跳停了 → 大概率 pid 被系统复用，锁是尸体的。
      // 放行接管，但先把旧锁改名留档。
      try { renameRaw(lockFile, `${lockFile}.stale-${startedAt}`); } catch { /* 同上 */ }
      takeoverRaw = raw;
    }
    // alive=false 或刚留档 → 走正常拿锁。
  }

  /** 释放：只在自己仍是 owner（bootToken 匹配）时才删 —— 防止误删后来者的锁。 */
  function release() {
    try {
      const prev = parseLock(readRaw(lockFile));
      if (prev && prev.bootToken !== token) return { removed: false, reason: '锁已易主' };
      unlinkRaw(lockFile);
      return { removed: true };
    } catch {
      return { removed: false, reason: '锁文件已不存在' };
    }
  }

  function acquireFresh() {
    const body = lockBodyOf({ pid, bootToken: token, startedAt, beatAt: startedAt, kind: HEARTBEAT_KINDS.BEAT });
    const r = linkExclusive(lockFile, body);
    if (!r.ok) {
      // 拿锁瞬间发现被别人抢了（EEXIST）→ 与"已有活实例"同判：refused。
      return {
        status: 'refused',
        reason: `拿锁时发现锁已被占用（link 返回 existed）。退出码 ${LOCK_REFUSE_EXIT_CODE}`,
        previous: null,
        beat: () => ({ ok: false, kind: HEARTBEAT_KINDS.READ_FAIL }),
        release: () => {},
      };
    }
    return { status: 'running', reason: '', previous: null, beat, release };
  }

  const freshResult = acquireFresh();
  if (takeoverRaw != null && freshResult.status === 'running') {
    // 走到这说明接管了旧锁（owner 已死或心跳过期）。
    return { ...freshResult, status: 'running', reason: '', previous: parseLock(takeoverRaw) };
  }
  return freshResult;
}

/**
 * 心跳。返回 { ok, kind } —— kind 是 HEARTBEAT_KINDS 枚举，不是文案。
 * 调用方按 kind 分支（write-fail 可以告警但不退出；beat 是常态）。
 */
export function beatInstanceLock(beat) {
  return typeof beat === 'function' ? beat() : { ok: false, kind: HEARTBEAT_KINDS.READ_FAIL };
}

/** 释放锁：只在自己仍是 owner（bootToken 匹配）时才删 —— 防止误删后来者的锁。 */
export function releaseInstanceLock(lockFile, { bootToken, readFile = null, unlink = null } = {}) {
  const readRaw = readFile ?? ((f) => fs.readFileSync(f, 'utf8'));
  const unlinkRaw = unlink ?? ((f) => fs.unlinkSync(f));
  try {
    const prev = parseLock(readRaw(lockFile));
    if (prev && bootToken && prev.bootToken !== bootToken) return { removed: false, reason: '锁已易主' };
    unlinkRaw(lockFile);
    return { removed: true };
  } catch {
    return { removed: false, reason: '锁文件已不存在' };
  }
}
