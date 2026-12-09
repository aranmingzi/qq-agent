/**
 * 人声后处理链 —— 学自「小鱼语音训练方式.zip」的合成出口（voice.mjs）。
 *
 * 它解决什么：不同音色的参考音频来自不同来源（官方视频抓轨 / 自造 / 下载），
 * 响度和频谱不齐 —— 有的发闷、有的齿音刺、有的比别的音色响一截。
 * 发送端统一过一遍这条链，全音色听感对齐。
 *
 * 链路逐段说明（2026-10-28 训练工程实测调过的组合，原样移植）：
 *   highpass=f=80        切掉低频隆隆声（呼吸/桌震/QQ 语音用不到的频段）
 *   afftdn=nr=8:nf=-40   FFT 降噪，nr=8 保守档，减掉合成底噪不伤齿音
 *   deesser=i=0.3        轻度去齿音（S/M 音刺耳时明显）
 *   equalizer=f=3000:... 提 3kHz +2dB 左右的临场感（t=q:w=1.2:g=2）
 *
 * ★ 2026-11-08 去掉 loudnorm（真机事故）：
 *   原链最后一段是 `loudnorm=I=-16:TP=-1.5:LRA=11`（EBU R128 归一）。
 *   实测 ffmpeg n4.3.2 的 loudnorm 在**短语音**上会把 input_lra 测成 0.00，
 *   然后 linear 模式把 -16 LUFS 的目标算反 —— 输出比输入**低 20dB 左右**：
 *     tee-raw-0 : input_i -15.43  input_lra 0.00  output_i -35.81  target_offset +19.81
 *     rawx-0    : input_i -15.72  input_lra 0.10  output_i -15.39  (正常)
 *   症状就是「大约三分之一的语音条几乎没声」，且**同一句重复合成时随机一半好一半坏**
 *   （取决于这条语音的响度起伏有没有被 R128 测出来）。已验证无效的补丁：
 *   `linear=false`、两遍法（先 print_format=json 再传 measured_* + linear=true）、
 *   单独跑 ebur128 —— 都救不回来（ebur128 在这类文件上直接报
 *   `Error reinitializing filters!`）。所以不是参数问题，是那段实现本身不适用。
 *
 *   替代方案 = **确定性峰值归一**（本文件内纯 JS 实现，不依赖 ffmpeg 的响度计）：
 *   先过 4 段音色链并转 16k 单声道 s16，再解析 PCM 求峰值，按差值缩放到
 *   -1.5 dBFS。结果是幂等的、可断言的，同一条输入永远得到同一条输出。
 *   `loudnorm` 若被调用方（旧配置/自定义 chain）写进来，这里会**主动剥掉**，
 *   绝不让它再吃掉用户的音量。
 *
 * 纪律（和本项目其它模块一致）：
 *   ① 可一键关闭：config.audio.postChain = false 或 'off' 时直通返回原 buffer；
 *   ② ffmpeg 缺失/失败绝不炸主流程 —— 降级成原样返回，行为与接入前逐位一致；
 *   ③ 纯函数式封装，test/test-postchain.mjs 直接断言参数拼装与归一结果。
 */

/** 音色链（不含响度）：降噪 + 去齿音 + 提亮。 */
export const TONE_CHAIN =
  'highpass=f=80,afftdn=nr=8:nf=-40,deesser=i=0.3,equalizer=f=3000:t=q:w=1.2:g=2';

/**
 * 默认后处理链 = 音色链。
 * 响度归一由 normalizePcm16() 在 JS 里做（见文件头注释），不在 ffmpeg 里做。
 */
export const DEFAULT_POST_CHAIN = TONE_CHAIN;

/** 历史默认链（含 loudnorm）—— 只作为对照/回归测试用，运行时绝不使用。 */
export const LEGACY_LOUDNORM_CHAIN = `${TONE_CHAIN},loudnorm=I=-16:TP=-1.5:LRA=11`;

/** 目标峰值：-1.5 dBFS（QQ 语音条在手机上听起来够响，又不会削波）。 */
export const LOUDNESS_TARGET_DB = -1.5;

/** 目标感知有声 RMS：-17.5 dBFS（解决单点爆破音把整句压轻 6-10dB 的问题）。 */
export const RMS_TARGET_DB = -17.5;

/** QQ 语音条输出采样率：匹配 NapCat ntsilk_s16le 原生 24kHz（保留 8-12kHz 清晰度与气声）。 */
export const VOICE_SAMPLE_RATE = 24000;

