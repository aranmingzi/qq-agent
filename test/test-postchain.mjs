// voice-postchain 自测：参数拼装（纯函数部分）+ 真实 ffmpeg 端到端。
//
// 学自 test-gsv-query.mjs 的写法：参数拼装是唯一真相源，先断言纯函数；
// 端到端那条需要 ffmpeg，机器上有就走一遍，没有就跳过（后处理是增益项，不是必要项）。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildPostChainArgs,
  postChainEnabled,
  DEFAULT_POST_CHAIN,
  TONE_CHAIN,
  LEGACY_LOUDNORM_CHAIN,
  LOUDNESS_TARGET_DB,
  RMS_TARGET_DB,
  VOICE_SAMPLE_RATE,
  applyPostChain,
  normalizePcm16,
  trimSilencePcm16,
  normalizeLoudnessPcm16,
  peakOfPcm16,
  readWavInfo,
  toDb,
} from '../src/voice-postchain.js';

let pass = 0;
function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('  ✓', name);
  } catch (e) {
    console.error('  ✗', name);
    throw e;
  }
}

console.log('[postchain]');

ok('① 默认链拼装：音色链（不含 loudnorm）+ 24k/单声道/s16/pipe:1 输出', () => {
  const r = buildPostChainArgs({});
  assert.strictEqual(r.chain, DEFAULT_POST_CHAIN);
  assert.ok(r.args.includes(DEFAULT_POST_CHAIN));
  assert.strictEqual(r.args[r.args.indexOf('-ar') + 1], String(VOICE_SAMPLE_RATE));
  assert.strictEqual(VOICE_SAMPLE_RATE, 24000);
  assert.strictEqual(r.args[r.args.indexOf('-ac') + 1], '1');
  assert.strictEqual(r.args[r.args.indexOf('-sample_fmt') + 1], 's16');
  assert.strictEqual(r.args[r.args.indexOf('-f') + 1], 'wav');
  assert.strictEqual(r.args[r.args.length - 1], 'pipe:1');
});

ok('①b 默认链里绝不含 loudnorm（n4.3.2 短语音会把音量反向衰减 20dB）', () => {
  assert.ok(!/loudnorm/i.test(DEFAULT_POST_CHAIN), DEFAULT_POST_CHAIN);
  assert.strictEqual(buildPostChainArgs({}).chain, TONE_CHAIN);
  assert.strictEqual(DEFAULT_POST_CHAIN, TONE_CHAIN);
});

ok('①c 旧配置里的 loudnorm 会被剥掉，其余滤镜原样保留', () => {
  const r = buildPostChainArgs({ chain: LEGACY_LOUDNORM_CHAIN });
  assert.strictEqual(r.strippedLoudnorm, true);
  assert.strictEqual(r.chain, TONE_CHAIN);
  assert.ok(!/loudnorm/i.test(r.chain));
  // 链里全是 loudnorm 时退化成 null（没有可用后处理，调用方直通）
  assert.strictEqual(buildPostChainArgs({ chain: 'loudnorm=I=-16' }), null);
});

ok('①d 峰值归一：低电平样本归回到 -1.5 dBFS，且幂等', () => {
  const samples = 3200;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) wav.writeInt16LE(i % 2 ? 1638 : -1638, 44 + i * 2);
  const beforeDb = toDb(peakOfPcm16(wav));
  assert.ok(beforeDb > -27 && beforeDb < -25, 'before=' + beforeDb);
  const r = normalizePcm16(wav);
  assert.ok(r, 'normalizePcm16 应返回结果');
  assert.ok(Math.abs(r.peakDbAfter - LOUDNESS_TARGET_DB) < 0.2, 'after=' + r.peakDbAfter);
  assert.ok(r.seconds > 0, 'seconds=' + r.seconds);
  // 幂等：已经到目标值的样本不再重复放大（增益 <1dB 就跳过）
  assert.strictEqual(normalizePcm16(r.buffer), null);
});

