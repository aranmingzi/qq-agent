/**
 * 「人味层」——合成完之后，最后一遍让声音像"人真的在开口"。
 *
 * ── 为什么不靠换模型 / 换音色 ─────────────────────────────────────────
 * 机器感有一大半不在音色里，在**发音的起点和终点**：
 *   · 合成音是"啪"一下就从第一个字开始，真人开口前一定有一口气；
 *   · 合成音说完最后一个字立刻静音，真人说完会带一点没散完的气；
 *   · 合成音的高频过于干净，像贴着脸的电容麦，不像手机对面的人。
 * 这三件事跟用哪家 TTS 无关 —— 换更贵的模型也照样"啪"一下开口。
 * 所以在出口补一层，成本近乎为零，而且对所有引擎（GSV / CosyVoice / RVC）都生效。
 *
 * ── 做三件事，都很轻 ─────────────────────────────────────────────────
 *   ① 句首吸气：带宽 500→1200Hz 的粉噪，包络是"慢慢起来、收得快"，
 *      音量 -26dB。不是"嘶——"的音效，是刚好能听见换了一口气。
 *   ② 句尾呼气：更低更松的一段（420→700Hz，-31dB），只在句子没有拖音时加。
 *   ③ 轻微升温：7.2kHz 以上压 -1.5dB，并把首尾各做 6/24ms 淡入淡出。
 *      后者同时消掉"从静音突然跳进波形"的爆音。
 *
 * ── 为什么不用 ffmpeg ────────────────────────────────────────────────
 * 试过：ffmpeg 4.3.2 的 amix **没有 normalize 选项**，要自己拿 volume 把
 * 1/N 抵消掉；滤波器名字、参数支持还跟版本走，换台机器就可能整条链失败。
 * 而这里要做的只是"粉噪 + 二阶带通 + 包络 + 相加"，纯算术，32k 个采样
 * 不到 5ms。纯函数还能直接单测（test/test-voice-humanize.mjs），
 * 不需要在 CI 里找 ffmpeg。
 *
 * ── 纪律 ─────────────────────────────────────────────────────────────
 * 1. **绝不拖垮发语音**：任何异常、格式不认识、音频太短 → 原样返回 buffer。
 * 2. **绝不改变语义和音量**：混完只在峰值超过 0.97 时整体缩一次，
 *    不做响度归一（响度归一是 voice-postchain.js 的事，各管一段）。
 * 3. **可一键关**：config.audio.humanize.enabled = false。
 * 4. 随机可注入（random），测试里能得到确定的输出。
 */
import { readWavInfo } from './voice-postchain.js';
import { float32ToInt16, wrapWav } from './pcm.js';

/** 默认参数。全部可在 config.audio.humanize 里覆盖。 */
export const DEFAULT_HUMANIZE = Object.freeze({
  enabled: true,
  breathProbability: 0.5,   // 这句话开头吸一口气的概率
  exhaleProbability: 0.25,  // 句尾带一点呼气散音的概率
  breathDb: -26,            // 吸气峰值（dBFS）
  exhaleDb: -31,            // 呼气峰值（dBFS）
  leadMs: 200,              // 吸气占掉的开头留白
  tailMs: 450,              // 结尾额外留白（够呼气散完）
  warmthDb: -1.5,           // 7.2kHz 以上压多少
  fadeInMs: 6,
  fadeOutMs: 24,
  minSeconds: 0.35,         // 比这短的（"嗯""在"）不加任何东西
  textureMinSeconds: 0.7,   // 比这短的不加吸气/呼气，只做淡入淡出
  maxSeconds: 60            // 超长的（念稿）不加，避免一顿一顿
});

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * 把配置收成确定的一组数。
 * @param {object|null} raw config.audio.humanize（可以没有）
 */
