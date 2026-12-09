// 语音通话「抢话」（barge-in）的回归测试（src/voice-gateway.js）。
//
// ── 这条为什么值得单独测 ───────────────────────────────────────────────
// 通话页上写着"它说话时你开口就会被打断"，但实际上从来没生效过：
// 网关只在收到 {type:'barge-in'} 时才停播，而前端根本不发这条消息
// （console/src/lib/voice-client.ts 里只有手动「打断」按钮）。
// 于是用户一边说、它一边把整句放完，等用户说完，新的一段还会因为
// busy 被直接丢掉 —— 用户的话没了，旧回答也照样放完，这是最糟的组合。
//
// 现在钉的是：
//   ① 它在出声时用户开口 → 立刻 stop-playback(barge-in)，不是等这句说完；
//   ② 用户整段说完 → 上一轮被作废（不会再多出一条 reply）；
//   ③ 短促噪音（< bargeInMinMs）不算抢话，不能把好回答弄丢；
//   ④ 每一轮的识别/思考/合成耗时被记下来（否则"优化延迟"无法验收）。
//
// 跑法：node test/test-voice-bargein.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from 'ws';

const { attachVoiceGateway } = await import('../src/voice-gateway.js');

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

async function boot({ config = {}, transcribe, synthesize, turn } = {}) {
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  const gateway = attachVoiceGateway({
    server,
    authorize: () => true,
    log: () => {},
    transcribe: transcribe ?? (async () => '你好呀'),
    synthesize: synthesize ?? (async () => Buffer.from('FAKE-MP3-BYTES')),
    turn: turn ?? (async () => ({ reply: '我在呢。', usedModel: true })),
    config: {
      vadMinSpeechMs: 100,
      vadSilenceMs: 200,
      idleTimeoutMs: 60000,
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
    let binary = [];
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        binary.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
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

console.log('[voice-bargein]');

// ── ① 它在出声时用户开口：立刻停，不等这句说完 ──────────────────────
await ok('它在说话时用户开口 → 立刻收到 stop-playback(barge-in)', async () => {
  const env = await boot();
  const c = await connect(env.url);
  try {
    c.ws.send(JSON.stringify({ type: 'start' }));
    await c.waitFor((m) => m.type === 'state' && m.state === 'listening');

    // 第一段：正常问一句，拿到回复，状态进入 speaking（此时它正在出声）
    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);
    await c.waitFor((m) => m.type === 'reply');
    await c.waitFor((m) => m.type === 'state' && m.state === 'speaking');

    // 用户在这时开口 —— 还没说完（只推了说话的帧，没有静音）
    pushAudio(c, 200, 0.5);
    const stop = await c.waitFor((m) => m.type === 'stop-playback');
    assert.equal(stop.reason, 'barge-in', '停播的原因应该是抢话');
    assert.equal(env.gateway.stats().bargeIns, 1, '抢话应该被记一次');
  } finally {
    c.close();
    await env.close();
  }
});

// ── ② 用户整段说完：上一轮作废，新的一句正常回复 ─────────────────────
await ok('用户抢话说完一整句 → 上一轮作废（不多出一条 reply），新的一句被正常回答', async () => {
  let n = 0;
  const env = await boot({
    // 想得慢一点，制造"它还在生成时用户已经说完了"的窗口
    turn: async ({ text }) => { await sleep(600); return { reply: `回复:${text}`, usedModel: true }; },
    transcribe: async () => { n += 1; return `第${n}句`; }
  });
  const c = await connect(env.url);
  try {
    c.ws.send(JSON.stringify({ type: 'start' }));
    await c.waitFor((m) => m.type === 'state' && m.state === 'listening');

    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);
    await c.waitFor((m) => m.type === 'asr' && m.text === '第1句');

    // 它还在想，用户已经接着说完了第二句（800ms 语音，稳稳超过 500ms 门槛）
    pushAudio(c, 800, 0.5);
    pushAudio(c, 300, 0.001);
    await c.waitFor((m) => m.type === 'asr' && m.text === '第2句');

    const reply = await c.waitFor((m) => m.type === 'reply');
    assert.equal(reply.text, '回复:第2句', '应该回答用户抢话说出的那一句');
    // 一句都不该因为 busy 被丢掉 —— 抢话的语义是"新的赢"
    assert.equal(c.events.filter((m) => m.type === 'dropped' && m.reason === 'busy').length, 0);
    // 旧的那一轮被作废：不会再多出一条 reply
    await sleep(700);
    assert.equal(c.events.filter((m) => m.type === 'reply').length, 1, '被作废的那一轮不该再冒出一条回复');
    assert.ok(env.gateway.stats().bargeIns >= 1);
  } finally {
    c.close();
    await env.close();
  }
});

// ── ③ 短促噪音不算抢话 ──────────────────────────────────────────────
await ok('短促噪音（< bargeInMinMs 的真语音）不作废回合：回答照旧，噪音那段被丢弃', async () => {
  const env = await boot({
    // 门槛用默认 500ms「真语音」。一声 300ms 的咳嗽出段约 900ms，
    // 但里面有 pre-roll/tail 的静音，按真语音算只有 300ms —— 不该算抢话。
    turn: async ({ text }) => { await sleep(1200); return { reply: `回复:${text}`, usedModel: true }; }
  });
  const c = await connect(env.url);
  try {
    c.ws.send(JSON.stringify({ type: 'start' }));
    await c.waitFor((m) => m.type === 'state' && m.state === 'listening');

    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);
    await c.waitFor((m) => m.type === 'asr');

    // 它正在想的时候，用户咳了一声
    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);

    const reply = await c.waitFor((m) => m.type === 'reply', 5000);
    assert.equal(reply.text, '回复:你好呀', '好回答不该被一声咳嗽弄丢');
    assert.equal(env.gateway.stats().bargeIns, 0, '噪音不该算抢话');
    assert.ok(
      c.events.some((m) => m.type === 'dropped' && m.reason === 'busy'),
      '咳嗽这段应该被 busy 丢掉，而不是进入新一轮'
    );
  } finally {
    c.close();
    await env.close();
  }
});

// ── ④ 耗时埋点 ──────────────────────────────────────────────────────
await ok('每一轮的识别/思考/合成耗时被记下来（否则优化延迟无法验收）', async () => {
  const env = await boot({
    transcribe: async () => { await sleep(50); return '你好呀'; },
    turn: async () => { await sleep(80); return { reply: '我在呢。', usedModel: true }; },
    synthesize: async () => { await sleep(60); return Buffer.from('FAKE-MP3-BYTES'); }
  });
  const c = await connect(env.url);
  try {
    c.ws.send(JSON.stringify({ type: 'start' }));
    await c.waitFor((m) => m.type === 'state' && m.state === 'listening');

    pushAudio(c, 300, 0.5);
    pushAudio(c, 300, 0.001);

    const timing = await c.waitFor((m) => m.type === 'timing');
    for (const key of ['asrMs', 'turnMs', 'ttsMs', 'totalMs']) {
      assert.equal(typeof timing[key], 'number', `${key} 应该是数字`);
      assert.ok(timing[key] >= 0, `${key} 不该是负数`);
    }
    assert.ok(timing.totalMs >= timing.asrMs + timing.turnMs + timing.ttsMs - 2, '总耗时要覆盖三段');
    const stats = env.gateway.stats();
    assert.equal(stats.timing.turns, 1);
    assert.ok(stats.timing.totalMs > 0);
  } finally {
    c.close();
    await env.close();
  }
});

console.log(`\n[voice-bargein] ${pass} 项通过${failures.length ? `，${failures.length} 项失败` : '，全部通过'}`);
if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; }