ok('①e 静音裁剪与活跃帧 RMS 响度对齐（-17.5 dBFS + 软限幅）', () => {
  const sr = 24000;
  const lead = sr;        // 1.0s 首部静音
  const speech = sr;      // 1.0s 有效语音（440Hz，约 -28 dBFS）
  const tail = sr;        // 1.0s 尾部静音
  const total = lead + speech + tail;
  const wav = Buffer.alloc(44 + total * 2);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + total * 2, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sr, 24);
  wav.writeUInt32LE(sr * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(total * 2, 40);
  for (let i = 0; i < speech; i += 1) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 1800);
    wav.writeInt16LE(v, 44 + (lead + i) * 2);
  }
  const tr = trimSilencePcm16(wav);
  const trimmedTotal = tr ? (tr.trimmedHeadMs + tr.trimmedTailMs) : 0;
  assert.ok(tr && trimmedTotal > 1500, '应裁掉超过 1.5s 的前后静音，实际=' + trimmedTotal);
  assert.ok(tr.seconds > 1.0 && tr.seconds < 1.25, '应保留 1s 语音+前后气口，实际=' + tr.seconds);
  const ln = normalizeLoudnessPcm16(tr.buffer);
  assert.ok(ln, '低响度语音应做活跃帧 RMS 对齐');
  assert.ok(Math.abs(ln.rmsDbAfter - RMS_TARGET_DB) < 1.0, 'rmsDbAfter=' + ln.rmsDbAfter);
  assert.ok(ln.peakDbAfter <= LOUDNESS_TARGET_DB + 0.15, '软限幅后峰值应 <= -1.5dBFS，实际=' + ln.peakDbAfter);
});

ok('② 空链 = null（调用方按"没有后处理"处理）', () => {
  assert.strictEqual(buildPostChainArgs({ chain: '' }), null);
  assert.strictEqual(buildPostChainArgs({ chain: '   ' }), null);
});

ok('③ postChainEnabled：false/off/0 关，其余（含没配）开', () => {
  for (const v of [false, 'off', 'OFF', 'false', '0', ' 0 ']) assert.strictEqual(postChainEnabled(v), false, String(v));
  for (const v of [true, undefined, null, '', 'on', 1]) assert.strictEqual(postChainEnabled(v), true, String(v));
});

// ── 端到端（要 ffmpeg；生成一段 440Hz 正弦波再过链）──
const spec = buildPostChainArgs({});
const { execSync } = await import('node:child_process');
let ffmpeg = '';
for (const c of [
  path.join(process.cwd(), 'gpt-sovits-app', 'GPT-SoVITS-v2pro-20250604', 'runtime', 'ffmpeg.exe'),
  'ffmpeg',
]) {
  try { execSync(`"${c}" -version`, { stdio: 'ignore' }); ffmpeg = c; break; } catch { /* 下一个 */ }
}

if (ffmpeg) {
  const tmp = path.join(process.cwd(), 'data', 'voice');
  fs.mkdirSync(tmp, { recursive: true });
  const wav = path.join(tmp, '_postchain_test_in.wav');
  execSync(`"${ffmpeg}" -y -v error -f lavfi -i "sine=frequency=440:duration=1" -ar 32000 -ac 1 "${wav}"`, { stdio: 'ignore' });

  await (async () => {
    const buf = fs.readFileSync(wav);
    const r = await applyPostChain(buf, { enabled: true });
    assert.strictEqual(r.processed, true, 'reason=' + r.reason);
    assert.ok(r.buffer.length > 44);
    assert.strictEqual(readWavInfo(r.buffer)?.sampleRate, 24000, '端到端应输出 24kHz');
    assert.ok(r.seconds > 0.5 && r.seconds < 2, 'seconds=' + r.seconds);
    pass += 1;
    console.log('  ✓ ④ 端到端：正弦波过链后仍是有效 wav（24k 单声道，经 pipe:1 落盘）');
  })();

  await (async () => {
    const buf = fs.readFileSync(wav);
    const r = await applyPostChain(buf, { enabled: false });
    assert.strictEqual(r.processed, false);
    assert.strictEqual(r.buffer, buf);
    pass += 1;
    console.log('  ✓ ⑤ enabled=false 直通返回原 buffer');
  })();

  try { fs.unlinkSync(wav); } catch {}
} else {
  console.log('  - 跳过端到端（机器上没找到 ffmpeg）');
}

console.log(`\n[postchain] ${pass} passed`);