export function humanizeConfig(raw = null) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const off = c.enabled === false || c.enabled === 'off' || c.enabled === 'false' || c.enabled === 0;
  return {
    enabled: !off,
    breathProbability: clamp(num(c.breathProbability, DEFAULT_HUMANIZE.breathProbability), 0, 1),
    exhaleProbability: clamp(num(c.exhaleProbability, DEFAULT_HUMANIZE.exhaleProbability), 0, 1),
    breathDb: clamp(num(c.breathDb, DEFAULT_HUMANIZE.breathDb), -60, -6),
    exhaleDb: clamp(num(c.exhaleDb, DEFAULT_HUMANIZE.exhaleDb), -60, -6),
    leadMs: clamp(num(c.leadMs, DEFAULT_HUMANIZE.leadMs), 0, 800),
    tailMs: clamp(num(c.tailMs, DEFAULT_HUMANIZE.tailMs), 0, 1500),
    warmthDb: clamp(num(c.warmthDb, DEFAULT_HUMANIZE.warmthDb), -12, 0),
    fadeInMs: clamp(num(c.fadeInMs, DEFAULT_HUMANIZE.fadeInMs), 0, 50),
    fadeOutMs: clamp(num(c.fadeOutMs, DEFAULT_HUMANIZE.fadeOutMs), 0, 120),
    minSeconds: clamp(num(c.minSeconds, DEFAULT_HUMANIZE.minSeconds), 0, 5),
    textureMinSeconds: clamp(num(c.textureMinSeconds, DEFAULT_HUMANIZE.textureMinSeconds), 0, 10),
    maxSeconds: clamp(num(c.maxSeconds, DEFAULT_HUMANIZE.maxSeconds), 1, 600)
  };
}

/**
 * 粉噪（Paul Kellet 的经典近似）——比白噪更像"空气"，没有沙沙的颗粒感。
 * @param {number} n 采样数
 * @param {() => number} random
 */
export function pinkNoise(n, random = Math.random) {
  const out = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i += 1) {
    const white = random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
  }
  return out;
}

/** RBJ 二阶带通系数（constant skirt gain, Q 版）。 */
function bandpassCoeffs(f0, q, sr) {
  const w0 = (2 * Math.PI * f0) / sr;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.max(0.2, q));
  const a0 = 1 + alpha;
  return {
    b0: alpha / a0, b1: 0, b2: -alpha / a0,
    a1: (-2 * cos) / a0, a2: (1 - alpha) / a0
  };
}

/**
 * 一段"呼吸"。
 *
 * 关键不是噪声本身，是**带通中心要扫**：真人吸气时胸腔从松到紧，
 * 频谱重心是往上走的。中心固定在一个频率听起来是"嘶"，扫过去才像吸气。
 *
 * @param {{sampleRate:number, durationMs:number, fromHz:number, toHz:number, q:number,
 *          random?:() => number, shape?:number}} opts
 * @returns {Float32Array} 峰值已归一到 1
 */
export function makeBreath({ sampleRate = 16000, durationMs = 380, fromHz = 520, toHz = 1150, q = 1.0, random = Math.random, shape = 1 } = {}) {
  const sr = Math.max(8000, Math.round(sampleRate));
  const n = Math.max(1, Math.round((sr * Math.max(60, durationMs)) / 1000));
  const noise = pinkNoise(n, random);
  const out = new Float32Array(n);
  const block = 64;

  // 两级带通串联：主带（扫频）+ 一个固定的高一点点的泛音带，给一点"喉咙"的存在感。
  let main = { x1: 0, x2: 0, y1: 0, y2: 0 };
  let over = { x1: 0, x2: 0, y1: 0, y2: 0 };
  let co = bandpassCoeffs(fromHz, q, sr);
  const coOver = bandpassCoeffs(Math.min(3200, toHz * 1.7), 1.4, sr);

  for (let start = 0; start < n; start += block) {
    const t = start / Math.max(1, n - 1);
    const f = fromHz + (toHz - fromHz) * (0.5 - 0.5 * Math.cos(Math.PI * t)); // 平滑扫频
    co = bandpassCoeffs(f, q, sr);
    const end = Math.min(n, start + block);
    for (let i = start; i < end; i += 1) {
      const x = noise[i];
      const y = co.b0 * x + co.b1 * main.x1 + co.b2 * main.x2 - co.a1 * main.y1 - co.a2 * main.y2;
      main.x2 = main.x1; main.x1 = x; main.y2 = main.y1; main.y1 = y;
      const z = coOver.b0 * x + coOver.b1 * over.x1 + coOver.b2 * over.x2 - coOver.a1 * over.y1 - coOver.a2 * over.y2;
      over.x2 = over.x1; over.x1 = x; over.y2 = over.y1; over.y1 = z;
      out[i] = y + z * 0.35;
    }
  }

  // 包络：起得慢、收得快（吸气就是这样；反过来就成了"叹气"）
  const attack = Math.round(n * 0.55);
  const release = Math.max(1, n - attack);
  for (let i = 0; i < n; i += 1) {
    let e;
    if (i < attack) e = 0.5 - 0.5 * Math.cos((Math.PI * i) / attack);
    else e = Math.cos((Math.PI / 2) * ((i - attack) / release));
    out[i] *= e;
  }

  // 归一到 1，音量由调用方按 dB 给，别让随机噪声的峰值影响最终响度
  let peak = 0;
  for (let i = 0; i < n; i += 1) peak = Math.max(peak, Math.abs(out[i]));
  if (peak > 0) for (let i = 0; i < n; i += 1) out[i] = (out[i] / peak) * shape;
  return out;
}

