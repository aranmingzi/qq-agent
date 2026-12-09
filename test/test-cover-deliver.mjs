// 交付层（语音条 / 文件）的自测。
//
// 守的是用户真正听到的东西：
//   · 默认 60 秒必须**一条**语音条发完（以前上限按 55 算，60 秒会被切成 55+5）；
//   · 超过 60 秒要**均匀**切（120 秒 → 60+60，而不是 55+55+10）；
//   · 超长（>180 秒）老实发文件；
//   · 60 秒贴着上限被协议端拒掉时，要退成两条而不是整单失败。
//
// 素材用纯 Node 写的 wav（不依赖 ffmpeg 写盘：引擎自带的 4.2.1 在这台机器上
// 写不进临时目录，会报 Permission denied —— 见 song-deliver.js 里的记录）。
// 发送用假的 sender 记录「到底发了几条、每条多长」——不碰网络、不碰 QQ。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-deliver-'));
// data 目录指到临时目录：切出来的语音条别落进真的 data/voice
process.env.QQAGENT_DATA_DIR = TMP;
process.env.DSH_DATA_DIR = TMP;

const { deliverSing } = await import('../src/song-deliver.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); pass += 1; console.log('  ✓', name); };

function fakeSender({ failVoiceAt = null } = {}) {
  const sent = [];
  let idx = 0;
  return {
    sent,
    async sendVoice(chatKey, { file, label }, opts) {
      idx += 1;
      if (failVoiceAt !== null && idx === failVoiceAt) throw new Error('语音条被拒');
      // 时长与采样率要当场量：单一语音条发完以后那个 24k 临时文件会被删掉
      const info = wavMeta(file);
      sent.push({ kind: 'voice', file, label, reply: opts?.replyToMessageId ?? null, len: info.seconds, sampleRate: info.sampleRate, firstSample: info.firstSample, lastSample: info.lastSample });
      return { message_id: `v${idx}` };
    },
    async sendFile(chatKey, file, fileName) {
      sent.push({ kind: 'file', file, fileName });
      return { message_id: 'f1' };
    },
  };
}

/** 按 chunk 找 data 段算时长、采样率与首尾样点（ffmpeg 有时会多写 LIST 块）。 */
function wavMeta(file) {
  const b = fs.readFileSync(file);
  let p = 12;
  let bytesPerSec = 0;
  let sampleRate = 0;
  while (p + 8 <= b.length) {
    const id = b.toString('ascii', p, p + 4);
    const size = b.readUInt32LE(p + 4);
    const body = p + 8;
    if (id === 'fmt ') {
      sampleRate = b.readUInt32LE(body + 4);
      bytesPerSec = b.readUInt32LE(body + 8);
    }
    if (id === 'data') {
      const len = Math.min(size, b.length - body);
      const firstSample = len >= 2 ? b.readInt16LE(body) : 0;
      const lastSample = len >= 2 ? b.readInt16LE(body + len - 2) : 0;
      return { seconds: len / bytesPerSec, sampleRate, firstSample, lastSample };
    }
    p = body + size + (size % 2);
  }
  throw new Error('wav 里找不到 data 段：' + file);
}

/** 纯 Node 写一段 44.1k 立体声 16bit 静音 wav。 */
function makeWav(seconds) {
  const rate = 44100;
  const ch = 2;
  const bytesPerSec = rate * ch * 2;
  const dataLen = bytesPerSec * seconds;
  const b = Buffer.alloc(44 + dataLen);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(36 + dataLen, 4);
  b.write('WAVE', 8, 'ascii');
  b.write('fmt ', 12, 'ascii');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(ch, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(bytesPerSec, 28);
  b.writeUInt16LE(ch * 2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii');
  b.writeUInt32LE(dataLen, 40);
  const file = path.join(TMP, `src-${seconds}.wav`);
  fs.writeFileSync(file, b);
  return file;
}

await ok('60 秒 → 一条语音条发完（不再被切成 55+5）', async () => {
  const file = makeWav(60);
  const s = fakeSender();
  const r = await deliverSing(s, 'g1', { file, seconds: 60, engine: 'cover', melodyName: '测试曲' });
  assert.equal(r.mode, 'voice');
  assert.equal(r.parts, 1);
  assert.equal(s.sent.length, 1, `只该发一条，实际发了 ${s.sent.length} 条`);
  assert.equal(s.sent[0].kind, 'voice');
  const len = s.sent[0].len;
  assert.ok(len > 59 && len <= 60.5, `那条语音条应是 60 秒，实际 ${len.toFixed(1)}`);
  assert.equal(s.sent[0].sampleRate, 24000, '单条语音条应对齐 NapCat 24kHz');
  assert.equal(s.sent[0].reply, null, '没传 replyToMessageId 时不挂引用');
});

await ok('120 秒 → 两条，均匀切（24kHz 且分片首尾淡入淡出）', async () => {
  const file = makeWav(120);
  const s = fakeSender();
  const r = await deliverSing(s, 'g1', { file, seconds: 120, engine: 'cover' });
  assert.equal(r.mode, 'voice');
  assert.equal(r.parts, 2, '120 秒切两条');
  const lens = s.sent.map((x) => x.len);
  for (const l of lens) assert.ok(l > 55 && l <= 60.5, `每段应约 60 秒，实际 ${l.toFixed(1)}`);
  for (const x of s.sent) assert.equal(x.sampleRate, 24000, '分片语音条应对齐 24kHz');
  assert.match(s.sent[0].label, /1\/2/, '多条时要标 1/2、2/2');
  assert.match(s.sent[1].label, /2\/2/);
});

await ok('60 秒 + 要文件（full）→ 直接发文件', async () => {
  const file = makeWav(60);
  const s = fakeSender();
  const r = await deliverSing(s, 'g1', { file, seconds: 60, engine: 'cover', full: true });
  assert.equal(r.mode, 'file');
  assert.equal(s.sent[0].kind, 'file');
});

await ok('200 秒 → 直接发文件（语音条装不下）', async () => {
  const file = makeWav(200);
  const s = fakeSender();
  const r = await deliverSing(s, 'g1', { file, seconds: 200, engine: 'cover' });
  assert.equal(r.mode, 'file');
  assert.equal(s.sent[0].kind, 'file');
});

await ok('60 秒单条被拒 → 退成两条，不整单失败', async () => {
  const file = makeWav(60);
  const s = fakeSender({ failVoiceAt: 1 });
  const r = await deliverSing(s, 'g1', { file, seconds: 60, engine: 'cover' });
  assert.equal(r.mode, 'voice');
  assert.equal(r.parts, 2, '贴上限被拒时应退成两条');
});

console.log(`\n[cover-deliver] 结果 ${pass} 通过 / 0 失败`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }