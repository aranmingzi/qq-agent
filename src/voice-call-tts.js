// 通话链路的「嘴」：正文走 GPT-SoVITS 角色本音，垫话/接话词走千问。
//
// ── 为什么分两条路（实测数据，见 docs/语音人味-聊天参考音频落地-2026-11-08.md）──
// 同一批通话常用句（7/18/15 字）分别用两条链路合成，按「离真人口语分布多远（dist，
// 越小越像人）」量：
//     GSV  + 聊天参考   平均 dist 0.311（各句 0.519 / 0.275 / 0.140）
//     千问 TTS          平均 dist 0.808（各句 1.232 / 0.508 / 0.684）
// 差在 f0_std：千问是 12.10 / 6.55 / 9.14（真人 3.24）—— 语调起伏大得离谱，
// 听着就是"在念稿"。GSV 是 1.71 / 2.74 / 2.63，贴着真人。
//
// 但延迟反过来：
//     7 字   GSV 5736ms（含权重加载）  千问  965ms
//     18 字  GSV 1751ms               千问 1077ms
//     15 字  GSV 1963ms               千问 1273ms
// 垫话/接话词要的是"立刻出声"（它存在的意义就是填沉默），用 GSV 反而更糟：
// 用户等 2 秒才听到一声"嗯"，那声"嗯"已经没有意义了。所以：
//   · 正文（一句一句的回复）→ GSV，慢一点但像人
//   · 垫话/接话词（嗯/在呢/我想想）→ 千问，快，而且这些词本来就不承载音色辨识度
//
// ── 为什么必须能回落 ──────────────────────────────────────────────
// GSV 是本地 GPU 服务，4GB 卡上随时可能因为别的东西抢显存而挂。通话里"没声音"
// 比"声音差一点"严重得多，所以每次合成失败/超时都静默落到千问，并把原因记进日志。
import { gsvSpeak, ensureGsvService, gsvHealth } from './gpt-sovits.js';
import { getConfig } from './config.js';

/** 通话里一句话最多等 GSV 多久（超过就回落千问）。 */
const DEFAULT_TIMEOUT_MS = 15000;

/**
 * `[soft]` 这类语气标签 → GSV 情绪档。
 *
 * 为什么不用 gsvSpeak 的 style 参数：它是拿正则去猜中文描述的（找"难过/生气/开心"
 * 这些词），而 TONE_INSTRUCTIONS 里写的是"语气轻柔、音量偏低，像在耳边说话"，
 * 一个关键词都不命中，等于没传。直接映射到 emotions 里真实存在的档位更确定。
 * 映射不存在的档位（比如某角色没有"难过"）由 gsvSpeak 自己回落到台词参考。
 */
const TONE_TO_GSV = Object.freeze({
  soft: '中立',
  warm: '开心',
  excited: '开心',
  serious: '中立',
  sigh: '难过',
  whisper: '中立'
});

function gsvTimeout() {
  const n = Number(getConfig()?.voice?.gsvTimeoutMs);
  return Number.isFinite(n) && n > 0 ? Math.max(2000, n) : DEFAULT_TIMEOUT_MS;
}

/** 当前通话该用哪个音色（跟「设置 → 语音音色」一致）。 */
export function callVoiceKey() {
  const cfg = getConfig();
  return String(cfg?.audio?.gsvVoice || 'hutao').trim().toLowerCase() || 'hutao';
}

/**
 * 正文合成：GSV 优先，失败/超时回落千问。
 * @param {{text:string, tone?:string|null, instruction?:string|null, log?:(m:string)=>void}} args
 * @returns {Promise<Buffer>}
 */
export async function synthesizeCall({ text, tone = null, instruction = null, log = () => {} }) {
  const body = String(text ?? '').trim();
  if (!body) return Buffer.alloc(0);

  const cfg = getConfig();
  if (cfg?.voice?.gsvTts !== false) {
    const tag = TONE_TO_GSV[String(tone ?? '').toLowerCase()] || '';
    try {
      const out = await gsvSpeak(body, {
        voice: callVoiceKey(),
        style: tone || '',
        plan: tag ? { enabled: true, gsv: tag } : null,
        timeoutMs: gsvTimeout()
      });
      if (out?.buffer?.length) return out.buffer;
      log(`[语音] 角色本音返回空音频（${body.slice(0, 12)}…），回落千问`);
    } catch (error) {
      // 只记一行：通话里每句都失败会把日志刷满，反而看不到真正的原因。
      log(`[语音] 角色本音合成失败，回落千问：${String(error?.message ?? error).slice(0, 100)}`);
    }
  }

  const { synthesizeSpeech } = await import('./qwen-audio.js');
  const result = await synthesizeSpeech({ text: body, instruction: instruction ?? undefined });
  return result?.buffer ?? Buffer.alloc(0);
}

