// 语音体验的四件事，逐条验收：
//   ① 分句流式（P0-1/P0-2）：模型还没写完，第一句就已经出声了；
//   ② 慢轮垫话（P0-3）：模型迟迟不出字，先说一句"嗯…"顶着；
//   ③ 语义断句（P1-1）：尾巴挂着"因为/然后"就先别答，用户接着说就拼起来重识别；
//   ④ 自适应打断（P1-2）：用户"嗯"一声不算抢话，上一轮照常说完。
// 另外顺手验 LLM 的 SSE 解析和 VAD 的自适应噪声底。
//
// 跑法：node test/test-voice-stream.mjs
import http from 'node:http';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { attachVoiceGateway } from '../src/voice-gateway.js';
import { chatCompletionStream } from '../src/llm.js';
import { createVad } from '../src/vad.js';

let pass = 0;
const failures = [];
async function ok(name, fn) {
  try {
    await fn();
  } catch (e) {
    failures.push(`${name}: ${e?.message ?? e}`);
    console.error('  ✗', name, '\n     ', e?.message ?? e);
    process.exitCode = 1;
    return;
  }
  pass += 1;
  console.log('  ✓', name);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 造一段 16kHz 单声道 PCM：振幅 amp，时长 ms。 */
function pcm(ms, amp = 0.5) {
  const samples = Math.round((16000 * ms) / 1000);
  const buf = Buffer.alloc(samples * 2);
  const v = Math.max(-32768, Math.min(32767, Math.round(amp * 32768)));
  for (let i = 0; i < samples; i += 1) buf.writeInt16LE(v, i * 2);
  return buf;
}

/** 推 ms 毫秒的音频（按 20ms 一帧推）。 */
function pushAudio(client, ms, amp = 0.5) {
  for (let sent = 0; sent < ms; sent += 20) {
    client.ws.send(pcm(20, amp), { binary: true });
  }
}

async function boot({ config = {}, transcribe, synthesize, chatStream, turn } = {}) {
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  const gateway = attachVoiceGateway({
    server,
    authorize: () => true,
    log: () => {},
    transcribe: transcribe ?? (async () => '你好呀'),
    synthesize: synthesize ?? (async () => Buffer.from('AUDIO')),
    chatStream,
    turn,
    config: {
      vadMinSpeechMs: 100,
      vadSilenceMs: 200,
      idleTimeoutMs: 60000,
      // 测试里不预热、不垫话、不接话：单个用例显式打开，免得互相干扰
      backchannel: false,
      fillerAfterMs: 0,
      ...config
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `ws://127.0.0.1:${port}/voice/ws`,
    gateway,
    async close() {
      await gateway.close();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const events = [];
    const waiters = [];
    const binary = [];
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        binary.push({ at: Date.now(), buf: Buffer.isBuffer(data) ? data : Buffer.from(data) });
        return;
      }
      let msg = null;
      try { msg = JSON.parse(String(data)); } catch { return; }
      events.push(msg);
      for (const w of [...waiters]) {
        if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
      }
    });
    ws.on('open', () => resolve({
      ws,
      events,
      get binary() { return binary; },
      waitFor(match, timeoutMs = 4000) {
        const found = events.find(match);
        if (found) return Promise.resolve(found);
        return new Promise((res, rej) => {
          const timer = setTimeout(
            () => rej(new Error(`等待超时，已有消息：${JSON.stringify(events.map((e) => e.type))}`)),
            timeoutMs
          );
          waiters.push({ match, resolve: (m) => { clearTimeout(timer); res(m); } });
        });
      },
      close() { try { ws.close(); } catch { /* ignore */ } }
    }));
    ws.on('error', reject);
  });
}

console.log('[voice-stream]');