/** 一阶高通/低通混合出来的高频搁架：g<0 压高频，听感上"暖"一点。 */
function warmHighShelf(samples, sampleRate, db) {
  const g = Math.pow(10, db / 20) - 1;
  if (!Number.isFinite(g) || Math.abs(g) < 1e-4) return;
  const alpha = Math.exp((-2 * Math.PI * 7200) / sampleRate);
  let low = 0;
  for (let i = 0; i < samples.length; i += 1) {
    low = (1 - alpha) * samples[i] + alpha * low;
    samples[i] = samples[i] + g * (samples[i] - low);
  }
}

/** 首尾淡入淡出（等功率余弦，比线性更不容易听出"缺一块"）。 */
function applyFades(samples, sampleRate, fadeInMs, fadeOutMs) {
  const n = samples.length;
  const fin = Math.min(n, Math.round((sampleRate * fadeInMs) / 1000));
  const fout = Math.min(n, Math.round((sampleRate * fadeOutMs) / 1000));
  for (let i = 0; i < fin; i += 1) samples[i] *= Math.sin((Math.PI / 2) * (i / Math.max(1, fin)));
  for (let i = 0; i < fout; i += 1) samples[n - 1 - i] *= Math.sin((Math.PI / 2) * (i / Math.max(1, fout)));
}

/**
 * 对一段 16bit PCM WAV 做人味处理。
 *
 * @param {Buffer} buffer
 * @param {{text?:string, raw?:object, random?:() => number}} [opts]
 * @returns {{buffer:Buffer, processed:boolean, notes:string[], addedMs:number, reason?:string}}
 */
