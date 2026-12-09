// 语义断句 / 接话词判定（src/voice-eot.js）。
//
// 这两个函数的错误代价是不对称的，测的时候要盯着代价大的那边：
//   · 把"没说完"误判成"说完了" → 一句话被劈成两半，模型答非所问，
//     用户必须重复一遍（通话里最伤体验的一件事）；
//   · 把"说完了"误判成"没说完" → 多等 0.9 秒（烦，但不致命）；
//   · 把"嗯"误判成抢话 → 它正说着的答案被打断（非常烦）。
import assert from 'node:assert/strict';

const { looksUnfinished, isBackchannel, hasTerminalPunctuation } = await import('../src/voice-eot.js');

let pass = 0;
const failures = [];
async function ok(name, fn) {
  try { fn(); } catch (e) {
    failures.push(`${name}: ${e?.message ?? e}`);
    console.error('  ✗', name, '\n     ', e?.message ?? e);
    process.exitCode = 1;
    return;
  }
  pass += 1;
  console.log('  ✓', name);
}

console.log('voice-eot');

await ok('句末有句号 = 说完了', () => {
  assert.equal(looksUnfinished('我今天去了公园。'), false);
  assert.equal(looksUnfinished('你吃了吗？'), false);
  assert.equal(looksUnfinished('太好了！'), false);
});

await ok('逗号/冒号/左括号结尾 = 明显断在半句', () => {
  assert.equal(looksUnfinished('我想说的是，'), true);
  assert.equal(looksUnfinished('有件事：'), true);
  assert.equal(looksUnfinished('他说（'), true);
});

await ok('省略号/破折号/波浪号 = 拖尾', () => {
  assert.equal(looksUnfinished('然后我就……'), true);
  assert.equal(looksUnfinished('就是那个——'), true);
  assert.equal(looksUnfinished('我觉得吧～'), true);
});

await ok('连词结尾巴 = 没说完（中文最典型的截断）', () => {
  for (const s of ['因为我', '所以', '但是', '然后', '如果', '我觉得', '就是说']) {
    assert.equal(looksUnfinished(s), true, `「${s}」应该判没说完`);
  }
});

await ok('短的一整句（没有连词）不硬等', () => {
  assert.equal(looksUnfinished('好的'), false);
  assert.equal(looksUnfinished('在吗'), false);
  assert.equal(looksUnfinished('行'), false);
});

await ok('ASR 不加标点时，只有连词才当证据', () => {
  // "我今天去公园" 没有任何标点：不能因为"没有句号"就每次多等 0.9s
  assert.equal(looksUnfinished('我今天去公园', { hasTerminal: false }), false);
  assert.equal(looksUnfinished('我今天去公园，然后', { hasTerminal: false }), true);
  // 同一句话，在同一次识别里别处有标点 → 这个没标点的尾巴就值得等
  assert.equal(looksUnfinished('我今天下午去了公园', { hasTerminal: true }), true);
});

await ok('空字符串/空白不算没说完', () => {
  assert.equal(looksUnfinished(''), false);
  assert.equal(looksUnfinished('   '), false);
  assert.equal(looksUnfinished(null), false);
});

await ok('接话词：嗯/好/对 这些是"我在听"，不是抢话', () => {
  for (const s of ['嗯', '嗯嗯', '哦', '对', '对对', '好的', '行', '是', '确实', '哈哈', 'ok', '嗯对的'.slice(0, 2)]) {
    assert.equal(isBackchannel(s), true, `「${s}」应该是接话`);
  }
});

await ok('带问号的"嗯？"是没听清，必须当成一轮对话', () => {
  assert.equal(isBackchannel('嗯？'), false);
  assert.equal(isBackchannel('啊？'), false);
  assert.equal(isBackchannel('什么？'), false);
});

await ok('正常的一句话不是接话', () => {
  assert.equal(isBackchannel('我想去吃饭'), false);
  assert.equal(isBackchannel('嗯我觉得这个事情得再想想'), false);
  assert.equal(isBackchannel('你好'), false);
});

await ok('空输入不是接话', () => {
  assert.equal(isBackchannel(''), false);
  assert.equal(isBackchannel('，。'), false);
});

await ok('hasTerminalPunctuation 只看句末标点', () => {
  assert.equal(hasTerminalPunctuation('你好。'), true);
  assert.equal(hasTerminalPunctuation('你好'), false);
  assert.equal(hasTerminalPunctuation(''), false);
});

console.log(`\nvoice-eot: ${pass} 通过${failures.length ? `，${failures.length} 失败` : ''}`);
if (failures.length) { for (const f of failures) console.error(' -', f); process.exitCode = 1; }