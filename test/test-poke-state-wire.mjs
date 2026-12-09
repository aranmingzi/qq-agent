// 拍一拍前置判定的**接线**测试：orchestrator 有没有真的把这个状态送进动作集。
//
// 为什么要单独一份（照抄 test-sticker-quota-wire.mjs 的教训）：
// test-gesture.mjs 只证明"pokeBudget 算得对"，而真正会坏的是**接线**——
// 第 3 轮就出现过"规则 18 项全绿、接线把 sendQuota 写死成 -1"的情况。
//
// 这里用真实的 Orchestrator + 真实 store，断言四件事：
//   ① 会话冷却中 → 动作集里没有"拍一拍"，note 里写了 gesture.js 的原话；
//   ② 连戳炸毛 → kind=angry，理由里有"毛着"；
//   ③ 深夜 → kind=quiet，理由来自时段；心情低 → kind=mood；
//   ④ 一切正常 → 能拍，note 不提拍一拍。
//
// ⚠️ 每个用例必须用**自己的 chatKey**：ChatStore 是懒加载 + 落盘的，
//    同一个群号在用例之间会累积历史（第二个用例刚埋了 4 次连戳，
//    第三个用例新 new 出来的 store 会从磁盘把那些读回来）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-poke-wire-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const { Orchestrator } = await import('../src/orchestrator.js');
const { ChatStore } = await import('../src/store.js');
const { SendQueue } = await import('../src/sender.js');
const { SessionRegistry } = await import('../src/sessions.js');
const { createEventBus } = await import('../src/util.js');
const { planActions } = await import('../src/action-planner.js');
const { updateConfig } = await import('../src/config.js');

let pass = 0;
async function ok(name, fn) {
  try {
    await fn();
  } catch (e) {
    console.error('  ✗', name, '\n     ', e?.message ?? e);
    process.exitCode = 1;
    return;
  }
  pass += 1;
  console.log('  ✓', name);
}

const SELF = '99999';
const platform = { selfId: SELF, async sendText() { return { message_id: 'm1' }; }, async sendPoke() { return {}; } };

let chatSeq = 0;
/** 每个用例一个全新的群号 —— 避免落盘历史串场。 */
function newChatKey() {
  chatSeq += 1;
  return `group:${600000000 + chatSeq}`;
}

function buildOrch() {
  const store = new ChatStore();
  const sender = new SendQueue({ platform, store });
  const sessions = new SessionRegistry(5);
  const memory = { formatForPrompt: () => '', recent: () => [], remember: () => {}, note: () => {} };
  const bus = createEventBus();
  const orch = new Orchestrator({ store, memory, sender, sessions, onebot: { selfId: SELF }, emit: bus.emit });
  return { orch, store, sender };
}

/** 造一条"她自己拍过某人"的存档（格式必须与 sender.poke 一致）。 */
function seedOwnPoke(store, chatKey, ts, target = '20001', name = '甲') {
  store.appendSelf(chatKey, { text: `[拍一拍] 你拍了拍 ${name}(QQ:${target})`, ts });
}

/** 造一条"别人拍了她"的入站存档。 */
function seedInboundPoke(store, chatKey, ts, fromId = '20001', name = '甲') {
  store.appendIncoming(chatKey, { senderId: fromId, senderName: name, text: `[拍一拍] ${name} 拍了拍你`, ts });
}

/** 固定"此刻"是某天下午 3 点（避开深夜闸门），跑完还原。 */
async function atHour(hour, fn) {
  const realNow = Date.now;
  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  Date.now = () => d.getTime();
  try { return await fn(); } finally { Date.now = realNow; }
}

const BASE_GESTURE = { enabled: true, pokeCooldownMs: 45000, pokeTargetCooldownMs: 1200000, quietFromHour: 0, quietToHour: 6, sadMoodBelow: 35, pokeAngryAt: 4 };

console.log('[poke-state-wire]');