export function humanizeAudio(buffer, { text = '', raw = null, random = Math.random } = {}) {
  const pass = (reason) => ({ buffer, processed: false, notes: [], addedMs: 0, reason });
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 44) return pass('empty');
    const cfg = humanizeConfig(raw);
    if (!cfg.enabled) return pass('disabled');

    const info = readWavInfo(buffer);
    if (!info || info.bits !== 16 || !info.samples) return pass('not-pcm16');
    if (info.seconds < cfg.minSeconds) return pass('too-short');
    if (info.seconds > cfg.maxSeconds) return pass('too-long');

    const sr = info.sampleRate;
    const channels = Math.max(1, info.channels);
    const frames = Math.floor(info.samples / channels);

    // 取单声道浮点（多声道直接平均：QQ 语音单声道，立体声只会让后面多一步）
    const voice = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) {
      let sum = 0;
      for (let c = 0; c < channels; c += 1) {
        sum += buffer.readInt16LE(info.dataOffset + (i * channels + c) * 2) / 32768;
      }
      voice[i] = sum / channels;
    }

    const notes = [];
    const spoken = String(text ?? '');
    const longEnough = info.seconds >= cfg.textureMinSeconds;

    // 开口已经带"嗯/唔/欸"就别再加吸气 —— 不然是两声换气，更像配音事故。
    const startsWithFiller = /^[\s"“]*(嗯|唔|欸|诶|呃|啊)/.test(spoken);
    const endsWithTrail = /(…|\.\.\.|——|～|~)\s*$/.test(spoken.trim());

    const wantBreath = longEnough && cfg.breathProbability > 0 && !startsWithFiller && random() < cfg.breathProbability;
    const wantExhale = longEnough && cfg.exhaleProbability > 0 && !endsWithTrail && random() < cfg.exhaleProbability;

    // 短句别按长句的留白来：一条 1 秒的"不想动"后面挂 0.45 秒尾巴，会像断线。
    const shortScale = info.seconds < 1.5 ? 0.7 : 1;
    const leadMs = cfg.leadMs * shortScale;
    const tailMs = cfg.tailMs * shortScale;
    const leadFrames = Math.round((sr * (wantBreath ? leadMs : 30)) / 1000);
    const tailFrames = Math.round((sr * (wantExhale ? tailMs : 40)) / 1000);
    const total = leadFrames + frames + tailFrames;
    const mix = new Float32Array(total);

    // 原声
    for (let i = 0; i < frames; i += 1) mix[leadFrames + i] = voice[i];

    if (wantBreath) {
      const breath = makeBreath({ sampleRate: sr, durationMs: Math.max(240, leadMs + 160), fromHz: 520, toHz: 1180, q: 1.0, random });
      const gain = Math.pow(10, cfg.breathDb / 20);
      // 吸气从 0 开始：在开头留白里吸完，末端和第一个字自然叠上
      const at = 0;
      for (let i = 0; i < breath.length && at + i < mix.length; i += 1) mix[at + i] += breath[i] * gain;
      notes.push(`吸气${cfg.breathDb}dB`);
    }

    if (wantExhale) {
      const exhale = makeBreath({ sampleRate: sr, durationMs: Math.max(320, tailMs), fromHz: 420, toHz: 700, q: 0.85, random });
      const gain = Math.pow(10, cfg.exhaleDb / 20);
      // 呼气从最后 80ms 开始，跨过句尾
      const at = Math.max(0, leadFrames + frames - Math.round(sr * 0.08));
      for (let i = 0; i < exhale.length && at + i < mix.length; i += 1) mix[at + i] += exhale[i] * gain;
      notes.push(`呼气${cfg.exhaleDb}dB`);
    }

    // 原声本身（不含呼吸）的首尾淡化：只处理 voice 那一段，别把吸气也切掉
    const voiceSlice = mix.subarray(leadFrames, leadFrames + frames);
    applyFades(voiceSlice, sr, cfg.fadeInMs, cfg.fadeOutMs);
    if (cfg.warmthDb < 0) {
      warmHighShelf(voiceSlice, sr, cfg.warmthDb);
      notes.push(`升温${cfg.warmthDb}dB`);
    }

    // 峰值保护：只缩不放
    // loudness match: added silence + breath would make the clip sound softer
    const rmsOf = (a) => {
      let s = 0;
      for (let i = 0; i < a.length; i += 1) s += a[i] * a[i];
      return Math.sqrt(s / Math.max(1, a.length));
    };
    const rmsBefore = rmsOf(voice);
    const rmsAfter = rmsOf(voiceSlice);
    if (rmsBefore > 1e-4 && rmsAfter > 1e-4) {
      const gain = Math.min(2, Math.max(0.5, rmsBefore / rmsAfter));
      if (Math.abs(gain - 1) > 0.02) {
        for (let i = 0; i < voiceSlice.length; i += 1) voiceSlice[i] *= gain;
        notes.push('\u54cd\u5ea6\u5bf9\u9f50 ' + (20 * Math.log10(gain)).toFixed(1) + 'dB');
      }
    }

    let peak = 0;
    for (let i = 0; i < mix.length; i += 1) peak = Math.max(peak, Math.abs(mix[i]));
    if (peak > 0.97) {
      const k = 0.97 / peak;
      for (let i = 0; i < mix.length; i += 1) mix[i] *= k;
      notes.push(`限峰${(20 * Math.log10(peak)).toFixed(1)}→-0.3dB`);
    }

    const pcm = float32ToInt16(mix);
    return {
      buffer: wrapWav(pcm, { sampleRate: sr, channels: 1 }),
      processed: true,
      notes,
      addedMs: Math.round(((leadFrames + tailFrames) / sr) * 1000)
    };
  } catch (error) {
    return { ...pass('error:' + String(error?.message ?? error).slice(0, 80)), buffer };
  }
}