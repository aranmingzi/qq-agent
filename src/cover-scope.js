// 翻唱规格：这一首是「短版（发语音条）」还是「整首（发文件）」，由这里一次性定死。
//
// 为什么单独抽一个模块：翻唱有 4 条入口（sing_cover、sing_lyrics 的三条转翻唱分支），
// 每条都在自己拼 dur / full。以前默认一律 60 秒，于是：
//   · 群友说「唱两句」→ 60 秒 → QQ 单条语音上限 60 秒 → 卡在边界上，容易变成 55+5 两条；
//   · 群友说「整首」→ 还是 60 秒，压根没有「整首」这个说法，模型只能猜一个数字。
// 现在口径写在一处：
//   短版 = 60 秒（默认值；一条语音条装得下，点开就听）
//   整首 = 原曲全长（ffprobe 量出来），成品走音频文件（>3 分钟语音条本来就装不下）
//
// 2026-11-19 改：默认从 45 秒回到 60 秒（用户口径：「默认翻唱 60 秒，
// 说完整版之类的才完整翻唱」）。60 秒正好贴着 QQ 单条语音上限，所以交付侧的
// MAX_VOICE_SEC 也一起提到 60，并且留了「单条发不出去 → 均匀切两条」的兜底，
// 不会因为贴着上限就整单失败。
//
// 交付形态仍由 song-deliver.js 的 deliverSing 最终决定（它才是知道 60/165 秒阈值的人），
// 这里只负责把 dur 和「必须要文件」的意图说清楚。

import { probeMedia } from './media-tools.js';

/** 短版时长：60 秒（QQ 语音条上限 60 秒，正好一条发完）。 */
export const SHORT_SEC = 60;

/** 整首的上限：8 分钟。再长就不是「唱首歌」而是「翻唱专辑」了，耗时按秒数线性涨。 */
export const WHOLE_MAX_SEC = 480;

/** 探不到原曲时长时的兜底（大多数流行歌 3~4 分钟）。 */
export const WHOLE_FALLBACK_SEC = 240;

/** 低于这个长度不算一首歌（片段/音效），夹住避免 dur=1 这种空转。 */
export const MIN_SEC = 10;

function clamp(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n)) return 0;
  return Math.max(MIN_SEC, Math.min(WHOLE_MAX_SEC, n));
}

// 「整首」在口语里的说法。模型经常只传 full 或者干脆两个都不传，
// 于是群友说「完整版」听到的还是 60 秒 —— 这里直接从触发消息的原文里兜一层。
const WHOLE_WORDS = /(完整版|完整|整首|整曲|全曲|全首|整段|从头到尾|从头唱到尾|唱完|别只唱一段|不要只唱一段|全部唱)/;
// 否定式先挡掉：「不用整首」「别唱完整版」「没必要完整」= 他其实只要一小段。
// 还有「这段不完整」——「不完整」是在挑毛病，不是点整首，别被「完整」两个字骗了。
const WHOLE_NEG = /(不用|不要|别|没必要|不想)[^。！？!?\n]{0,6}(整首|完整|全曲|从头到尾|整段)|(不|没)(完整|全曲|整首)/;

/**
 * 从群友的原话里判断「他是不是要整首」。
 *
 * 依据是**人话**而不是参数名：模型只有一半的几率记得传 whole=true，
 * 而群友的「完整版/整首」是明确的意图。两个来源取并集（模型传了就听模型）。
 *
 * @param {string} text 触发这一轮的消息原文（ctx.session.triggerText）
 * @returns {boolean}
 */
export function askedWhole(text = '') {
  const t = String(text || '').trim();
  if (!t) return false;
  if (WHOLE_NEG.test(t)) return false;
  return WHOLE_WORDS.test(t);
}

/**
 * 同步决策（不需要量原曲时用）：把 dur / whole / full 归一成一份规格。
 *
 * @param {{dur?:number|string, whole?:boolean, full?:boolean}} [opts]
 * @returns {{scope:'short'|'clip'|'whole', dur:number, full:boolean|undefined}}
 *   dur=0 且 scope='whole' 表示「整首但还不知道原曲多长」，交给 resolveCoverScope 去量。
 */