/** 后处理开关读法：false / 'off' / '0' 都算关，其余（含没配）算开。 */
export function postChainEnabled(raw) {
  if (raw === false) return false;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'off' || s === 'false' || s === '0') return false;
  }
  return true;
}

/**
 * 从链里剥掉 loudnorm 段（保留其余滤镜，顺序不变）。
 * 为什么用 split(',') 就够：ffmpeg 滤镜用 ',' 分隔，段内参数用 ':'，本项目没有嵌逗号的写法。
 */
export function stripLoudnorm(chain) {
  const parts = String(chain || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const kept = parts.filter((p) => !/^loudnorm\b/i.test(p));
  return { chain: kept.join(','), removed: kept.length !== parts.length };
}

/**
 * 拼后处理 ffmpeg 参数。纯函数 —— 参数是唯一真相源，测试直接断言。
 * @param {object} [opts]
 * @param {string} [opts.chain]   覆盖默认链（想试验自己的组合时用）
 * @returns {{args: string[], chain: string, strippedLoudnorm: boolean} | null}  null = 没有可用后处理
 */
export function buildPostChainArgs({ chain = DEFAULT_POST_CHAIN } = {}) {
  const raw = String(chain || '').trim();
  if (!raw) return null;
  const { chain: c, removed } = stripLoudnorm(raw);
  if (!c) return null;
  return {
    chain: c,
    strippedLoudnorm: removed,
    // ★ 写盘走 pipe:1（由 Node 落盘），避免本机 ffmpeg 4.2.1 直写 data/voice 报 Permission denied；
    //   24kHz 对齐 NapCat ntsilk_s16le 原生编码率，避免 48k→16k→24k 无谓砍掉 8-12kHz。
    args: ['-y', '-i', '{IN}', '-af', c, '-ar', String(VOICE_SAMPLE_RATE), '-ac', '1', '-sample_fmt', 's16', '-f', 'wav', 'pipe:1'],
  };
}

/**
 * 解析 wav 头，定位 data 段。只认 PCM（fmt=1）16bit —— 后处理输出固定是 s16。
 * @returns {{channels:number, sampleRate:number, bits:number, dataOffset:number, samples:number, seconds:number} | null}
 */
export function readWavInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(off + 10);
      sampleRate = buf.readUInt32LE(off + 12);
      bits = buf.readUInt16LE(off + 22);
    } else if (id === 'data') {
      const dataOffset = off + 8;
      const bytes = Math.min(size, buf.length - dataOffset);
      const samples = Math.floor(bytes / 2);
      return {
        channels,
        sampleRate,
        bits,
        dataOffset,
        samples,
        seconds: sampleRate && channels ? Math.round((samples / channels / sampleRate) * 10) / 10 : 0,
      };
    }
    off += 8 + size + (size % 2);
  }
  return null;
}

/** 采样峰值（线性 0~1）。非 16bit PCM 返回 null（不猜，交给调用方直通）。 */
export function peakOfPcm16(buf) {
  const info = readWavInfo(buf);
  if (!info || info.bits !== 16 || !info.samples) return null;
  let peak = 0;
  for (let i = 0; i < info.samples; i += 1) {
    const v = buf.readInt16LE(info.dataOffset + i * 2);
    const a = v === -32768 ? 32768 : Math.abs(v);
    if (a > peak) peak = a;
  }
  return peak / 32768;
}

/** 线性幅度 → dBFS；0（纯静音）返回 -Infinity。 */
export function toDb(amp) {
  return amp > 0 ? 20 * Math.log10(amp) : -Infinity;
}

/**
 * 把一段 16bit PCM wav 的峰值归一到 targetDb。
 * 只缩不削：按峰值算出的增益直接乘到每个采样上，理论峰值正好落在 targetDb，
 * 所以不会产生削波（不需要 limiter）。
 *
 * @returns {{buffer: Buffer, gainDb: number, peakDbBefore: number, peakDbAfter: number, seconds: number} | null}
 *          不可处理（非 s16 / 静音 / 增益小于 1dB 不值得转码）时返回 null。
 */
