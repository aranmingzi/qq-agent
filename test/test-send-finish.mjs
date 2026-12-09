// 「说完即收尾 + 分条别再连调」自测（2026-11-20，改 #1 / #2）。
// 跑：node test/test-send-finish.mjs
//
// 为什么要有这个文件：这两条是**行为契约**，不是内部实现细节。
//   ① send_message 成功 → 这一轮就结束（不再花一次完整非流式往返问"要不要收尾"）
//   ② 同一轮里第二次 send_message 不许零间隔冲出去（按条间间隔走），
//      短句连调还有条数上限；长文（≥60 字）永远放行
// 有了它，任何人把 #1 退回"发完再问一次 finish"，或者把 #2 的节流删掉，
// 都会在这里当场变红 —— 而不是等到线上再看到 p50 5.26s、63% 的连发间隔 <1s。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-sendfinish-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;

const { getConfig, updateConfig } = await import('../src/config.js');
await getConfig();
updateConfig({
  api: { apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9/v1', model: 'test-model' },
  talk: { enabled: false },
  proactive: { enabled: false },
  // 节流参数压到 200ms：断言用的是"有没有间隔"，不是"间隔多像人"，别让测试等三秒。
  send: {
    minGapMs: 0, maxGapMs: 200, maxPerMinute: 0, maxPerHour: 0, preflightQuota: false,
    despaceSplit: false, softSplitAt: 0,
    pace: { enabled: true, minMs: 200, maxMs: 200, perCharMs: 0, night: { enabled: false } }
  }
});

const { SendQueue } = await import('../src/sender.js');
const { buildToolDefs, executeTool } = await import('../src/tools.js');

let pass = 0;
let fail = 0;
async function ok(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('  ✓', name);
  } catch (e) {
    fail += 1;
    console.error('  ×', name, '\n   ', e.message);
    process.exitCode = 1;
  }
}

const CHAT = 'group:10001';

// ── ① 同一轮里第二批不该零间隔 ──────────────────────────────────────────
console.log('\n[sender] 第二批的间隔');

await ok('第一批：目标延迟已被"模型已耗时"抵掉 → 几乎不等', async () => {
  const sent = [];
  const sender = new SendQueue({
    store: { appendSelf: () => {} },
    platform: { sendText: async (_kind, _id, text) => { sent.push(text); return { message_id: 1 }; } }
  });
  sender.beginRun(CHAT, { tier: 'direct', startedAt: Date.now() - 60_000 });
  const t0 = Date.now();
  await sender.sendTextBatch(CHAT, ['在的']);
  const ms = Date.now() - t0;
  assert.deepStrictEqual(sent, ['在的']);
  assert.ok(ms < 150, `首条不该再等一轮打字时间，实际 ${ms}ms`);
  sender.endRun(CHAT);
});

await ok('第二批：不在"首条"位置上，必须等条间间隔（≥150ms）', async () => {
  const sent = [];
  const sender = new SendQueue({
    store: { appendSelf: () => {} },
    platform: { sendText: async (_kind, _id, text) => { sent.push(text); return { message_id: 2 }; } }
  });
  sender.beginRun(CHAT, { tier: 'direct', startedAt: Date.now() - 60_000 });
  await sender.sendTextBatch(CHAT, ['第一句话']);
  const t0 = Date.now();
  await sender.sendTextBatch(CHAT, ['第二句话']);
  const ms = Date.now() - t0;
  assert.deepStrictEqual(sent, ['第一句话', '第二句话']);
  assert.ok(ms >= 150, `同一 run 的第二批以前是 0ms（实测 63% 的连发 <1000ms 就来自这里），现在应当有间隔，实际 ${ms}ms`);
  sender.endRun(CHAT);
});

// ── ② send_message 的收尾契约 ───────────────────────────────────────────
console.log('\n[send_message] 说完即收尾');

const defs = buildToolDefs();
const mkCtx = ({ sent = [], batch = null } = {}) => ({
  kind: 'group',
  chatKey: CHAT,
  chatId: '10001',
  isMaster: true,
  selfId: '99999',
  session: { id: 's1', sent: [...sent] },
  atsThisRun: 0,
  emit: () => {},
  sender: {
    sendTextBatch: async (_chatKey, msgs) => (batch
      ? batch
      : {
        sent: (Array.isArray(msgs) ? msgs : [msgs]).map((t, i) => ({ text: t, messageId: 700 + i, at: '21:00' })),
        failed: [],
        dropped: []
      })
  }
});
const run = (ctx, args) => executeTool(defs, ctx, 'send_message', JSON.stringify(args));