export function planCoverScope({ dur, whole, full } = {}) {
  const wantFull = full === true ? true : (full === false ? false : undefined);
  if (whole === true) return { scope: 'whole', dur: 0, full: true };

  const n = Number(dur);
  if (Number.isFinite(n) && n > 0) {
    const sec = clamp(n);
    return { scope: sec <= SHORT_SEC ? 'short' : 'clip', dur: sec, full: wantFull };
  }

  // ★ full=true 但没有 dur：当成「整首」。
  //
  // 2026-11-14 群里实测：用户说「唱完整版」，模型传了 {"full":true}（没传 whole、没传 dur）。
  // 旧逻辑只把 full 理解成「用什么形式发」（文件 vs 语音条），时长照旧走默认 ——
  // 于是"完整版"= 默认长度的音频文件。用户听到的就是"我让她唱完整版，结果只唱了一小段"。
  //
  // 这里的判断依据是**人话**而不是参数名：「完整版 / 整首 / 全曲」在口语里就是同一个意思，
  // 而 full 这个词本身既可能指"完整"也可能指"文件"。没法从字面区分，就看有没有指定时长：
  //   · 给了 dur   → 尊重 dur（他说"发我 60 秒的文件"）
  //   · 没给 dur   → 他要的是"完整的那个"，不是"60 秒的文件"
  // 真只想发固定时长文件的场景，调用方会带上 dur，仍然走 clip/short 分支。
  if (wantFull === true) return { scope: 'whole', dur: 0, full: true };

  // 什么都没说 → 默认短版 60 秒，一条语音条。
  return { scope: 'short', dur: SHORT_SEC, full: wantFull };
}

/**
 * 完整决策：整首时用 ffprobe 量原曲全长（链接早已在 sing_cover/tools 里落成本地文件）。
 *
 * @param {{src?:string, dur?:number|string, whole?:boolean, full?:boolean, text?:string,
 *          log?:(m:string)=>void, probe?:(f:string)=>Promise<any>}} [opts]
 * @returns {Promise<{scope:'short'|'clip'|'whole', dur:number, full:boolean|undefined, source?:string}>}
 */
export async function resolveCoverScope({ src, dur, whole, full, text, log, probe = probeMedia } = {}) {
  // 群友原话里说要整首（完整版/整首/全曲）→ 当成 whole=true。
  // 模型漏传 whole 时，这是「说完整版却只唱 60 秒」的唯一补救点。
  const wantWhole = whole === true || askedWhole(text);
  const plan = planCoverScope({ dur, whole: wantWhole, full });
  if (plan.scope !== 'whole') return plan;

  let sec = 0;
  let from = '';
  if (src && typeof probe === 'function') {
    try {
      const r = await probe(src);
      if (r && r.ok && Number(r.duration) > 0) { sec = Number(r.duration); from = 'ffprobe'; }
    } catch { /* 量不出来就走兜底，不要因为时长探测失败整单失败 */ }
  }
  const finalSec = sec > 0 ? clamp(Math.round(sec)) : WHOLE_FALLBACK_SEC;
  log?.(`[翻唱] 整首：原曲 ${sec > 0 ? Math.round(sec) + ' 秒' : `时长未知，按 ${WHOLE_FALLBACK_SEC} 秒兜底`}`
    + (sec > 0 && sec + 1 > WHOLE_MAX_SEC ? `（超过 ${WHOLE_MAX_SEC} 秒上限，只唱前 ${WHOLE_MAX_SEC} 秒）` : ''));
  return { scope: 'whole', dur: finalSec, full: true, source: from || 'fallback' };
}

/** 给模型/日志看的人话：这一单到底是哪种规格。 */
export function describeCoverScope(scope, dur) {
  const sec = Math.round(Number(dur) || 0);
  if (scope === 'whole') return `整首（${sec} 秒，发音频文件）`;
  if (sec <= SHORT_SEC) return `短版（${sec} 秒，发语音条）`;
  return `${sec} 秒（语音条分段发，超过 165 秒改发文件）`;
}