// 唱歌 / 翻唱的成品交付：写盘 → 选「语音条 or 文件」→ 发送。
//
// 抽成独立模块的原因：同步路径（tools.js 直接调用）和异步路径（队列完成回调）
// 必须走同一套逻辑。历史上这两条路各写一遍，就会出现「16k 换算假设不一致 →
// 时长判断错 → 该发语音条的发了文件」这类漂移事故。
//
// 交付口径（2026-10-19 改）：
//   **默认发语音条**。群里点开就能听，不用下载；这才是"唱歌"这个场景的真实消费方式。
//   · ≤60 秒：一条语音条（翻唱默认就是 60 秒）；
//   · 60~180 秒：均匀切成 2~3 条连发（QQ 单条语音上限 60 秒）；
//   · 更长、或群友明确要「完整版 / 文件 / 下载 / 高音质」：发音频文件。
//   文件版保留原采样率，语音条才转 16k —— 想听无损的要文件。

import fs from 'node:fs';
import path from 'node:path';
import { getConfig, DATA_DIR } from './config.js';
import { toVoice16k } from './sing-song.js';
import { resolveFfmpeg, runProcToFile } from './media-tools.js';

const VOICE_DIR = path.join(DATA_DIR, 'voice');
// QQ 单条语音上限 60 秒。翻唱默认就是 60 秒（cover-scope.js 的 SHORT_SEC），
// 所以这里必须放到 60，否则默认值每次都会被切成 55+5 两条。
// 贴着上限发不出去时，下面有「均匀切两条」的兜底，不会整单失败。
const MAX_VOICE_SEC = 60;
const MAX_VOICE_PARTS = 3;     // 最多连发 3 条（约 180 秒），再多就该发文件了