// ── ① LLM 的 SSE 解析 ────────────────────────────────────────────────
await ok('chatCompletionStream 逐段吐字，并把整段拼回来', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunks = ['你好', '，我是', '小雅。'];
    let i = 0;
    const timer = setInterval(() => {
      if (i >= chunks.length) {
        clearInterval(timer);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[i] } }] })}\n\n`);
      i += 1;
    }, 10);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    const deltas = [];
    const result = await chatCompletionStream({
      messages: [{ role: 'user', content: 'hi' }],
      baseUrl,
      apiKey: 'x',
      model: 'fake-model',
      onDelta: (p) => deltas.push(p)
    });
    assert.deepEqual(deltas, ['你好', '，我是', '小雅。']);
    assert.equal(result.message.content, '你好，我是小雅。');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ── ② 分句流式：第一句不等整段写完 ──────────────────────────────────
await ok('模型还没写完，第一句就已经合成并发出来了', async () => {
  let releaseSecond = null;
  const env = await boot({
    chatStream: async ({ onDelta }) => {
      onDelta('第一句到了。');
      // 这里"卡住"模型：如果网关在等整段回答，就不会有音频
      await new Promise((r) => { releaseSecond = r; });
      onDelta('第二句也到了。');
      return { message: { content: '第一句到了。第二句也到了。' } };
    }
  });
  const c = await connect(env.url);
  try {
    c.ws.send(JSON.stringify({ type: 'start' }));
    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);
    await c.waitFor((m) => m.type === 'asr');
    // 第一句的音频应该先到，而第二句还卡在模型里
    const t0 = Date.now();
    while (c.binary.length === 0 && Date.now() - t0 < 2000) await sleep(20);
    assert.ok(c.binary.length >= 1, '第一句应该已经出声（模型还卡着）');
    releaseSecond();
    await c.waitFor((m) => m.type === 'timing');
    assert.ok(c.binary.length >= 2, '第二句应该接着出声');
  } finally {
    c.close();
    await env.close();
  }
});

// ── ③ 慢轮垫话 ──────────────────────────────────────────────────────
await ok('模型迟迟不出字 → 先说一句垫话，再正常回答', async () => {
  const spoken = [];
  const env = await boot({
    config: { fillerAfterMs: 150 },
    synthesize: async ({ text }) => { spoken.push(text); return Buffer.from('AUDIO'); },
    chatStream: async ({ onDelta }) => {
      await sleep(500);
      onDelta('我在呢。');
      return { message: { content: '我在呢。' } };
    }
  });
  const c = await connect(env.url);
  try {
    c.ws.send(JSON.stringify({ type: 'start' }));
    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);
    await c.waitFor((m) => m.type === 'reply', 4000);
    assert.ok(spoken.length >= 2, `应该先垫一句再回答，实际合成：${JSON.stringify(spoken)}`);
    assert.ok(spoken[0] !== '我在呢。', '第一句应该是垫话而不是回答');
  } finally {
    c.close();
    await env.close();
  }
});

// ── ④ 语义断句：没说完就先别答 ─────────────────────────────────────
await ok('识别出"因为我…"不急着回答；用户接着说就把两段拼起来重识别', async () => {
  const heard = [];
  const env = await boot({
    eotExtendMs: 400,
    transcribe: async ({ buffer }) => {
      heard.push(buffer.length);
      return heard.length === 1 ? '因为我今天想' : '因为我今天想早点睡。';
    },
    chatStream: async ({ onDelta }) => {
      onDelta('那就早点睡。');
      return { message: { content: '那就早点睡。' } };
    }
  });
  const c = await connect(env.url);
  try {
    c.ws.send(JSON.stringify({ type: 'start' }));
    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);
    const hold = await c.waitFor((m) => m.type === 'eot-hold');
    assert.equal(hold.text, '因为我今天想');
    // 用户接着说下半句
    await sleep(50);
    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);
    const reply = await c.waitFor((m) => m.type === 'reply', 4000);
    assert.equal(reply.text, '那就早点睡。');
    assert.equal(heard.length, 2, '应该识别了两次（第一次 + 拼起来）');
    assert.ok(heard[1] > heard[0], '第二次应该收到拼起来更长的音频');
  } finally {
    c.close();
    await env.close();
  }
});

await ok('说了半句但没人接 → 超时后按已有内容回答（不能一直等）', async () => {
  const env = await boot({
    eotExtendMs: 200,
    eotMaxHolds: 1,
    transcribe: async () => '因为',
    chatStream: async ({ onDelta }) => {
      onDelta('嗯？');
      return { message: { content: '嗯？' } };
    }
  });
  const c = await connect(env.url);
  try {
    c.ws.send(JSON.stringify({ type: 'start' }));
    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);
    const reply = await c.waitFor((m) => m.type === 'reply', 4000);
    assert.equal(reply.text, '嗯？');
  } finally {
    c.close();
    await env.close();
  }
});

// ── ⑤ 自适应打断：一句"嗯"不算抢话 ────────────────────────────────
await ok('它说话时用户"嗯"一声 → 不当抢话，上一轮照常说完', async () => {
  const env = await boot({
    transcribe: async () => '嗯',
    chatStream: async ({ onDelta }) => {
      onDelta('第一段。');
      await sleep(700);
      onDelta('第二段。');
      return { message: { content: '第一段。第二段。' } };
    }
  });
  const c = await connect(env.url);
  try {
    c.ws.send(JSON.stringify({ type: 'start' }));
    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);
    // 等它开始说话
    await c.waitFor((m) => m.type === 'state' && m.state === 'speaking', 4000);
    // 用户插一句"嗯"
    pushAudio(c, 600, 0.5);
    pushAudio(c, 300, 0.001);
    const dropped = await c.waitFor((m) => m.type === 'dropped', 4000);
    assert.equal(dropped.reason, 'backchannel');
    const reply = await c.waitFor((m) => m.type === 'reply', 4000);
    assert.equal(reply.text, '第一段。第二段。', '上一轮不该被一句"嗯"弄丢');
    assert.equal(env.gateway.stats().bargeIns, 1, '只有 speech-start 那次的停播算抢话');
  } finally {
    c.close();
    await env.close();
  }
});

await ok('它说话时说一整句 → 仍然作废上一轮（真抢话不能被放过）', async () => {
  let heard = 0;
  const env = await boot({
    transcribe: async () => { heard += 1; return heard === 1 ? '你好呀' : '等一下我有话说'; },
    chatStream: async ({ messages, onDelta, signal }) => {
      const text = String(messages.at(-1)?.content ?? '');
      if (text.includes('等一下')) {
        onDelta('你先说。');
        return { message: { content: '你先说。' } };
      }
      onDelta('第一段。');
      await sleep(2500);
      if (signal?.aborted) throw new Error('aborted');
      onDelta('第二段。');
      return { message: { content: '第一段。第二段。' } };
    }
  });
  const c = await connect(env.url);
  try {
    c.ws.send(JSON.stringify({ type: 'start' }));
    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);
    await c.waitFor((m) => m.type === 'state' && m.state === 'speaking', 4000);
    pushAudio(c, 600, 0.5);
    pushAudio(c, 300, 0.001);
    const reply = await c.waitFor((m) => m.type === 'reply', 4000);
    assert.equal(reply.text, '你先说。', '作废后只应该回答用户抢话的内容');
    // 一次抢话只记一次：speech-start 停播时已经记过了
    assert.equal(env.gateway.stats().bargeIns, 1);
    await sleep(200);
    assert.ok(!c.events.some((m) => m.type === 'reply' && String(m.text).includes('第二段')), '旧的一轮不能再冒出回答');
  } finally {
    c.close();
    await env.close();
  }
});

// ── ⑥ 自适应噪声底 ──────────────────────────────────────────────────
await ok('vad 开了自适应后，底噪高的房间阈值被抬高（少误触）', async () => {
  const vad = createVad({ threshold: 0.012, adaptive: true, noiseAlpha: 0.5, minSpeechMs: 100, silenceMs: 200 });
  const frame = (amp) => pcm(20, amp);
  for (let i = 0; i < 40; i += 1) vad.push(frame(0.006));
  assert.ok(vad.noiseFloor > 0.004, `噪声底应该被学到：${vad.noiseFloor}`);
  assert.ok(vad.effectiveThreshold > vad.threshold, '生效阈值应该高于原始阈值');
  // 0.015 在原始阈值下算"有声"，但在这个房间里只是底噪的正常波动
  vad.push(frame(0.015));
  assert.equal(vad.state, 'idle', '抬高阈值后不该被这点波动触发');
});

await ok('没开自适应时行为完全不变（默认值可预测）', async () => {
  const vad = createVad({ threshold: 0.012, minSpeechMs: 100, silenceMs: 200 });
  for (let i = 0; i < 40; i += 1) vad.push(pcm(20, 0.006));
  assert.equal(vad.effectiveThreshold, 0.012);
  assert.equal(vad.noiseFloor, 0);
  vad.push(pcm(20, 0.5));
  assert.equal(vad.state, 'idle');  // 单帧还不够 100ms，但已经算"有声"
  assert.equal(vad.level >= 0.012, true);
});

// ── ⑦ 语气标签 → TTS instruction ───────────────────────────────────
await ok('开了语气标签后，[soft] 变成 TTS 的读法，且标签不会被念出来', async () => {
  const seen = [];
  const env = await boot({
    config: { toneTags: true },
    synthesize: async ({ text, instruction }) => { seen.push({ text, instruction }); return Buffer.from('AUDIO'); },
    chatStream: async ({ messages, onDelta }) => {
      assert.ok(String(messages[0].content).includes('[soft]'), '提示词里应该告诉模型可以用标签');
      onDelta('[soft]我在呢。');
      return { message: { content: '[soft]我在呢。' } };
    }
  });
  const c = await connect(env.url);
  try {
    c.ws.send(JSON.stringify({ type: 'start' }));
    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);
    const reply = await c.waitFor((m) => m.type === 'reply', 4000);
    assert.equal(reply.text, '我在呢。', '标签不该进字幕');
    assert.equal(seen[0].text, '我在呢。');
    assert.ok(/轻声|音量/.test(String(seen[0].instruction)), `soft 应该翻译成读法：${seen[0].instruction}`);
    assert.equal(c.events.some((m) => m.type === 'error'), false);
  } finally {
    c.close();
    await env.close();
  }
});

console.log(`\n[voice-stream] ${pass} 项通过${failures.length ? `，${failures.length} 项失败` : '，全部通过'}`);
if (failures.length) {
  for (const f of failures) console.error(' -', f);
}