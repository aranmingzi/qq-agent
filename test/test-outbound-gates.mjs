// 出站闸门接线自测：paren-action / soft-split 是否真的在 sendTextBatch 里生效。
//
// 前面两个纯函数测试只管判据；这一节管"闸门有没有接在发出去之前"——
// 顺序错了（比如软拆分排在括号摘除之前）会切出半个括号，
// 位置错了（排在凭据闸门之前）会让被拦下的原文多留一道加工痕迹。
import assert from 'node:assert';
import { SendQueue } from '../src/sender.js';

let pass = 0;
async function ok(name, fn) { await fn(); pass += 1; console.log('  ✓', name); }

function fakeEnv() {
  const sent = [];
  return {
    sent,
    onebot: {
      sendText: async (kind, id, text) => { sent.push(text); return { message_id: sent.length }; },
      sendImage: async () => ({}), sendFile: async () => ({}),
      sendRecord: async () => ({}), sendSticker: async () => ({}), sendPoke: async () => ({})
    }
  };
}

console.log('[outbound-gates]');

// ── 括号动作：出站前摘干净 ───────────────────────────────────────────────
await ok('（笑）（叹气）不会出现在发出去的文本里', async () => {
  const env = fakeEnv();
  const q = new SendQueue({ onebot: env.onebot, store: { appendSelf() {} } });
  await q.sendTextBatch('group:123', ['（笑）好吧（叹气）随便你']);
  assert.deepStrictEqual(env.sent, ['好吧随便你']);
});

await ok('颜文字括号照原样发出（闸门不能伤到正常内容）', async () => {
  const env = fakeEnv();
  const q = new SendQueue({ onebot: env.onebot, store: { appendSelf() {} } });
  await q.sendTextBatch('group:123', ['还行吧(≧▽≦)']);
  assert.deepStrictEqual(env.sent, ['还行吧(≧▽≦)']);
});

// ── 软拆分：超长小作文变成几条短气泡 ─────────────────────────────────────
await ok('超长小作文按句末拆成多条，且拼回去不丢字', async () => {
  const env = fakeEnv();
  const q = new SendQueue({ onebot: env.onebot, store: { appendSelf() {} } });
  const long = '今天下午我去楼下那家店买了杯冰美式，结果发现他们换豆子了，味道比以前酸很多。然后我就坐在窗边发呆，看外面下雨，一直坐到天黑才回家。';
  assert.ok(long.length >= 60, `样本长度 ${long.length}`);
  await q.sendTextBatch('group:123', [long]);
  assert.ok(env.sent.length >= 2, `应拆成多条，实际 ${env.sent.length} 条`);
  assert.strictEqual(env.sent.join(''), long, '拼回去必须等于原文（不许丢字）');
});

await ok('短气泡不拆（60 字以下保持一条）', async () => {
  const env = fakeEnv();
  const q = new SendQueue({ onebot: env.onebot, store: { appendSelf() {} } });
  await q.sendTextBatch('group:123', ['在的，咋了']);
  assert.deepStrictEqual(env.sent, ['在的，咋了']);
});

await ok('代码块不拆', async () => {
  const env = fakeEnv();
  const q = new SendQueue({ onebot: env.onebot, store: { appendSelf() {} } });
  const s = '```js\n' + 'const x = 1; // 注释很长很长一段\n'.repeat(4) + '```';
  await q.sendTextBatch('group:123', [s]);
  assert.strictEqual(env.sent.length, 1, `代码块被拆成 ${env.sent.length} 条`);
});

// ── 两道闸门的顺序：先摘括号，再拆句 ─────────────────────────────────────
await ok('括号动作摘除发生在软拆分之前（切点不会落在括号中间）', async () => {
  const env = fakeEnv();
  const q = new SendQueue({ onebot: env.onebot, store: { appendSelf() {} } });
  const s = '今天真的累死了（瘫在椅子上不想动）。明天还得早起去开会（叹气）。反正就这样吧。';
  await q.sendTextBatch('group:123', [s]);
  for (const t of env.sent) {
    assert.ok(!/[（(][^）)]*[\u4e00-\u9fa5][^）)]*[）)]/.test(t), `发出的文本里不该有括号动作：${JSON.stringify(t)}`);
  }
});

// ── 与凭据闸门的分工：被拦下的那条不加工 ─────────────────────────────────
await ok('被凭据闸门拦下的条数不变，其余条各自走闸门', async () => {
  const { setRuntimeSecrets, clearRuntimeSecrets } = await import('../src/egress.js');
  clearRuntimeSecrets();
  setRuntimeSecrets(['qqagent-probe-secret-123456']);
  const env = fakeEnv();
  const q = new SendQueue({ onebot: env.onebot, store: { appendSelf() {} } });
  const r = await q.sendTextBatch('group:123', [
    '（笑）在的',
    'key=qqagent-probe-secret-123456',
    '咋了'
  ]);
  assert.deepStrictEqual(env.sent, ['在的', '咋了']);
  assert.strictEqual(r.blocked.length, 1);
  clearRuntimeSecrets();
});

console.log(`[outbound-gates] ${pass} 项通过`);