/**
 * 垫话/接话词合成：直接用千问，不碰 GSV。
 *
 * 这一条不跟着 gsvTts 开关走 —— 它不是因为"GSV 不好"才不用，而是因为
 * 几百毫秒的短音用 GSV 要 1~2 秒，来不及。关掉 gsvTts 只影响正文。
 */
export async function synthesizeClip({ text, instruction = null }) {
  const body = String(text ?? '').trim();
  if (!body) return Buffer.alloc(0);
  const { synthesizeSpeech } = await import('./qwen-audio.js');
  const result = await synthesizeSpeech({ text: body, instruction: instruction ?? undefined });
  return result?.buffer ?? Buffer.alloc(0);
}

/**
 * 通话开始前预热：把 GSV 服务拉起来，并跑一次真合成。
 *
 * 为什么不能只 ensureGsvService：服务"健康"≠"这个音色的权重已加载"。
 * 第一次 gsvSpeak 要 set_gpt_weights + set_sovits_weights（v4 权重约 15~20 秒），
 * 如果不预热，用户接通后说的第一句话就要等这么久 —— 现象是"电话接通了但它不说话"。
 * 预热用一句很短的话（"在呢"），代价小，把权重加载摊到用户还在说话的时候。
 *
 * 全程不抛：预热失败不该让通话连不上，正文合成时会再试一次并回落千问。
 */
export async function warmupCallVoice({ log = () => {} } = {}) {
  const cfg = getConfig();
  if (cfg?.voice?.gsvTts === false) return { ok: false, reason: 'gsvTts=false' };
  try {
    const svc = await ensureGsvService({ log });
    if (!svc?.ok) {
      log(`[语音] 通话前预热跳过：${svc?.reason || '角色本音服务不可用'}`);
      return { ok: false, reason: svc?.reason || 'service-unavailable' };
    }
    const t0 = Date.now();
    const out = await gsvSpeak('在呢', { voice: callVoiceKey(), timeoutMs: 120000 });
    const ms = Date.now() - t0;
    log(`[语音] 通话前预热完成：${callVoiceKey()} ${ms}ms（${out?.buffer?.length ?? 0} 字节）`);
    return { ok: !!out?.buffer?.length, ms };
  } catch (error) {
    const reason = String(error?.message ?? error).slice(0, 120);
    log(`[语音] 通话前预热失败（不影响通话，正文会回落千问）：${reason}`);
    return { ok: false, reason };
  }
}

/** GSV 现在能不能用（给状态接口显示，别让用户猜为什么声音变了）。 */
export async function gsvCallReady() {
  const cfg = getConfig();
  if (cfg?.voice?.gsvTts === false) return { ready: false, reason: 'gsvTts=false' };
  const h = await gsvHealth(1500);
  return { ready: !!h?.ok, reason: h?.ok ? '' : (h?.reason || 'not-running') };
}

/**
 * 状态接口用：报告通话**实际**会用哪个引擎说话。
 *
 * 为什么不直接回配置项：GSV 是本地 GPU 服务，随时可能因为显存被抢而挂掉，
 * 那时正文会静默回落千问 —— 声音变了但配置没变。用户只会觉得"音色设置坏了"。
 * 这里把"配置想要什么 / 现在实际是什么 / 为什么不一样"三件事一次说清。
 *
 * @param {object} [vcfg] config.voice（不传就自己读）
 * @returns {Promise<{want:string, actual:string, voice:string, gsv:{ready:boolean, reason:string}, note:string}>}
 */
export async function callTtsEngine(vcfg = null) {
  const cfg = getConfig();
  const v = vcfg || cfg?.voice || {};
  const want = v.gsvTts === false ? 'qwen' : 'gpt-sovits';
  const key = callVoiceKey();

  // 配置就说要走千问 → 不用探活，结论已经确定。
  if (want === 'qwen') {
    return {
      want,
      actual: 'qwen',
      voice: key,
      gsv: { ready: false, reason: 'gsvTts=false' },
      note: '正文和垫话都走千问 TTS（config.voice.gsvTts=false）'
    };
  }

  const gsv = await gsvCallReady();
  if (gsv.ready) {
    return {
      want,
      actual: 'gpt-sovits',
      voice: key,
      gsv,
      note: `正文走角色本音（${key}），垫话/接话词走千问`
    };
  }
  return {
    want,
    actual: 'qwen',
    voice: key,
    gsv,
    note: `角色本音没在跑（${gsv.reason}），正文暂时回落千问；垫话本来就走千问`
  };
}
