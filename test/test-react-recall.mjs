// 表情回应 + 撤回自测（批次 C1）。
//
// 这两件事都**不可挽回**：贴错表情是社交事故，撤错消息是直接删掉一句话。
// 所以断言的重点不在"能不能调通"，而在**判据**：
//   · 只接受自己发的消息撤回（撤别人的＝删别人的话）；
//   · 刚过两分钟就不许再试（服务端必拒，撞一次就是一轮白跑）；
//   · 表情名认不出来时必须给清单，**绝不猜一个最近的**；
//   · 协议端不支持时要能被拉黑，不能每轮都去撞一遍。
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-react-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { OneBotClient } = await import('../src/onebot.js');
const { ChatStore } = await import('../src/store.js');
const { REACTIONS, REACTION_NAMES, resolveReaction, describeReactions } = await import('../src/emoji-react.js');
const { canRecall, RECALL_WINDOW_MS } = await import('../src/recall-rule.js');

let pass = 0;
function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('  ✓', name);
  } catch (error) {
    console.error('  ✗', name, '\n    ', error?.message ?? error);
    process.exitCode = 1;
  }
}
async function okAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('  ✓', name);
  } catch (error) {
    console.error('  ✗', name, '\n    ', error?.message ?? error);
    process.exitCode = 1;
  }
}

