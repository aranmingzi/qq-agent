// 分句与语气标签（src/voice-lines.js）。
//
// 钉三件事：
//   ① 流式切句不能把半句吐出去（模型一个 token 一个 token 地来）；
//   ② 长句要在软标点处切，不能一口气合成 80 个字；
//   ③ 语气标签不能被念出来，也不能被当成普通方括号删掉后丢失语义。
import assert from 'node:assert/strict';

const { splitSentences, createSentenceSplitter, parseTone, stripTones, toneInstruction, TONE_HINT } =
  await import('../src/voice-lines.js');

let pass = 0;
const failures = [];
async function ok(name, fn) {
  try { await fn(); } catch (e) {
    failures.push(`${name}: ${e?.message ?? e}`);
    console.error('  ✗', name, '\n     ', e?.message ?? e);
    process.exitCode = 1;
    return;
  }
  pass += 1;
  console.log('  ✓', name);
}

console.log('voice-lines');

await ok('整段切分：按句末标点切开，标点跟着句子走', () => {
  const got = splitSentences('你好呀。今天过得怎么样？我有点想你！');
  assert.deepEqual(got, ['你好呀。', '今天过得怎么样？', '我有点想你！']);
});

await ok('连续标点算一个句末，不产出空句', () => {
  assert.deepEqual(splitSentences('真的吗？！不会吧。。。'), ['真的吗？！', '不会吧。。。']);
});

await ok('英文句号：小数点不切，句末才切', () => {
  assert.deepEqual(splitSentences('我用的是 v1.2 版本. It works.'),
    ['我用的是 v1.2 版本.', 'It works.']);
});

await ok('长句在逗号处切开，一片不超过上限太多', () => {
  const long = '我今天早上七点半就起床了，然后去楼下买了个包子，结果发现钱包忘在家里了，只好又跑回去拿，来回折腾了半个小时。';
  const parts = splitSentences(long, { maxChars: 20 });
  assert.ok(parts.length >= 2, `应该被切成多段，实际 ${parts.length}`);
  for (const p of parts) assert.ok(p.length <= 32, `单片太长：${p.length}「${p}」`);
});

await ok('流式：一次喂一个字，只在标点出现后才吐句', () => {
  const sp = createSentenceSplitter({ maxChars: 42 });
  const text = '早上好。今天有点冷。';
  const out = [];
  for (const ch of text) out.push(...sp.push(ch));
  assert.deepEqual(out, ['早上好。', '今天有点冷。']);
  assert.equal(sp.pending, '');
});

await ok('流式：没说完时一点都不能漏出去', () => {
  const sp = createSentenceSplitter({ maxChars: 42 });
  const out = sp.push('我正在想说');
  assert.deepEqual(out, []);
  assert.equal(sp.pending, '我正在想说');
  const rest = sp.flush();
  assert.deepEqual(rest, ['我正在想说']);
});

await ok('流式：模型分块切在一个词中间也不丢字', () => {
  const sp = createSentenceSplitter({ maxChars: 42 });
  const out = [
    ...sp.push('我想去'),
    ...sp.push('公园散步。'),
    ...sp.push('顺便'),
    ...sp.push('买杯奶茶。')
  ];
  assert.deepEqual(out, ['我想去公园散步。', '顺便买杯奶茶。']);
});

await ok('语气标签：解析出来，正文里不残留', () => {
  assert.deepEqual(parseTone('[soft] 我没事。'), { tone: 'soft', text: '我没事。' });
  assert.deepEqual(parseTone('【warm】好呀'), { tone: 'warm', text: '好呀' });
  assert.deepEqual(parseTone('[tone:sigh] 唉'), { tone: 'sigh', text: '唉' });
});

await ok('语气标签：不认识的不当标签（留给后面的清洗）', () => {
  const r = parseTone('[重点] 这个要说');
  assert.equal(r.tone, null);
  assert.equal(r.text, '[重点] 这个要说');
});

await ok('stripTones 只删已知标签，未知方括号原样留着', () => {
  assert.equal(stripTones('[soft]嗯。[重点]别记'), '嗯。[重点]别记');
});

await ok('toneInstruction 给得出字，给不出的返回 null', () => {
  assert.ok(toneInstruction('soft').includes('轻'));
  assert.equal(toneInstruction('angry'), null);
  assert.equal(toneInstruction(null), null);
});

await ok('TONE_HINT 列了标签清单（提示词里要用）', () => {
  assert.ok(TONE_HINT.includes('[soft]'));
  assert.ok(TONE_HINT.includes('[sigh]'));
});

console.log(`\nvoice-lines: ${pass} 通过${failures.length ? `，${failures.length} 失败` : ''}`);
if (failures.length) { for (const f of failures) console.error(' -', f); process.exitCode = 1; }