export function normalizePcm16(buf, { targetDb = LOUDNESS_TARGET_DB } = {}) {
  const info = readWavInfo(buf);
  if (!info || info.bits !== 16 || !info.samples) return null;
  const peak = peakOfPcm16(buf);
  if (!peak) return null;
  const peakDbBefore = toDb(peak);
  const gainDb = Number(targetDb) - peakDbBefore;
  if (!Number.isFinite(gainDb) || Math.abs(gainDb) < 1) return null;
  // 超过 30dB 的抬升只会把底噪放大，不值得 —— 保留原样，调用方可用 reason 看到。
  if (gainDb > 30) return null;

  const gain = Math.pow(10, gainDb / 20);
  const out = Buffer.from(buf);
  for (let i = 0; i < info.samples; i += 1) {
    const at = info.dataOffset + i * 2;
    const v = buf.readInt16LE(at) * gain;
    const clamped = v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v);
    out.writeInt16LE(clamped, at);
  }
  return {
    buffer: out,
    gainDb: Math.round(gainDb * 10) / 10,
    peakDbBefore: Math.round(peakDbBefore * 10) / 10,
    peakDbAfter: Math.round(toDb(peakOfPcm16(out)) * 10) / 10,
    seconds: info.seconds,
  };
}

/**
 * 纯 JS 确定性首尾轻裁静音（仅裁超长空拍，留 padMs 呼吸边，永不切字头字尾）。
 * 为什么不用 ffmpeg silenceremove：跨版本参数行为不一，纯 JS 在 24k PCM 上 <1ms 且可精确单测。
 */
export function trimSilencePcm16(buf, { thresholdDb = -46, padMs = 35, minTrimMs = 60, minKeepMs = 250 } = {}) {
  const info = readWavInfo(buf);
  if (!info || info.bits !== 16 || info.channels !== 1 || !info.samples || !info.sampleRate) return null;
  const sr = info.sampleRate;
  const thr = Math.pow(10, thresholdDb / 20);
  const win = Math.max(1, Math.round(sr * 0.01)); // 10ms 窗
  const totalFrames = Math.floor(info.samples / win);
  if (totalFrames < 4) return null;

  let first = -1;
  let last = -1;
  for (let f = 0; f < totalFrames; f += 1) {
    let sumSq = 0;
    const base = info.dataOffset + f * win * 2;
    for (let i = 0; i < win; i += 1) {
      const v = buf.readInt16LE(base + i * 2) / 32768;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / win);
    if (rms >= thr) {
      if (first < 0) first = f;
      last = f;
    }
  }
  if (first < 0 || last < first) return null;

  const padSamples = Math.round((sr * padMs) / 1000);
  const minTrimSamples = Math.round((sr * minTrimMs) / 1000);
  const startRaw = Math.max(0, first * win - padSamples);
  const endRaw = Math.min(info.samples, (last + 1) * win + padSamples);
  const start = startRaw >= minTrimSamples ? startRaw : 0;
  const end = (info.samples - endRaw) >= minTrimSamples ? endRaw : info.samples;
  if (start === 0 && end === info.samples) return null;

  const keepSamples = end - start;
  if (keepSamples < Math.round((sr * minKeepMs) / 1000)) return null;

  const dataBytes = keepSamples * 2;
  const out = Buffer.alloc(44 + dataBytes);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sr, 24);
  out.writeUInt32LE(sr * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataBytes, 40);
  buf.copy(out, 44, info.dataOffset + start * 2, info.dataOffset + end * 2);

  // 4ms 微淡入淡出防裁切边沿跳变
  const edge = Math.min(Math.floor(keepSamples / 4), Math.round(sr * 0.004));
  for (let i = 0; i < edge; i += 1) {
    const g = Math.sin((Math.PI / 2) * (i / edge));
    const a = 44 + i * 2;
    const b = 44 + (keepSamples - 1 - i) * 2;
    out.writeInt16LE(Math.round(out.readInt16LE(a) * g), a);
    out.writeInt16LE(Math.round(out.readInt16LE(b) * g), b);
  }
  return {
    buffer: out,
    trimmedHeadMs: Math.round((start / sr) * 1000),
    trimmedTailMs: Math.round(((info.samples - end) / sr) * 1000),
    seconds: Math.round((keepSamples / sr) * 10) / 10,
  };
}

/**
 * 感知响度归一 + 平滑软限幅（纯 JS，替代单点峰值归一）：
 *   1) 按 20ms 窗只统计有声帧（>-45 dBFS）计算真实说话 RMS；
 *   2) 将有声 RMS 对齐到 targetRmsDb（默认 -17.5 dBFS，增益夹在 [-12, +18] dB）；
 *   3) 对超过膝点（kneeDb = -3.0 dBFS）的瞬态尖峰做平滑 tanh 软压缩渐近到 peakLimitDb（-1.5 dBFS），
 *      防止单个爆破音/吸气拉低整条语音 6-10dB，同时绝对无硬削波。
 */
