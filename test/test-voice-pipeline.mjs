// 「说」的管道（src/voice-pipeline.js）和短音缓存（src/voice-clips.js）。
//
// 这块一旦错了，用户听到的是：句子顺序颠倒、一句话念两遍、
// 或者是"嗯"每两秒响一次。这些都不会抛异常，只能靠断言钉住。
import assert from 'node:assert/strict';

const { createSpeaker } = await import('../src/voice-pipeline.js');
const { createClipBank, pickPhrase } = await import('../src/voice-clips.js');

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

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('voice-pipeline');

await ok('按句合成，按原顺序推给前端', async () => {
  const sent = [];
  const sp = createSpeaker({
    // 第二句故意合成得更快 —— 顺序不能因此颠倒
    synthesize: async ({ text }) => { await delay(text.includes('第二') ? 5 : 20); return Buffer.from(text); },
    sendAudio: (b) => sent.push(b.toString())
  });
  sp.push('第一句话。第二句话。');
  const r = await sp.flush();
  assert.deepEqual(sent, ['第一句话。', '第二句话。']);
  assert.equal(r.spoken, '第一句话。第二句话。');
});

await ok('提前合成：第一句还没发完，第二句已经在合成了', async () => {
  const started = [];
  const sp = createSpeaker({
    synthesize: async ({ text }) => { started.push(text); await delay(30); return Buffer.from(text); },
    sendAudio: () => {}
  });
  sp.push('甲句。乙句。');
  // 给合成留出启动时间，但不要等第一句合成完
  await delay(5);
  assert.deepEqual(started, ['甲句。', '乙句。'], '两句应该同时开工');
  await sp.flush();
});

await ok('首字延迟 ≈ 第一句的合成时间，而不是全部之和', async () => {
  const sp = createSpeaker({
    synthesize: async ({ text }) => { await delay(30); return Buffer.from(text); },
    sendAudio: () => {}
  });
  const t0 = Date.now();
  sp.push('一二三。四五六。七八九。');
  const r = await sp.flush();
  const total = Date.now() - t0;
  assert.ok(r.firstAudioMs !== null, '应该记录首字时间');
  assert.ok(r.firstAudioMs < total, `首字 ${r.firstAudioMs} 应该小于总时长 ${total}`);
  // 三句串行至少 90ms；首字应该明显早于它
  assert.ok(r.firstAudioMs < 70, `首字 ${r.firstAudioMs} 太慢`);
});

await ok('中间一句合成失败 → 跳过它，后面的照念', async () => {
  const sent = [];
  const sp = createSpeaker({
    synthesize: async ({ text }) => {
      if (text.includes('坏')) throw new Error('TTS 502');
      return Buffer.from(text);
    },
    sendAudio: (b) => sent.push(b.toString())
  });
  sp.push('好的一句。坏的一句。最后一句。');
  const r = await sp.flush();
  assert.deepEqual(sent, ['好的一句。', '最后一句。']);
  assert.equal(r.failed, null);
});

await ok('第一句就失败 → failed 交出去（前端要能报错）', async () => {
  const sp = createSpeaker({
    synthesize: async () => { throw new Error('TTS 全挂'); },
    sendAudio: () => {}
  });
  sp.push('第一句。第二句。');
  const r = await sp.flush();
  assert.ok(r.failed, '应该把错误带出来');
  assert.match(r.failed.message, /TTS 全挂/);
});

await ok('中止后不再合成、不再发（用户已经抢话了）', async () => {
  const ac = new AbortController();
  const sent = [];
  const sp = createSpeaker({
    signal: ac.signal,
    synthesize: async ({ text }) => { await delay(10); return Buffer.from(text); },
    sendAudio: (b) => sent.push(b.toString())
  });
  sp.push('第一句。第二句。第三句。');
  await delay(2);
  ac.abort();
  await sp.flush();
  assert.ok(sent.length <= 1, `中止后不该继续发，实际发了 ${sent.length} 句`);
});

await ok('第一个音频发出去时回调 onFirstAudio（切 speaking 状态用）', async () => {
  let called = 0;
  const sp = createSpeaker({
    synthesize: async ({ text }) => Buffer.from(text),
    sendAudio: () => {},
    onFirstAudio: () => { called += 1; }
  });
  sp.push('甲。乙。');
  await sp.flush();
  assert.equal(called, 1, '只该回调一次');
});

await ok('clean 清洗每句；tone 原样传给 synthesize', async () => {
  const seen = [];
  const sp = createSpeaker({
    synthesize: async (args) => { seen.push(args); return Buffer.from(args.text); },
    sendAudio: () => {},
    clean: (s) => s.replace(/\*\*/g, '')
  });
  sp.push('[soft] 我**没事**。');
  await sp.flush();
  assert.equal(seen[0].text, '我没事。', `实际：${seen[0].text}`);
  assert.equal(seen[0].tone, 'soft');
});

await ok('只有半句没有标点也能念（模型被截断时不能沉默）', async () => {
  const sent = [];
  const sp = createSpeaker({
    synthesize: async ({ text }) => Buffer.from(text),
    sendAudio: (b) => sent.push(b.toString())
  });
  sp.push('我今天想跟你说个事');
  const r = await sp.flush();
  assert.deepEqual(sent, ['我今天想跟你说个事']);
  assert.equal(r.spoken, '我今天想跟你说个事');
});

console.log('\nvoice-clips');

await ok('同一句只合成一次（缓存）', async () => {
  let calls = 0;
  const bank = createClipBank({
    synthesize: async ({ text }) => { calls += 1; return Buffer.from(text); },
    sendAudio: () => {},
    probability: 1,
    cooldownMs: 0
  });
  await bank.warm('嗯');
  await bank.say('嗯', { gate: false });
  assert.equal(calls, 1, `应该只合成一次，实际 ${calls}`);
  assert.equal(bank.has('嗯'), true);
});

await ok('冷却是按句计的：连着说两次只出一次', async () => {
  const out = [];
  let t = 1000;
  const bank = createClipBank({
    synthesize: async ({ text }) => Buffer.from(text),
    sendAudio: (b) => out.push(b.toString()),
    probability: 1,
    cooldownMs: 2500,
    now: () => t
  });
  assert.equal(await bank.say('嗯'), true);
  t += 500;
  assert.equal(await bank.say('嗯'), false, '500ms 内不该再说');
  t += 3000;
  assert.equal(await bank.say('嗯'), true);
  assert.deepEqual(out, ['嗯', '嗯']);
});

await ok('概率门：random 大于阈值就不说', async () => {
  const bank = createClipBank({
    synthesize: async ({ text }) => Buffer.from(text),
    sendAudio: () => {},
    probability: 0.5,
    random: () => 0.9,
    cooldownMs: 0
  });
  assert.equal(await bank.say('嗯'), false);
});

await ok('gate=false 是"必须说"（垫话），不吃概率', async () => {
  const bank = createClipBank({
    synthesize: async ({ text }) => Buffer.from(text),
    sendAudio: () => {},
    probability: 0,
    random: () => 0.99,
    cooldownMs: 0
  });
  assert.equal(await bank.say('嗯…我想想', { gate: false }), true);
});

await ok('合成失败不抛，只返回 false（不能因为它把整通电话搞崩）', async () => {
  const bank = createClipBank({
    synthesize: async () => { throw new Error('TTS 挂了'); },
    sendAudio: () => {},
    probability: 1,
    cooldownMs: 0
  });
  assert.equal(await bank.say('嗯'), false);
});

await ok('sayAny 从列表里挑一句', async () => {
  const bank = createClipBank({
    synthesize: async ({ text }) => Buffer.from(text),
    sendAudio: () => {},
    probability: 1,
    cooldownMs: 0,
    random: () => 0
  });
  assert.equal(await bank.sayAny(['嗯', '在呢']), true);
});

await ok('pickPhrase 在空数组上返回空串', () => {
  assert.equal(pickPhrase([]), '');
  assert.equal(pickPhrase(['a']), 'a');
});

console.log(`\nvoice-pipeline: ${pass} 通过${failures.length ? `，${failures.length} 失败` : ''}`);
if (failures.length) { for (const f of failures) console.error(' -', f); process.exitCode = 1; }