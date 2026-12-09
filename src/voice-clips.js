// 通话里"嗯""在呢""我想想"这类短音。
//
// ── 一个是 backchannel（P2），一个是垫话（P0）──────────────────────
// · backchannel：用户说了一半停住（VAD 判"没说完"），我们回一声"嗯"，
//   表示"我在听，你接着讲"。不占回合、不进上下文、不打断人。
//   Pipecat 的 pipecat-backchannel 就是这么干的：预录、缓存、限频。
// · 垫话：模型这次想得久（>1s），先出一声"嗯…我想想"，把沉默填上。
//   注意这是"延迟垫话"，不是"抢话"，一次通话里不能多。
//
// 两者共用一份缓存：同一句话合成一次就够了。TTS 不便宜，而且重复合成
// 会让声音前后不一致（同一个人同一句话两次音色不同，人耳一下就能听出来）。
/** 默认接话词。短、含糊、不表意 —— 表意的词会变成插嘴。 */
export const DEFAULT_BACKCHANNELS = ['嗯', '嗯嗯', '在呢'];

/** 默认垫话。第一句要短，别让用户等一句完整的话。 */
export const DEFAULT_FILLERS = ['嗯…', '我想想'];

export const BACKCHANNEL_INSTRUCTION = '语气轻松自然，像在电话里应一声';
export const FILLER_INSTRUCTION = '语气温和，稍微拖长一点，像在思考';

/**
 * @param {object} args
 * @param {(args:{text:string,instruction?:string|null}) => Promise<Buffer>} args.synthesize
 * @param {(buffer: Buffer) => void} args.sendAudio
 * @param {number} [args.cooldownMs=2500]   同一句话两次之间至少隔多久
 * @param {number} [args.probability=0.8]   真的说出来的概率（不要每次都"嗯"）
 * @param {() => number} [args.random]
 * @param {() => number} [args.now]
 */
export function createClipBank({
  synthesize,
  sendAudio,
  cooldownMs = 2500,
  probability = 0.8,
  random = Math.random,
  now = Date.now,
  log = () => {}
} = {}) {
  /** @type {Map<string, Buffer>} */
  const cache = new Map();
  /** @type {Map<string, number>} */
  const lastAt = new Map();
  let inflight = null;
  let spoken = 0;

  async function synth(text, instruction) {
    const buf = await synthesize({ text, instruction });
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? []);
    if (b.length) cache.set(text, b);
    return b;
  }

  /** 预合成（只进缓存，不发声）。通话开始 / 第一次用时调一次。 */
  async function warm(text, instruction = BACKCHANNEL_INSTRUCTION) {
    if (!text || cache.has(text)) return false;
    if (inflight) { try { await inflight; } catch { /* 别人失败不影响我 */ } }
    if (cache.has(text)) return true;
    inflight = synth(text, instruction).catch((error) => {
      log(`[语音] 预合成"${text}"失败：${error?.message ?? error}`);
      return null;
    });
    const buf = await inflight;
    inflight = null;
    return !!buf?.length;
  }

  /**
   * 说一声短音。
   * @param {string} text
   * @param {{gate?: boolean, instruction?: string|null, ignoreCooldown?: boolean}} [options]
   *   gate=true 时按概率与冷却决定说不说（backchannel 用）；
   *   gate=false 是"必须说"（垫话：沉默比出声更糟）。
   */
  async function say(text, { gate = true, instruction = null, ignoreCooldown = false } = {}) {
    const phrase = String(text ?? '').trim();
    if (!phrase) return false;
    const t = now();
    if (gate || !ignoreCooldown) {
      // 没说过的话不看冷却：lastAt 缺省值不能当"刚刚说过"
      const last = lastAt.get(phrase);
      if (typeof last === 'number' && t - last < cooldownMs) return false;
    }
    if (gate && random() > probability) return false;

    let buf = cache.get(phrase);
    if (!buf) {
      try {
        buf = await synth(phrase, instruction ?? (gate ? BACKCHANNEL_INSTRUCTION : FILLER_INSTRUCTION));
      } catch (error) {
        log(`[语音] 合成"${phrase}"失败：${error?.message ?? error}`);
        return false;
      }
    }
    if (!buf?.length) return false;

    lastAt.set(phrase, now());
    sendAudio(buf);
    spoken += 1;
    return true;
  }

  /** 从列表里挑一个说（backchannel 常用）。 */
  async function sayAny(list, options = {}) {
    const arr = Array.isArray(list) ? list.filter(Boolean) : [];
    if (!arr.length) return false;
    return say(arr[Math.floor(random() * arr.length) % arr.length], options);
  }

  return {
    warm,
    say,
    sayAny,
    has: (text) => cache.has(text),
    get size() { return cache.size; },
    get spoken() { return spoken; },
    clear() { cache.clear(); lastAt.clear(); }
  };
}

/** 从几句里挑一句当垫话（导出给网关用，测试里可复现）。 */
export function pickPhrase(list, random = Math.random) {
  const arr = Array.isArray(list) ? list.filter(Boolean) : [];
  if (!arr.length) return '';
  return arr[Math.min(arr.length - 1, Math.floor(random() * arr.length))];
}