export function normalizeLoudnessPcm16(
  buf,
  { targetRmsDb = RMS_TARGET_DB, peakLimitDb = LOUDNESS_TARGET_DB, kneeDb = -3.0, maxGainDb = 18 } = {}
) {
  const info = readWavInfo(buf);
  if (!info || info.bits !== 16 || !info.samples || !info.sampleRate) return null;
  const win = Math.max(1, Math.round(info.sampleRate * 0.02));
  const activeGate = Math.pow(10, -45 / 20);
  let activeSumSq = 0;
  let activeSamples = 0;
  let peakBefore = 0;

  for (let off = 0; off < info.samples; off += win) {
    const end = Math.min(info.samples, off + win);
    let sq = 0;
    for (let i = off; i < end; i += 1) {
      const v = buf.readInt16LE(info.dataOffset + i * 2) / 32768;
      const a = Math.abs(v);
      if (a > peakBefore) peakBefore = a;
      sq += v * v;
    }
    const n = end - off;
    if (Math.sqrt(sq / n) >= activeGate) {
      activeSumSq += sq;
      activeSamples += n;
    }
  }
  if (!peakBefore || !activeSamples) return null;

  const activeRms = Math.sqrt(activeSumSq / activeSamples);
  const rmsDbBefore = toDb(activeRms);
  const peakDbBefore = toDb(peakBefore);
  const rawGainDb = targetRmsDb - rmsDbBefore;
  if (!Number.isFinite(rawGainDb)) return null;
  const gainDb = Math.max(-12, Math.min(maxGainDb, rawGainDb));
  const gain = Math.pow(10, gainDb / 20);
  const knee = Math.pow(10, kneeDb / 20);
  const ceiling = Math.pow(10, peakLimitDb / 20);
  const headroom = Math.max(1e-4, ceiling - knee);

  // 如果原本已贴近目标响度且峰值没超限，无需改写
  if (Math.abs(gainDb) < 0.8 && peakBefore <= ceiling) return null;

  const out = Buffer.from(buf);
  let peakAfter = 0;
  let limitedSamples = 0;
  let activeSumSqAfter = 0;
  let activeSamplesAfter = 0;
  for (let off = 0; off < info.samples; off += win) {
    const end = Math.min(info.samples, off + win);
    let sqAfter = 0;
    for (let i = off; i < end; i += 1) {
      const at = info.dataOffset + i * 2;
      let x = (buf.readInt16LE(at) / 32768) * gain;
      const ax = Math.abs(x);
      if (ax > knee) {
        limitedSamples += 1;
        const shaped = knee + headroom * Math.tanh((ax - knee) / headroom);
        x = x >= 0 ? shaped : -shaped;
      }
      const a2 = Math.abs(x);
      if (a2 > peakAfter) peakAfter = a2;
      sqAfter += x * x;
      const clamped = Math.max(-32768, Math.min(32767, Math.round(x * 32768)));
      out.writeInt16LE(clamped, at);
    }
    const n = end - off;
    if (Math.sqrt(sqAfter / n) >= activeGate) {
      activeSumSqAfter += sqAfter;
      activeSamplesAfter += n;
    }
  }
  const rmsAfter = activeSamplesAfter ? Math.sqrt(activeSumSqAfter / activeSamplesAfter) : activeRms * gain;
  return {
    buffer: out,
    gainDb: Math.round(gainDb * 10) / 10,
    rmsDbBefore: Math.round(rmsDbBefore * 10) / 10,
    rmsDbAfter: Math.round(toDb(rmsAfter) * 10) / 10,
    peakDbBefore: Math.round(peakDbBefore * 10) / 10,
    peakDbAfter: Math.round(toDb(peakAfter) * 10) / 10,
    limitedSamples,
    seconds: info.seconds,
  };
}

/**
 * 对一段合成好的音频跑后处理链 + 转 QQ 语音条标准（24kHz 单声道 s16），
 * 再做首尾轻裁静音 + 感知 RMS 响度对齐与平滑软限幅（兜底峰值归一）。
 * 失败时原样返回输入 buffer —— 后处理是增益项，不是必要项。
 *
 * @param {Buffer} buffer  合成输出的 wav
 * @param {object} [opts]
 * @param {boolean} [opts.enabled]  总开关（读 config.audio.postChain 的调用方自己传）
 * @param {string}  [opts.chain]    覆盖默认链
 * @returns {Promise<{buffer: Buffer, seconds: number, processed: boolean, reason?: string, gainDb?: number, peakDb?: number, strippedLoudnorm?: boolean}>}
 */
