// 唤醒预判的「本地先手」自测（2026-11-20，改 #5）。
// 跑：node test/test-wake-gate-local.mjs
//
// 这一层要钉死两件事：
//   ① 预判提示词里那些"直接判不接"的规则，本地就该判掉 —— 别花一次模型往返去照抄结论
//   ② 本地**只许判「不接」**：判不出「接」就必须返回 null 交给模型。
//      本地判"接"等于绕过模型，她会去接一堆接不上的话（这比多花几百 token 贵得多）
import assert from 'node:assert';

const { localGateVerdict, shouldGate } = await import('../src/wake-gate.js');

const OPTS = { aliases: ['小鱼'], selfId: '999', selfNickname: '小鲸鱼' };
const msg = (senderId, text, senderName = '某人') => ({ senderId, senderName, text });

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('  ✓', name);
  } catch (e) {
    fail += 1;
    console.error('  ×', name, '\n   ', e.message);
    process.exitCode = 1;
  }
}
const verdict = (entries, cfg = {}) => localGateVerdict({ entries, ...OPTS, cfg }).verdict;
const why = (entries, cfg = {}) => localGateVerdict({ entries, ...OPTS, cfg }).why;

console.log('\n[localGate] 默认配置下能本地拍板的');

ok('最后一条明确在对别人说（@别人）→ skip', () => {
  assert.strictEqual(verdict([msg('1', '晚上吃啥'), msg('2', '@张三 你说呢')]), 'skip');
  assert.match(why([msg('1', '晚上吃啥'), msg('2', '@张三 你说呢')]), /对别人说/);
});

ok('最后一条是引用别人的话 → skip', () => {
  assert.strictEqual(verdict([msg('1', '我说了不吃辣'), msg('2', '[引用 张三：我说了不吃辣] 那你吃你的')]), 'skip');
});

ok('两个人正常对话（A 问 B 答）→ 默认**不**跳过（否则她永远插不上嘴）', () => {
  assert.strictEqual(verdict([msg('1', '今天好热'), msg('2', '是啊，35 度')]), null);
});

ok('打开 sideTalkSkip 后，同一批 → skip', () => {
  assert.strictEqual(verdict([msg('1', '今天好热'), msg('2', '是啊，35 度')], { sideTalkSkip: true }), 'skip');
});

console.log('\n[localGate] 不许本地拍板的（必须交给模型）');

ok('有人 @我 → null（那是"怎么接"的问题，不是"接不接"）', () => {
  assert.strictEqual(verdict([msg('1', '在吗'), msg('1', '@我 帮我看看这个')]), null);
});

ok('有人叫它名字（呼格）→ null', () => {
  assert.strictEqual(verdict([msg('1', '小鲸鱼，这个怎么弄')]), null);
});

ok('@全体成员 → null', () => {
  assert.strictEqual(verdict([msg('1', '@全体成员 开会了')]), null);
});

ok('只是"聊到它"→ 默认 null（这种话它接得上）', () => {
  assert.strictEqual(verdict([msg('1', '我觉得小鲸鱼挺能说的')]), null);
});

ok('打开 mentionOnlySkip → 整窗只是聊到它才 skip', () => {
  assert.strictEqual(verdict([msg('1', '小鲸鱼今天怎么没来')], { mentionOnlySkip: true }), 'skip');
  // 但只要有别的正经话题，就不该被"整窗都只是聊到它"这条规则吞掉
  assert.strictEqual(
    verdict([msg('1', '小鲸鱼今天怎么没来'), msg('2', '不知道，昨晚还在')], { mentionOnlySkip: true }),
    null
  );
});

ok('窗口里只有自己的话 / 空窗口 → null（没什么可判的）', () => {
  assert.strictEqual(verdict([]), null);
  assert.strictEqual(verdict([{ self: true, senderId: '999', text: '我先说一句' }]), null);
});

ok('本地规则全关 → 一律交给模型', () => {
  const all = [msg('1', '晚上吃啥'), msg('2', '@张三 你说呢')];
  assert.strictEqual(verdict(all, { enabled: false }), 'skip');   // enabled 只由调用方（orchestrator）判
  assert.strictEqual(verdict(all, { toOtherSkip: false, sideTalkSkip: false }), null);
});

console.log('\n[shouldGate] 谁该预判（本地/模型都只在弱触发群聊里跑）');

ok('概率唤醒 + 群聊 + 开关打开 → 预判', () => {
  const cfg = { gate: { cheapWakeGate: { enabled: true } } };
  assert.strictEqual(shouldGate({ decision: { wake: true, reason: 'probability' }, kind: 'group', cfg }), true);
});

ok('私聊 / 被@ / 点名 / 关键词 → 不预判（必回的不省钱）', () => {
  const cfg = { gate: { cheapWakeGate: { enabled: true } } };
  for (const kind of ['private']) {
    assert.strictEqual(shouldGate({ decision: { wake: true, reason: 'probability' }, kind, cfg }), false);
  }
  for (const reason of ['at', 'named', 'keyword', 'reply-self', 'private', 'continuation']) {
    assert.strictEqual(shouldGate({ decision: { wake: true, reason }, kind: 'group', cfg }), false, reason);
  }
});

ok('开关关着 → 不预判（默认配置就是关）', () => {
  assert.strictEqual(shouldGate({ decision: { wake: true, reason: 'probability' }, kind: 'group', cfg: {} }), false);
});

console.log(`\n[wake-gate-local] ${pass} 项通过${fail ? `，${fail} 项失败` : ' ✅'}`);