/** mock OneBot HTTP：记录每次调用，按 judge 决定回包。 */
function createMock({ judge = () => ({ ok: true }) } = {}) {
  const state = { calls: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const action = String(req.url || '').replace(/^\//, '');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    state.calls.push({ action, body });
    const r = judge({ action, body }) || {};
    res.writeHead(r.status || 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(r.ok === false
      ? { status: 'failed', retcode: r.retcode ?? 1200, message: r.message ?? 'failed' }
      : { status: 'ok', retcode: 0, data: { result: true }, message: '' }));
  });
  return {
    state,
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return server.address().port;
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

console.log('[react / recall]');

// ── 1. 表情名的翻译层 ────────────────────────────────────────────────
ok('表情清单：14 个，名字与 id 都唯一', () => {
  assert.ok(REACTION_NAMES.length >= 10 && REACTION_NAMES.length <= 20, '太少没得选，太多会去挑第 37 个');
  const ids = REACTION_NAMES.map((n) => REACTIONS[n].id);
  assert.equal(new Set(ids).size, ids.length, 'id 撞了：两个名字指向同一个表情');
  assert.equal(new Set(REACTION_NAMES).size, REACTION_NAMES.length);
});

ok('认名字：大小写/空格/连字符都归一', () => {
  assert.equal(resolveReaction('thumbs_up')?.id, REACTIONS.thumbs_up.id);
  assert.equal(resolveReaction('Thumbs-Up')?.name, 'thumbs_up');
  assert.equal(resolveReaction('  HEART ')?.name, 'heart');
});

ok('认数字：直接给 emoji_id 也认', () => {
  assert.equal(resolveReaction(String(REACTIONS.doge.id))?.name, 'doge');
});

ok('认不出来就返回 null —— 绝不猜一个最近的', () => {
  assert.equal(resolveReaction('smile'), null, 'smile 不在这 14 个里，必须拒，不能退到 laugh');
  assert.equal(resolveReaction(''), null);
  assert.equal(resolveReaction(null), null);
  assert.equal(resolveReaction('999999'), null);
});

ok('给模型看的清单里每个名字都在（否则模型照着填会失败）', () => {
  const text = describeReactions();
  for (const n of REACTION_NAMES) assert.ok(text.includes(n), `清单里少了 ${n}`);
});

// ── 2. 撤回判据 ─────────────────────────────────────────────────────
const selfEntry = (over = {}) => ({ mid: '123456', self: true, ts: 1_000_000, text: '说错了', ...over });

ok('撤回：找不到这条 → 拒', () => {
  assert.equal(canRecall({ entry: null }).ok, false);
});

ok('撤回：没有 QQ 消息 id（只有本地序号）→ 拒', () => {
  const v = canRecall({ entry: selfEntry({ mid: null }) });
  assert.equal(v.ok, false);
  assert.match(v.reason, /id/);
});

ok('撤回：不是自己发的 → 拒（撤别人的＝删别人的话）', () => {
  const v = canRecall({ entry: selfEntry({ self: false }) });
  assert.equal(v.ok, false);
  assert.match(v.reason, /自己/);
});

ok('撤回：窗口内放行', () => {
  assert.equal(canRecall({ entry: selfEntry(), now: 1_000_000 + 119_000 }).ok, true);
});

ok('撤回：刚好 120000ms 还能撤，多 1ms 就不许再试', () => {
  assert.equal(canRecall({ entry: selfEntry(), now: 1_000_000 + RECALL_WINDOW_MS }).ok, true, '边界应放行');
  assert.equal(canRecall({ entry: selfEntry(), now: 1_000_000 + RECALL_WINDOW_MS + 1 }).ok, false);
});

ok('撤回：时间戳在未来（时钟漂移）不倒扣成负数', () => {
  assert.equal(canRecall({ entry: selfEntry(), now: 999_000 }).ok, true);
});

// ── 3. 出站调用形态 ─────────────────────────────────────────────────
await okAsync('贴表情：动作名 set_msg_emoji_like，message_id 是字符串、set=true', async () => {
  const mock = createMock();
  const port = await mock.listen();
  const ob = new OneBotClient({ wsUrl: '', httpUrl: `http://127.0.0.1:${port}` });
  await ob.reactMessage('98765', REACTIONS.thumbs_up.id);
  await mock.close();
  assert.equal(mock.state.calls.length, 1);
  const c = mock.state.calls[0];
  assert.equal(c.action, 'set_msg_emoji_like');
  assert.equal(typeof c.body.message_id, 'string', 'napcat 的 short id 查表要字符串：' + JSON.stringify(c.body));
  assert.equal(c.body.message_id, '98765');
  assert.equal(c.body.emoji_id, String(REACTIONS.thumbs_up.id));
  assert.equal(c.body.set, true);
});

await okAsync('撤回：动作名 delete_msg，参数只有 message_id', async () => {
  const mock = createMock();
  const port = await mock.listen();
  const ob = new OneBotClient({ wsUrl: '', httpUrl: `http://127.0.0.1:${port}` });
  await ob.recallMessage('98765');
  await mock.close();
  assert.equal(mock.state.calls[0].action, 'delete_msg');
  assert.equal(mock.state.calls[0].body.message_id, '98765');
});

await okAsync('空 id 直接在本机拒（不发请求出去）', async () => {
  const mock = createMock();
  const port = await mock.listen();
  const ob = new OneBotClient({ wsUrl: '', httpUrl: `http://127.0.0.1:${port}` });
  await assert.rejects(() => ob.reactMessage('', 76), /需要消息 id/);
  await assert.rejects(() => ob.recallMessage(null), /需要消息 id/);
  await mock.close();
  assert.equal(mock.state.calls.length, 0);
});

await okAsync('表情 id 不是数字 → 本机拒（别拿脏参数去撞协议端）', async () => {
  const mock = createMock();
  const port = await mock.listen();
  const ob = new OneBotClient({ wsUrl: '', httpUrl: `http://127.0.0.1:${port}` });
  await assert.rejects(() => ob.reactMessage('1', 'thumbs_up'), /数字/);
  await mock.close();
  assert.equal(mock.state.calls.length, 0);
});

await okAsync('协议端 404 → EPLATFORM_UNSUPPORTED，且第二次不再发请求', async () => {
  const mock = createMock({ judge: () => ({ ok: false, status: 404, retcode: 1404 }) });
  const port = await mock.listen();
  const ob = new OneBotClient({ wsUrl: '', httpUrl: `http://127.0.0.1:${port}` });
  await assert.rejects(() => ob.reactMessage('1', 76), (e) => e.code === 'EPLATFORM_UNSUPPORTED');
  const before = mock.state.calls.length;
  await assert.rejects(() => ob.reactMessage('1', 76), (e) => e.code === 'EPLATFORM_UNSUPPORTED');
  await mock.close();
  assert.equal(mock.state.calls.length, before, '已经被拉黑的动作不该每轮再去撞一次');
  assert.equal(ob.capabilities().supports('set_msg_emoji_like'), false);
});

// ── 4. 自己的消息必须带 mid 才撤得动 ────────────────────────────────
ok('appendSelf 存下 mid（以前写死 null，撤回永远查不到）', () => {
  const store = new ChatStore(0);
  const a = store.appendSelf('group:1', { text: '我说的话', ts: 1_000, mid: 555 });
  assert.equal(String(a.mid), '555');
  assert.equal(String(store.findByMid('group:1', 555)?.text), '我说的话');
});

ok('appendSelf 没拿到 mid 时仍然是 null（不能编一个假的）', () => {
  const store = new ChatStore(0);
  const a = store.appendSelf('group:2', { text: '不知 mid', ts: 1_000 });
  assert.equal(a.mid, null);
});

ok('appendSelf 把数字 mid 统一成字符串（避免 555 与 "555" 查不到）', () => {
  const store = new ChatStore(0);
  const a = store.appendSelf('group:3', { text: 'x', ts: 1, mid: 10086 });
  assert.equal(typeof a.mid, 'string');
  assert.ok(store.findByMid('group:3', '10086'));
});

console.log(`\n[react / recall] 结果 ${pass} 通过 / ${process.exitCode ? 1 : 0} 失败`);
if (process.exitCode) console.error('有失败项');