// ── ① 会话冷却 ───────────────────────────────────────────────────────────
await ok('刚拍过 → canSend=false / kind=cooldown，动作集里没有"拍一拍"', async () => {
  const { orch } = buildOrch();
  const chat = newChatKey();
  updateConfig({ gesture: { ...BASE_GESTURE } });
  await atHour(15, () => {
    seedOwnPoke(orch.store, chat, Date.now() - 5000);   // 5 秒前拍过
    const st = orch.pokeState(chat, { moodScore: 60 });
    assert.equal(st.canSend, false, '5 秒前拍过、冷却 45 秒 → 应该挡下');
    assert.equal(st.kind, 'cooldown');
    assert.match(st.reason, /刚拍过/);

    const plan = planActions({ kind: 'group', tier: 'direct', hour: 15, moodScore: 60, poke: st, rng: () => 0.5 });
    assert.equal(plan.allowed.some((a) => a.name === 'poke'), false, '挡下时不该把拍一拍列进动作集');
    assert.equal(plan.budgets.poke, 0);
    assert.match(plan.note, /这轮别拍/);
    assert.match(plan.note, /刚拍过/, 'note 里必须是 gesture.js 的原话，不能另造说法');
  });
});

await ok('冷却已过 → canSend=true，动作集里有"拍一拍"，note 不提拍', async () => {
  const { orch } = buildOrch();
  const chat = newChatKey();
  updateConfig({ gesture: { ...BASE_GESTURE } });
  await atHour(15, () => {
    seedOwnPoke(orch.store, chat, Date.now() - 120000);  // 2 分钟前拍过
    const st = orch.pokeState(chat, { moodScore: 60 });
    assert.equal(st.canSend, true, `实际 ${JSON.stringify(st)}`);
    const plan = planActions({ kind: 'group', tier: 'direct', hour: 15, moodScore: 60, poke: st, rng: () => 0.5 });
    assert.equal(plan.allowed.some((a) => a.name === 'poke'), true);
    assert.equal(plan.budgets.poke, 1);
    assert.doesNotMatch(plan.note, /这轮别拍/);
  });
});

// ── ② 连戳炸毛 ───────────────────────────────────────────────────────────
await ok('被连戳 4 下 → kind=angry，理由里说"毛着"', async () => {
  const { orch } = buildOrch();
  const chat = newChatKey();
  updateConfig({ gesture: { ...BASE_GESTURE, pokeCooldownMs: 0 } });
  await atHour(15, () => {
    const now = Date.now();
    for (let i = 0; i < 4; i += 1) seedInboundPoke(orch.store, chat, now - 10000 + i * 1000);
    const st = orch.pokeState(chat, { moodScore: 60 });
    assert.equal(st.canSend, false, `实际 ${JSON.stringify(st)}`);
    assert.equal(st.kind, 'angry');
    assert.match(st.reason, /毛着/);
    assert.match(st.reason, /4/);

    const plan = planActions({ kind: 'group', tier: 'direct', hour: 15, moodScore: 60, poke: st, rng: () => 0.5 });
    assert.equal(plan.budgets.poke, 0);
    assert.match(plan.note, /毛着/);
  });
});

await ok('只戳了 2 下（未到阈值）→ 不炸毛，照常有拍一拍', async () => {
  const { orch } = buildOrch();
  const chat = newChatKey();
  updateConfig({ gesture: { ...BASE_GESTURE, pokeCooldownMs: 0 } });
  await atHour(15, () => {
    const now = Date.now();
    for (let i = 0; i < 2; i += 1) seedInboundPoke(orch.store, chat, now - 10000 + i * 1000);
    const st = orch.pokeState(chat, { moodScore: 60 });
    assert.notEqual(st.kind, 'angry', `实际 ${JSON.stringify(st)}`);
    assert.equal(st.canSend, true);
  });
});

// ── ③ 深夜 / 心情 ────────────────────────────────────────────────────────
await ok('深夜 3 点 → kind=quiet，理由来自时段', async () => {
  const { orch } = buildOrch();
  const chat = newChatKey();
  updateConfig({ gesture: { ...BASE_GESTURE, pokeCooldownMs: 0 } });
  await atHour(3, () => {
    const st = orch.pokeState(chat, { moodScore: 60 });
    assert.equal(st.canSend, false, `实际 ${JSON.stringify(st)}`);
    assert.equal(st.kind, 'quiet');
    assert.match(st.reason, /这个点/);
  });
});

