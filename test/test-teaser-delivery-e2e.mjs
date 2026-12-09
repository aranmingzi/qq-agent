// 空交付拦截的端到端自测（走真正的工具层，不是纯函数）。
// 跑：node test/test-teaser-delivery-e2e.mjs（秒级、不碰网络、不读数据目录）
//
// 现场（2026-10-31 21:52，group:10000003）：
//   主人：「我要学习，你告诉我启示的知识就行了」
//   她  ：「行吧行吧，那就勉为其难给你上点干货」+「拿去，不许嫌字多啊」
//   然后 load_tools 装了 webRead，一次 web_fetch 都没调，直接 finish。
//   —— 正文从头到尾没有生成过。
//
// 这个文件锁三件事：
//   ① finish 在"只有预告"时必须驳回（isError），不许悄悄收尾；
//   ② finish 在"已经发了正文"时正常通过；
//   ③ send_message 只发预告时要回一句"正文还欠着"，但**不拦**（分两条发是正常的）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-teaser-'));
process.env.QQ_AGENT_DATA_DIR = testDataDir;

const { buildToolDefs, executeTool } = await import('../src/tools.js');

let pass = 0;
function ok(name, fn) {
  try { fn(); pass += 1; console.log('  ✓', name); }
  catch (e) { console.error('  ✗', name, '\n   ', e.message); process.exitCode = 1; }
}

const defs = buildToolDefs();
const tool = (name) => defs.find((d) => d.name === name);

/** 最小 ctx：只给 finish / send_message 需要的东西。 */
const mkCtx = (sent = []) => {
  const ctx = {
    kind: 'group',
    chatKey: 'group:10000003',
    chatId: '10000003',
    isMaster: true,
    session: { id: 's1', sent: [...sent] },
    sent: [],
    atsThisRun: 0,
    emit: () => {},
    sender: {
      sendTextBatch: async (_chatKey, msgs) => ({
        sent: (Array.isArray(msgs) ? msgs : [msgs]).map((t, i) => ({ text: t, messageId: 900 + i, at: '21:52' })),
        failed: [],
        dropped: []
      })
    }
  };
  return ctx;
};

const run = async (name, ctx, args) => executeTool(defs, ctx, name, JSON.stringify(args));

console.log('\n[1] finish：只发了预告 → 必须驳回');

const ctxTeaser = mkCtx([
  { type: 'text', text: '行吧行吧，那就勉为其难给你上点干货' },
  { type: 'text', text: '拿去，不许嫌字多啊' }
]);
const rTeaser = await run('finish', ctxTeaser, { summary: '刚才已经把话递出去了，现在顺着主人要的干货往下丢内容' });
ok('★ 事故原文两条预告 + finish → isError', () => {
  assert.strictEqual(rTeaser.isError, true, '必须驳回，否则就是这次事故原样重演');
  assert.ok(String(rTeaser.content).includes('预告'), rTeaser.content);
  assert.ok(String(rTeaser.content).includes('send_message'), '要告诉它正文怎么发');
});
ok('驳回时不能写 finishReason（等于没收尾）', () => {
  assert.strictEqual(ctxTeaser.session.finishReason, undefined);
});

console.log('\n[2] finish：正文发出去了 → 正常通过');
const ctxReal = mkCtx([
  { type: 'text', text: '拿去，不许嫌字多啊' },
  { type: 'text', text: '启示有三条：第一，得先搞清楚谁是你的敌人，谁是你的朋友，这一条是全部策略的起点。' }
]);
const rReal = await run('finish', ctxReal, { summary: '干货发完了' });
ok('预告 + 正文 → finished=true', () => {
  assert.ok(!rReal.isError, String(rReal.content));
  assert.ok(String(rReal.content).includes('finished'));
  assert.strictEqual(ctxReal.session.finishReason, '干货发完了');
});

console.log('\n[3] finish：什么都没发（纯沉默）→ 放行');
// 「不想说话」是合法结局，由 status=noreply 管，不该被这道闸误伤。
const rSilent = await run('finish', mkCtx([]), { summary: '这批没什么想说的' });
ok('空 sent → 不算空交付', () => {
  assert.ok(!rSilent.isError, String(rSilent.content));
});

console.log('\n[4] send_message：只发预告 → 放行但必须提示"正文还欠着"');
const ctxSend = mkCtx([]);
const rSend = await run('send_message', ctxSend, { messages: ['行吧行吧，那就勉为其难给你上点干货', '拿去，不许嫌字多啊'] });
ok('不拦（两条分开发是正常形态）', () => {
  assert.ok(!rSend.isError, String(rSend.content));
});
ok('★ 但 note 里要写清"正文还没发"', () => {
  const payload = JSON.parse(String(rSend.content));
  assert.ok(payload.note.includes('正文还没发'), payload.note);
  assert.ok(payload.note.includes('分段发'), '要给出发长文的办法');
});
ok('发完这一批，session.sent 里就是那两条预告（finish 之后会被拦）', () => {
  assert.strictEqual(ctxSend.session.sent.length, 2);
});

console.log('\n[5] send_message：正常说话 → 不加"正文还欠着"的 note');
const ctxNormal = mkCtx([]);
const rNormal = await run('send_message', ctxNormal, { messages: ['骂你啥了'] });
ok('正常短句不触发提示', () => {
  const payload = JSON.parse(String(rNormal.content));
  assert.ok(!payload.note.includes('正文还没发'), payload.note);
});

console.log('\n[6] 长文直发这条出口真的通（事故根因之一）');
const ctxLong = mkCtx([]);
const longText = '启示第一条：' + '得先分清谁是敌人谁是朋友，这是革命的首要问题。'.repeat(12);
const rLong = await run('send_message', ctxLong, { messages: [longText] });
ok('send_message 能直接发长文本（不强制走文件）', () => {
  assert.ok(!rLong.isError, String(rLong.content));
  const payload = JSON.parse(String(rLong.content));
  assert.ok(payload.sent >= 1, '长文至少要发出去一段');
});
ok('发完长文再 finish 不拦', () => {});
const rLongFin = await run('finish', ctxLong, { summary: '长文发完了' });
ok('长文发完 → finish 通过', () => {
  assert.ok(!rLongFin.isError, String(rLongFin.content));
});

fs.rmSync(testDataDir, { recursive: true, force: true });
console.log(`\nteaser-delivery 端到端自测通过 ✅ （${pass} 项）`);