export async function applyPostChain(buffer, { enabled = true, chain = DEFAULT_POST_CHAIN } = {}) {
  if (!enabled || !buffer?.length) {
    return { buffer, seconds: 0, processed: false, reason: enabled ? 'empty' : 'disabled' };
  }
  const spec = buildPostChainArgs({ chain });
  if (!spec) return { buffer, seconds: 0, processed: false, reason: 'no-chain' };

  const path = await import('node:path');
  const fs = await import('node:fs');
  const { DATA_DIR } = await import('./config.js');
  const { resolveFfmpeg, runProcToFile } = await import('./media-tools.js');

  const ff = resolveFfmpeg();
  if (!ff) return { buffer, seconds: 0, processed: false, reason: 'no-ffmpeg' };

  // 同上：临时文件属于用户数据，不属于程序目录
  const tmpIn = path.join(DATA_DIR, 'voice', '_post_in_' + Date.now() + '_' + Math.floor(Math.random() * 1e6) + '.wav');
  const tmpOut = path.join(DATA_DIR, 'voice', '_post_out_' + Date.now() + '_' + Math.floor(Math.random() * 1e6) + '.wav');
  try {
    fs.mkdirSync(path.dirname(tmpIn), { recursive: true });
    fs.writeFileSync(tmpIn, buffer);
    const args = spec.args.map((a) => (a === '{IN}' ? tmpIn : a === '{OUT}' ? 'pipe:1' : a));
    // ★ 必须异步且走管道：
    //   ① 2026-11-04 事故：spawnSync 句柄回收卡死主线程；
    //   ② 2026-11-17/12-08 实测：引擎自带 ffmpeg 4.2.1 直写 data/voice 报 Permission denied，
    //      必须吐 stdout 由 Node 落盘（runProcToFile），否则整条后处理链会静默失败。
    const r = await runProcToFile(ff, args, tmpOut, { timeoutMs: 60000 });
    if (r.code !== 0 || !fs.existsSync(tmpOut)) {
      return { buffer, seconds: 0, processed: false, reason: 'ffmpeg-exit-' + r.code + ': ' + String(r.stderr || '').slice(-120) };
    }
    const out = fs.readFileSync(tmpOut);
    if (out.length <= 44) return { buffer, seconds: 0, processed: false, reason: 'empty-output' };

    const trimmed = trimSilencePcm16(out);
    const baseBuf = trimmed?.buffer || out;
    const info = readWavInfo(baseBuf);
    const norm = normalizeLoudnessPcm16(baseBuf, { targetRmsDb: RMS_TARGET_DB, peakLimitDb: LOUDNESS_TARGET_DB })
      || normalizePcm16(baseBuf, { targetDb: LOUDNESS_TARGET_DB });
    const finalBuf = norm?.buffer || baseBuf;
    const finalSeconds = info?.seconds || Math.round((finalBuf.length - 44) / (VOICE_SAMPLE_RATE * 2) * 10) / 10;

    // 自检：RMS 对齐（-17.5dBFS）下，纯稳态音/低波峰比语音峰值可能在 -14.5dBFS 左右；
    // 只有峰值低到 -24dBFS 以下才说明处理异常/几乎纯静音，此时退回原始 buffer。
    const finalPeakDb = toDb(peakOfPcm16(finalBuf) || 0);
    if (!(finalPeakDb > -24)) {
      return {
        buffer,
        seconds: 0,
        processed: false,
        reason: 'too-quiet-after-chain(' + (Number.isFinite(finalPeakDb) ? finalPeakDb.toFixed(1) : '-inf') + 'dB)',
        strippedLoudnorm: spec.strippedLoudnorm,
      };
    }

    return {
      buffer: finalBuf,
      seconds: finalSeconds,
      processed: true,
      gainDb: norm?.gainDb || 0,
      peakDb: norm?.peakDbAfter ?? Math.round(finalPeakDb * 10) / 10,
      strippedLoudnorm: spec.strippedLoudnorm,
    };
  } catch (e) {
    return { buffer, seconds: 0, processed: false, reason: String(e?.message ?? e).slice(0, 120) };
  } finally {
    try { fs.unlinkSync(tmpIn); } catch {}
    try { fs.unlinkSync(tmpOut); } catch {}
  }
}