await ok('心情 20（低于 sadMoodBelow=35）→ kind=mood', async () => {
  const { orch } = buildOrch();
  const chat = newChatKey();
  updateConfig({ gesture: { ...BASE_GESTURE, pokeCooldownMs: 0 } });
  await atHour(15, () => {
    const st = orch.pokeState(chat, { moodScore: 20 });
    assert.equal(st.canSend, false, `实际 ${JSON.stringify(st)}`);
    assert.equal(st.kind, 'mood');
    assert.match(st.reason, /心情/);
  });
});

// ── ④ 功能关掉 / 兜底 ────────────────────────────────────────────────────
await ok('gesture.enabled=false → kind=off', async () => {
  const { orch } = buildOrch();
  const chat = newChatKey();
  updateConfig({ gesture: { enabled: false } });
  const st = orch.pokeState(chat, { moodScore: 60 });
  assert.equal(st.canSend, false);
  assert.equal(st.kind, 'off');
  assert.match(st.reason, /关掉了/);
});

await ok('store 抛错 → 兜底按"能拍"（不许因预测失败削掉正常动作）', async () => {
  const { orch } = buildOrch();
  const chat = newChatKey();
  updateConfig({ gesture: { ...BASE_GESTURE } });
  orch.store.recent = () => { throw new Error('boom'); };
  const st = orch.pokeState(chat, { moodScore: 60 });
  assert.equal(st.canSend, true);
  assert.equal(st.kind, 'ok');
});

// ── ⑤ poke 缺省时不改变既有行为 ──────────────────────────────────────────
await ok('不传 poke（既有调用方）→ 行为与加这个参数之前一致', async () => {
  const a = planActions({ kind: 'group', tier: 'direct', hour: 15, moodScore: 60, rng: () => 0.5 });
  const b = planActions({ kind: 'group', tier: 'direct', hour: 15, moodScore: 60, poke: null, rng: () => 0.5 });
  assert.deepEqual(a, b);
  assert.equal(a.budgets.poke, 1);
});

await ok('poke 传了个非对象（上游写坏）→ 当作没传，不炸', async () => {
  const plan = planActions({ kind: 'group', tier: 'direct', hour: 15, moodScore: 60, poke: 'oops', rng: () => 0.5 });
  assert.equal(plan.budgets.poke, 1);
});

// ── ⑥ 与 sticker 互不干扰 ────────────────────────────────────────────────
await ok('表情能发 + 拍一拍被挡 → 两个预算各走各的', async () => {
  const st = { canSend: false, kind: 'cooldown', reason: '刚拍过 3 秒，间隔太短', waitMs: 0 };
  const plan = planActions({
    kind: 'group', tier: 'direct', hour: 15, moodScore: 60,
    hasSticker: true, sticker: { canSend: true, kind: 'ok', reason: '' }, poke: st, rng: () => 0.5
  });
  assert.equal(plan.budgets.sticker, 1);
  assert.equal(plan.budgets.poke, 0);
  assert.doesNotMatch(plan.note, /别试图发表情/);
  assert.match(plan.note, /这轮别拍/);
});

await ok('私聊里永远不列"拍一拍"（不管 pokeState 说什么）', async () => {
  const plan = planActions({ kind: 'private', tier: 'direct', hour: 15, moodScore: 60, poke: { canSend: true }, rng: () => 0.5 });
  assert.equal(plan.allowed.some((a) => a.name === 'poke'), false);
  assert.equal(plan.budgets.poke, 0);
});

await ok('心情低 + pokeState 已挡 → note 不重复两遍"别招惹人"', async () => {
  const st = { canSend: false, kind: 'mood', reason: '心情低的时候不主动招惹人', waitMs: 0 };
  const plan = planActions({ kind: 'group', tier: 'direct', hour: 15, moodScore: 20, poke: st, rng: () => 0.5 });
  const hits = plan.note.split('招惹人').length - 1;
  assert.equal(hits, 1, `应只出现一次，实际 note=${plan.note}`);
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
console.log(`[poke-state-wire] ${pass} 项通过`);
// Orchestrator 的构造函数留下了 setTimeout 句柄，进程不会自己退出 —— 必须显式退出，
// 否则测试跑完了命令却不返回（照抄 test-sticker-quota-wire.mjs 的教训）。
process.exit(process.exitCode ? 1 : 0);