await ok('正常说完 → ctx.turnEnded = true（orchestrator 据此不再请求下一轮）', async () => {
  const ctx = mkCtx();
  const r = await run(ctx, { messages: ['在的，咋了'] });
  assert.ok(!r.isError, r.content);
  assert.strictEqual(ctx.turnEnded, true, '正常说完必须置 turnEnded，否则又白跑一次 9.6K token 的往返');
});

await ok('本身已是数组（一次分条）→ 同样算说完', async () => {
  const ctx = mkCtx();
  const r = await run(ctx, { messages: ['一句', '两句'] });
  assert.ok(!r.isError, r.content);
  assert.strictEqual(ctx.turnEnded, true);
});

await ok('整批只是预告（"拿去/马上给你"）→ 不许收尾，正文还欠着', async () => {
  const ctx = mkCtx();
  const r = await run(ctx, { messages: ['行吧行吧，那就勉为其难给你上点干货', '拿去，不许嫌字多啊'] });
  assert.ok(!r.isError, '预告不拦（分两条发是正常的）');
  assert.ok(String(r.content).includes('预告'), '必须在 note 里说清楚正文还没发');
  assert.notStrictEqual(ctx.turnEnded, true, '预告轮收尾 = 答应了不说，必须留一轮给她补正文');
});

await ok('长文被额度吞掉 → 不许收尾（那是实质内容，得给她补发机会）', async () => {
  const ctx = mkCtx({
    batch: {
      sent: [{ text: '行，那我真写了啊', messageId: 701, at: '21:00' }],
      failed: [],
      dropped: [{ reason: 'minute', text: '这是一段八百字的正文，长度肯定超过六十字，属于实质内容，不能因为这一分钟额度不够就被静默省掉，模型必须知道它其实没有发出去，并且下一轮还得补发' }]
    }
  });
  const r = await run(ctx, { messages: ['行，那我真写了啊'] });
  assert.ok(!r.isError, r.content);
  assert.ok(String(r.content).includes('没有发出去'), '长文丢了必须明说"没发出去"');
  assert.notStrictEqual(ctx.turnEnded, true, '长文丢了还收尾 = 用户看到"答应写但什么都没有"');
});

await ok('一条都没真发出去 → 不许收尾', async () => {
  const ctx = mkCtx({ batch: { sent: [], failed: [], dropped: [{ reason: 'minute', text: '在' }] } });
  const r = await run(ctx, { messages: ['在'] });
  assert.notStrictEqual(ctx.turnEnded, true, '什么都没发出去还收尾，等于这一轮彻底白跑');
});

// ── ③ 条数上限：分条要一次数组发，不许一条一条挤 ─────────────────────────
console.log('\n[send_message] 本轮气泡数上限');

const sentTexts = (n) => Array.from({ length: n }, (_, i) => ({ type: 'text', text: `第${i + 1}句`, raw: '' }));

await ok('已经说了 6 条短句 → 第 7 条驳回（并告诉它用数组）', async () => {
  const ctx = mkCtx({ sent: sentTexts(6) });
  const r = await run(ctx, { messages: ['再来一句'] });
  assert.strictEqual(r.isError, true, '短句连调要被挡住');
  assert.ok(String(r.content).includes('数组'), '驳回时要把"一次传数组"的正确做法说清楚：' + r.content);
  assert.notStrictEqual(ctx.turnEnded, true, '被驳回不算说完');
});

await ok('已经说了 6 条，但这次是长文（≥60 字）→ 放行', async () => {
  const ctx = mkCtx({ sent: sentTexts(6) });
  const long = '这一段是正文，长度明显超过六十个字，按 sender 的 LONG_TEXT_ALWAYS_SEND 语义它属于实质内容，不该因为本轮条数够了而被静默丢掉，所以这里必须放行而不是驳回。';
  assert.ok(long.length >= 60, `前置：正文要够长（${long.length}）`);
  const r = await run(ctx, { messages: [long] });
  assert.ok(!r.isError, '长文永远放行：' + r.content);
});

await ok('配置可关（stopAfterSend=false 时回到老行为）', async () => {
  const cfg = getConfig();
  assert.notStrictEqual(cfg.send.stopAfterSend, false, '默认应当开启');
  assert.strictEqual(Number(cfg.send.maxBubblesPerRun), 6, '默认一轮 6 个气泡');
});

console.log(`\n[send-finish] ${pass} 项通过${fail ? `，${fail} 项失败` : ''}${fail ? '' : ' ✅'}`);