/** 只保留最近 200 个、且删除 3 天前的（避免 data/voice 无限增长）。 */
export function pruneVoiceDir(dir = VOICE_DIR) {
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => /\.(mp3|wav|pcm|ogg|flac|aac)$/i.test(f))
      .map((f) => {
        const p = path.join(dir, f);
        try { const st = fs.statSync(p); return { p, mtimeMs: st.mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const cutoff = Date.now() - 3 * 24 * 3600 * 1000;
    files.forEach((f, i) => {
      if (i >= 200 || f.mtimeMs < cutoff) { try { fs.unlinkSync(f.p); } catch { /* ignore */ } }
    });
  } catch { /* ignore */ }
}

/** 把内存里的音频写成 data/voice 下的临时文件，返回路径。 */
export function saveVoiceBuffer(buffer, ext = 'wav', prefix = 'lyrics') {
  fs.mkdirSync(VOICE_DIR, { recursive: true });
  const name = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
  const file = path.join(VOICE_DIR, name);
  fs.writeFileSync(file, buffer);
  pruneVoiceDir();
  return file;
}

/**
 * 把一段长音频切成若干段 16k 单声道 wav（给语音条用）。
 *
 * 用 ffmpeg 的 segment 复用器而不是自己切字节：wav 头/帧对齐、淡入
 * 都要它来做，手切会在接缝处"啪"一声（群里很明显）。
 *
 * @returns {Promise<{files:string[], error?:string}>} error='too-long' 表示段数超上限
 */
export async function splitForVoice(file, { segmentSec = MAX_VOICE_SEC, maxParts = MAX_VOICE_PARTS } = {}) {
  const ff = resolveFfmpeg();
  if (!ff) return { files: [], error: '找不到 ffmpeg' };
  const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const dir = path.join(VOICE_DIR, `seg-${stamp}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    // ★ segment 复用器只能写文件（写不了 pipe），而引擎自带的 ffmpeg 4.2.1 在这台机器上
    //   写不进 data/voice（Permission denied，2026-11-17 实测；Node 与系统 ffmpeg 9 都正常）。
    //   所以两步走：① ffmpeg 解码+重采样+淡入 → stdout（管道，Node 落一个 wav）；
    //   ② 用纯 JS 按 wav 帧边界切开 —— 16k/16bit/单声道正好 32000 字节/秒，
    //      帧对齐天然成立，接缝处不会有「啪」声。
    const tmp = path.join(dir, '_full.wav');
    const r = await runProcToFile(ff, [
      '-y', '-v', 'error', '-i', file,
      '-ar', '24000', '-ac', '1', '-sample_fmt', 's16',
      '-af', 'afade=t=in:st=0:d=0.02',
      '-f', 'wav', 'pipe:1',
    ], tmp, { timeoutMs: 120000 });
    if (r.code !== 0) return { files: [], error: String(r.stderr || '切分失败').slice(0, 160) };

    const full = fs.readFileSync(tmp);
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    const parts = splitWavByFrames(full, { segmentSec, dir });
    if (!parts.length) { cleanupDir(dir); return { files: [], error: '切分结果为空' }; }
    if (parts.length > maxParts) {
      cleanupDir(dir);
      return { files: [], error: 'too-long' };
    }
    return { files: parts };
  } catch (error) {
    return { files: [], error: String(error?.message ?? error).slice(0, 160) };
  }
}

/**
 * 把一段 16k/16bit/单声道 wav 按 segmentSec 切成多个 wav 文件（纯 JS，不经 ffmpeg）。
 *
 * 为什么要自己切：ffmpeg 的 segment 复用器只写文件，而本机 ffmpeg 写不进 data/voice。
 * 16k/16bit/单声道 = 32000 字节/秒，按这个步长切，任何切点都落在完整的采样帧上，
 * 不会产生半帧导致的爆音。每个分片重写标准 44 字节 RIFF 头。
 *
 * @returns {string[]} 分片路径（按顺序）
 */
function splitWavByFrames(buf, { segmentSec = 60, dir } = {}) {
  const out = [];
  if (!Buffer.isBuffer(buf) || buf.length < 45) return out;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return out;
  let fmt = null;
  let dataOff = -1;
  let dataLen = 0;
  for (let p = 12; p + 8 <= buf.length;) {
    const id = buf.toString('ascii', p, p + 4);
    const size = buf.readUInt32LE(p + 4);
    const body = p + 8;
    if (id === 'fmt ') {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      dataOff = body;
      dataLen = Math.min(size, buf.length - body);
      break;
    }
    p = body + size + (size % 2);
  }
  if (!fmt || dataOff < 0 || !dataLen) return out;
  const { channels, sampleRate, bitsPerSample, audioFormat } = fmt;
  if (audioFormat !== 1 || bitsPerSample !== 16) return out;
  const blockAlign = channels * (bitsPerSample / 8);
  const bytesPerSec = sampleRate * blockAlign;
  if (!bytesPerSec) return out;
  const step = Math.max(blockAlign, Math.floor(segmentSec * sampleRate) * blockAlign);
  const fadeFrames = Math.max(1, Math.round(sampleRate * 0.015)); // 15ms 切点余弦淡入淡出，消除分片咔哒声
  let idx = 0;
  for (let off = 0; off < dataLen; off += step) {
    const len = Math.min(step, dataLen - off);
    const chunk = Buffer.alloc(44 + len);
    chunk.write('RIFF', 0, 'ascii');
    chunk.writeUInt32LE(36 + len, 4);
    chunk.write('WAVE', 8, 'ascii');
    chunk.write('fmt ', 12, 'ascii');
    chunk.writeUInt32LE(16, 16);
    chunk.writeUInt16LE(1, 20);
    chunk.writeUInt16LE(channels, 22);
    chunk.writeUInt32LE(sampleRate, 24);
    chunk.writeUInt32LE(bytesPerSec, 28);
    chunk.writeUInt16LE(blockAlign, 32);
    chunk.writeUInt16LE(bitsPerSample, 34);
    chunk.write('data', 36, 'ascii');
    chunk.writeUInt32LE(len, 40);
    buf.copy(chunk, 44, dataOff + off, dataOff + off + len);
    // 对每段首尾施 15ms 余弦淡入淡出（非第 0 段首、所有段尾），避免硬切在非零波形处产生爆音
    const frames = Math.floor(len / blockAlign);
    const fIn = idx > 0 ? Math.min(fadeFrames, Math.floor(frames / 4)) : 0;
    const fOut = Math.min(fadeFrames, Math.floor(frames / 4));
    for (let i = 0; i < fIn; i += 1) {
      const g = Math.sin((Math.PI / 2) * (i / fIn));
      for (let c = 0; c < channels; c += 1) {
        const at = 44 + (i * channels + c) * 2;
        chunk.writeInt16LE(Math.round(chunk.readInt16LE(at) * g), at);
      }
    }
    for (let i = 0; i < fOut; i += 1) {
      const g = Math.sin((Math.PI / 2) * (i / fOut));
      const frameIdx = frames - 1 - i;
      for (let c = 0; c < channels; c += 1) {
        const at = 44 + (frameIdx * channels + c) * 2;
        chunk.writeInt16LE(Math.round(chunk.readInt16LE(at) * g), at);
      }
    }
    const name = path.join(dir, `part-${String(idx).padStart(2, '0')}.wav`);
    fs.writeFileSync(name, chunk);
    out.push(name);
    idx += 1;
  }
  return out;
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function cleanupFiles(files = []) {
  for (const f of files) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
    cleanupDir(path.dirname(f));
  }
}

/** 逐条发语音条（已经转好 16k）。第一条挂引用，后面的不挂。 */
async function sendVoiceParts(sender, chatKey, files, { label, replyToMessageId = null } = {}) {
  const ids = [];
  const useB64 = getConfig()?.audio?.sendAsBase64 === true;
  for (let i = 0; i < files.length; i += 1) {
    const f = files[i];
    const source = useB64 ? 'base64://' + fs.readFileSync(f).toString('base64') : f;
    const partLabel = files.length > 1 ? `${label}（${i + 1}/${files.length}）` : label;
    const r = await sender.sendVoice(chatKey, { file: source, label: partLabel }, {
      replyToMessageId: i === 0 ? (replyToMessageId ?? null) : null
    });
    ids.push(r?.message_id ?? null);
  }
  return ids;
}

/**
 * 交付一段「唱」的成品。
 *
 * @param {object} p
 * @param {string} p.file 成品音频（原始采样率）
 * @param {number} [p.seconds] 时长（秒）
 * @param {boolean} [p.full] 群友明确要「完整/文件/下载/高音质」→ 发文件
 * @returns {Promise<{mode:'voice'|'file', messageId:string|null, parts:number, label:string, note:string}>}
 */
export async function deliverSing(sender, chatKey, {
  file, seconds = 0, engine = '', melodyName = '', singer = '胡桃',
  hq = false, full = false, replyToMessageId = null,
} = {}) {
  const label = engine === 'diffsinger'
    ? (melodyName ? `按《${melodyName}》真唱` : `${singer}真唱`)
    : (engine === 'cover' ? `${singer}翻唱《${melodyName || '这首'}》` : `${singer}哼唱`);
  const sec = Number(seconds) || 0;
  const wantFile = full === true || hq === true || sec > MAX_VOICE_SEC * MAX_VOICE_PARTS;
  const fileName = `${singer}${melodyName ? '《' + melodyName + '》' : ''}${engine === 'cover' ? '翻唱' : '真唱'}-${Math.round(sec)}s.wav`;

  if (wantFile) {
    const sent = await sender.sendFile(chatKey, file, fileName);
    return {
      mode: 'file', messageId: sent?.message_id ?? null, parts: 1, label,
      note: sec > MAX_VOICE_SEC * MAX_VOICE_PARTS
        ? '这段太长，语音条装不下，按完整音频发文件了。'
        : '按完整音频发了文件。'
    };
  }

  // ① ≤60 秒：一条语音条（转 24k 单声道对齐 NapCat ntsilk_s16le）
  let voiceError = null;
  if (sec > 0 && sec <= MAX_VOICE_SEC) {
    const small = await toVoice16k(fs.readFileSync(file));
    const useB64 = getConfig()?.audio?.sendAsBase64 === true;
    const p24 = file.replace(/\.wav$/, '.24k.wav');
    let source = p24;
    if (useB64) source = 'base64://' + small.toString('base64');
    else fs.writeFileSync(p24, small);
    try {
      const ids = await sendVoiceParts(sender, chatKey, [source], { label, replyToMessageId });
      return { mode: 'voice', messageId: ids[0] ?? null, parts: 1, label, note: '语音条已发。' };
    } catch (e) {
      // 60 秒正好贴着 QQ 上限，个别协议端会直接判「语音太长」拒掉。
      // 整单判死太亏（群里表现成「翻唱失败」，其实歌已经唱好了），
      // 退回「均匀切两条」再发一次 —— 下面 ② 分支就是干这个的。
      voiceError = e;
    } finally {
      if (!useB64) { try { fs.unlinkSync(p24); } catch { /* ignore */ } }
    }
  }

  // ② 60~180 秒：均匀切段连发 —— 不按固定 60 秒硬切。
  // 60 秒的歌硬切就是 55+5（第二句只剩 5 秒），均匀切才是 30+30。
  const parts = sec > 0
    ? Math.max(2, Math.min(MAX_VOICE_PARTS, Math.ceil(sec / MAX_VOICE_SEC)))
    : MAX_VOICE_PARTS;
  const segmentSec = sec > 0 ? sec / parts : MAX_VOICE_SEC;
  const split = await splitForVoice(file, { segmentSec, maxParts: MAX_VOICE_PARTS });
  if (split.files.length) {
    try {
      const ids = await sendVoiceParts(sender, chatKey, split.files, { label, replyToMessageId });
      return {
        mode: 'voice', messageId: ids[0] ?? null, parts: split.files.length, label,
        note: `这段 ${Math.round(sec)} 秒，切成 ${split.files.length} 条语音条发过去了。`
      };
    } finally {
      cleanupFiles(split.files);
    }
  }

  // ③ 切不开 → 老实发文件，别塞一条半截的语音
  const sent = await sender.sendFile(chatKey, file, fileName);
  return {
    mode: 'file', messageId: sent?.message_id ?? null, parts: 1, label,
    note: `语音条切分失败（${split.error || String(voiceError?.message || '未知原因')}），已按文件发送。`
  };
}

/**
 * 交付翻唱成品。
 *
 * 以前这里一律发文件（理由是"44.1kHz 立体声语音条会压坏混音"）。但群友点歌
 * 要的是"立刻听到"，不是"下载一个 wav"。所以改成和清唱同一套口径：
 * 默认语音条（转 16k 单声道），要完整/高音质才发文件。
 */
export async function deliverCover(sender, chatKey, {
  file, seconds = 0, name = '翻唱', full = false, replyToMessageId = null, singer = '',
} = {}) {
  return deliverSing(sender, chatKey, {
    file,
    seconds,
    engine: 'cover',
    // singer 以前写死「胡桃」，换了音色标签还是胡桃。留空才兜底。
    singer: singer || '胡桃',
    melodyName: name,
    full,
    replyToMessageId
  });
}
