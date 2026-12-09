// 本轮事实账本（turn-facts.js）的自测。
// 跑：node test/test-turn-facts.mjs（纯函数，秒级，不碰网络/数据目录）
//
// 这个文件锁的是"降幻觉"的核心承诺：**告诉模型它到底做成了什么**，而不是
// 再加一个事后文本分类器。判据全部来自真实事故：
//   · 78 个会话因额度满而一条没发出去，却烧掉 2,550,975 prompt tokens（7.77%）
//     → 首轮必须提前说"这一分钟只剩 N 条"；
//   · 发送失败后补「我走神了你说啥」→ 必须明确"一条都没真正发出去，群友什么都没看到"；
//   · 调了主人专属工具被拒 → 必须出现在账本里，否则下一轮它以为自己做到了。
import assert from 'node:assert';
import {
  newTurnFacts,
  noteSent,
  noteTool,
  noteDenied,
  snapshotQuota,
  hasSent,
  summarizeTurnFacts,
  renderTurnFacts,
  MAX_TOOL_NOTES,
  MAX_SENT_NOTES,
  MAX_RENDER_CHARS,
} from '../src/turn-facts.js';

let pass = 0;
function ok(name, fn) {
  fn();
  pass += 1;
  console.log('  ✓', name);
}

console.log('[turn-facts]');

// ── 1. 空账本不说话 ──────────────────────────────────────────
ok('空账本：两种 phase 都返回空串（空段不许进提示词）', () => {
  const f = newTurnFacts();
  assert.equal(renderTurnFacts(f, { phase: 'start' }), '');
  assert.equal(renderTurnFacts(f, { phase: 'progress' }), '');
  assert.equal(renderTurnFacts(null), '');
  assert.equal(renderTurnFacts(undefined, { phase: 'start' }), '');
});

ok('hasSent 与 summarizeTurnFacts 对空/脏输入安全', () => {
  assert.equal(hasSent(null), false);
  assert.equal(hasSent({}), false);
  assert.equal(hasSent(newTurnFacts()), false);
  assert.equal(summarizeTurnFacts(null), '');
});

// ── 2. 首轮：只有额度紧才说话 ────────────────────────────────
ok('额度充足（剩 4 条）时首轮什么都不说 —— 别添噪音', () => {
  const f = newTurnFacts();
  snapshotQuota(f, { limit: 4, used: 0 });
  assert.equal(renderTurnFacts(f, { phase: 'start' }), '');
});

ok('额度紧（剩 1 条）时首轮直说"还能发 1 条"并劝它挑最要紧的', () => {
  const f = newTurnFacts();
  snapshotQuota(f, { limit: 4, used: 3 });
  const text = renderTurnFacts(f, { phase: 'start' });
  assert.ok(text.includes('还能发 1 条'), text);
  assert.ok(text.includes('上限 4 条'), text);
  assert.ok(text.includes('最要紧'), '要给出行动建议，不只是报数');
});

ok('额度算不出来（unlimited/脏值）就不提这件事', () => {
  const f = newTurnFacts();
  snapshotQuota(f, { limit: 0, used: 0 });
  snapshotQuota(f, null);
  snapshotQuota(f, { limit: 'x' });
  assert.equal(f.quota, null);
  assert.equal(renderTurnFacts(f, { phase: 'start' }), '');
});

ok('used 大于 limit 时 left 夹到 0，不出现负数', () => {
  const f = newTurnFacts();
  snapshotQuota(f, { limit: 2, used: 5 });
  assert.equal(f.quota.left, 0);
  assert.ok(renderTurnFacts(f, { phase: 'start' }).includes('还能发 0 条'));
});

// ── 3. 进度轮：说清"到底发出去没有" ──────────────────────────
ok('发了 2 条时逐条列出正文', () => {
  const f = newTurnFacts();
  noteSent(f, { type: 'text', text: '在的在的' });
  noteSent(f, { type: 'text', text: '你说啥' });
  const text = renderTurnFacts(f, { phase: 'progress' });
  assert.ok(text.includes('真的发出去了 2 条'), text);
  assert.ok(text.includes('「在的在的」'), text);
  assert.ok(text.includes('「你说啥」'), text);
  assert.ok(hasSent(f));
});

ok('★ 调了发送但一条都没成 → 必须明说"群友什么都没看到"（78 个空跑会话的解药）', () => {
  const f = newTurnFacts();
  noteTool(f, { name: 'send_message', isError: true });
  const text = renderTurnFacts(f, { phase: 'progress' });
  assert.ok(text.includes('一条都没真正发出去'), text);
  assert.ok(text.includes('什么都没看到'), '必须说清群友的视角');
  assert.equal(hasSent(f), false);
});

ok('一次都没调发送 → 说"你自己还没发过话"，不许暗示它说过了', () => {
  const f = newTurnFacts();
  noteTool(f, { name: 'get_recent_messages' });
  const text = renderTurnFacts(f, { phase: 'progress' });
  assert.ok(text.includes('一条消息都没发出去'), text);
});

ok('工具分成"跑完了"和"报错了"两行，不混在一起', () => {
  const f = newTurnFacts();
  noteSent(f, { text: '嗯' });
  noteTool(f, { name: 'web_search' });
  noteTool(f, { name: 'get_message_images', isError: true });
  const text = renderTurnFacts(f, { phase: 'progress' });
  assert.ok(/真的运行完了的工具：web_search/.test(text), text);
  assert.ok(/报错或没做成的工具：get_message_images/.test(text), text);
});

ok('★ 被权限挡下的动作必须进账本，并带上原因（否则它以为自己做成了）', () => {
  const f = newTurnFacts();
  noteTool(f, { name: 'send_message' });
  noteSent(f, { text: '这个我做不了' });
  noteDenied(f, { name: 'dsh_task', reason: '这个动作只有主人能做。' });
  const text = renderTurnFacts(f, { phase: 'progress' });
  assert.ok(text.includes('被权限挡下的动作：dsh_task'), text);
  assert.ok(text.includes('只有主人能做'), '原因必须给出来，不给它只能猜');
});

ok('同一工具反复调只列一次名字（去重，别把账本撑爆）', () => {
  const f = newTurnFacts();
  for (let i = 0; i < 6; i += 1) noteTool(f, { name: 'get_recent_messages' });
  const text = renderTurnFacts(f, { phase: 'progress' });
  assert.equal((text.match(/get_recent_messages/g) || []).length, 1, text);
});

ok('工具名超 5 个折叠成"等 N 个"，不铺满屏幕', () => {
  const f = newTurnFacts();
  for (const n of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) noteTool(f, { name: n });
  const text = renderTurnFacts(f, { phase: 'progress' });
  assert.ok(text.includes('等 7 个'), text);
});

ok(`工具记录上限 ${MAX_TOOL_NOTES} 条，超了丢最旧的`, () => {
  const f = newTurnFacts();
  for (let i = 0; i < MAX_TOOL_NOTES + 5; i += 1) noteTool(f, { name: `t${i}` });
  assert.equal(f.tools.length, MAX_TOOL_NOTES);
  assert.equal(f.tools[f.tools.length - 1].name, `t${MAX_TOOL_NOTES + 4}`);
});

ok(`已发送超过 ${MAX_SENT_NOTES} 条时折叠，但条数报真数`, () => {
  const f = newTurnFacts();
  for (let i = 0; i < MAX_SENT_NOTES + 3; i += 1) noteSent(f, { text: `话${i}` });
  const text = renderTurnFacts(f, { phase: 'progress' });
  assert.ok(text.includes(`真的发出去了 ${MAX_SENT_NOTES + 3} 条`), text);
  assert.ok(text.includes('另 3 条'), text);
});

// ── 4. 硬约束 ───────────────────────────────────────────────
ok('★ 渲染结果里不许出现时间/日期（会把前缀缓存每天打烂一次）', () => {
  const f = newTurnFacts();
  snapshotQuota(f, { limit: 4, used: 3 });
  noteSent(f, { text: '在' });
  noteTool(f, { name: 'web_search' });
  noteDenied(f, { name: 'dsh_task', reason: '只有主人能做。' });
  const all = [renderTurnFacts(f, { phase: 'start' }), renderTurnFacts(f, { phase: 'progress' })].join('\n');
  assert.ok(!/\d{4}-\d{1,2}-\d{1,2}/.test(all), '不能有日期');
  assert.ok(!/\d{1,2}:\d{2}/.test(all), '不能有时刻');
  assert.ok(!/星期|周[一二三四五六日]/.test(all), '不能有星期');
});

ok(`整段不超过 ${MAX_RENDER_CHARS} 字`, () => {
  const f = newTurnFacts();
  for (let i = 0; i < 40; i += 1) noteSent(f, { text: '很长的正文'.repeat(10) });
  for (let i = 0; i < 40; i += 1) noteTool(f, { name: `tool_with_long_name_${i}`, isError: i % 2 === 1 });
  const text = renderTurnFacts(f, { phase: 'progress' });
  assert.ok(text.length <= MAX_RENDER_CHARS, `实际 ${text.length}`);
});

ok('渲染是确定性的：同一本账两次渲染逐字节相同', () => {
  const f = newTurnFacts();
  snapshotQuota(f, { limit: 4, used: 2 });
  noteSent(f, { text: '嗯' });
  noteTool(f, { name: 'web_search' });
  const a = renderTurnFacts(f, { phase: 'progress' });
  const b = renderTurnFacts(f, { phase: 'progress' });
  assert.equal(a, b);
});

// ── 5. 输入卫生 ──────────────────────────────────────────────
ok('note* 系列对 null facts / 空 name / 空 text 都不抛', () => {
  assert.equal(noteSent(null, { text: 'x' }), null);
  assert.equal(noteTool(null, { name: 'x' }), null);
  assert.equal(noteDenied(null, { name: 'x' }), null);
  assert.equal(snapshotQuota(null, { limit: 1 }), null);
  const f = newTurnFacts();
  noteTool(f, { name: '' });
  noteTool(f, {});
  noteDenied(f, { name: '' });
  assert.equal(f.tools.length, 0);
  assert.equal(f.denied.length, 0);
  assert.equal(f.sentAttempts, 0);
});

ok('只有发送类工具才计入 sentAttempts（查消息不算）', () => {
  const f = newTurnFacts();
  noteTool(f, { name: 'get_recent_messages' });
  noteTool(f, { name: 'web_search' });
  assert.equal(f.sentAttempts, 0);
  noteTool(f, { name: 'send_message' });
  noteTool(f, { name: 'send_sticker' });
  assert.equal(f.sentAttempts, 2);
});

ok('正文超长会被截到 60 字，不会把账本本身撑成第二个大段', () => {
  const f = newTurnFacts();
  noteSent(f, { text: '啊'.repeat(300) });
  assert.equal(f.sent[0].text.length, 60);
});

console.log(`\n[turn-facts] ${pass} 项通过`);
