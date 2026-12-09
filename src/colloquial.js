/**
 * 文本口语化预处理 —— 把 TTS 要念的文本改写成「人话」。
 *
 * 为什么在合成前预处理，而不是全靠 prompt 引导：
 *   LLM 在 send_voice 里写的 text 往往还是书面语（长句、连接词多、缺乏停顿），
 *   直接丢给 TTS 会被念成"播音腔/读稿感"。这里在源头做一次轻量改写，
 *   让 TTS 在正确的位置喘气、用口语节奏说话。
 *
 * ── 2026-11-08 改过一次「断句在哪」 ───────────────────────────────────
 * 老版把一个长句里**第一个**逗号换成省略号 —— 结果停顿都堆在开头：
 * "她沉默了很久…最终还是没说出口，因为她不知道怎么办"。真人不是这么断的，
 * 一口气的前半段是连着的，**停顿落在句子中间偏后**，然后收尾。
 * 现在改成：按逗号切段，把最接近中点的那一处升级成「…」。
 * 一段话里「…」最多两个，多了就成了结巴。
 *
 * 原则：
 *   1. 只做安全改写，绝不改变语义、不删关键信息
 *   2. 纯文本、无副作用，可单测
 *   3. 宁可少改也不误改（改坏了比不改更糟）
 */

import { mdToPlain } from './md-to-plain.js';
import { stripParenActions } from './paren-action.js';

/** 书面连接词 → 口语替代/删除。优先用「删除 + 停顿」而非替换，更接近真人。 */
const WRITTEN_CONNECTORS = [
  '因此', '所以呢', '故而', '然而', '但是呢', '与此同时', '此外', '另外',
  '综上所述', '总而言之', '简而言之', '值得注意的是', '需要指出的是',
];

/** 书面语 → 口语 的同义替换（一对一，安全）。 */
const WRITTEN_TO_SPOKEN = [
  ['非常', '特别'],
  ['十分', '特别'],
  ['极其', '特别'],
  ['逐渐', '慢慢'],
  ['立刻', '马上'],
  ['立即', '马上'],
  ['刚才', '刚刚'],
  ['于是', '然后'],
  ['然而', '不过'],
  ['但是', '不过'],
  ['可是', '不过'],
  ['觉得', '感觉'],
  ['认为', '觉得'],
  ['怎么了', '咋了'],
  ['没有', '没'],
  ['或许', '可能'],
];

/** 句末书面语气词 → 口语语气词。 */
const ENDING_MAP = [
  ['吧。', '吧。'],
  ['啊。', '呀。'],
];

/** 一个分句超过这么多字，才值得在中间插一个停顿。 */
const PAUSE_AT = 26;

/** 一条语音里最多几个「…」。多了听起来像结巴，不像喘气。 */
const MAX_ELLIPSIS = 2;

/**
 * 给一个（可能很长的）分句找停顿点：按逗号切，把最接近中点的那一处
 * 逗号换成省略号。返回的字符串不含句末标点。
 */
function pauseInside(seg) {
  const inner = seg.replace(/[。！？!?…]$/, '');
  const tail = seg.slice(inner.length);
  if (inner.length <= PAUSE_AT) return seg;
  const parts = inner.split('，');
  if (parts.length < 2) return seg;

  const mid = inner.length / 2;
  let pos = 0;
  let best = -1;
  let bestDist = Infinity;
  for (let i = 0; i < parts.length - 1; i += 1) {
    pos += parts[i].length + 1; // +1 = 那个逗号
    const d = Math.abs(pos - mid);
    if (d < bestDist) { bestDist = d; best = i; }
  }
  if (best < 0) return seg;

  // 用「…」顶替那一处逗号，而不是在逗号后面再补一个
  const out = parts
    .map((p, i) => (i === parts.length - 1 ? p : p + (i === best ? '…' : '，')))
    .join('');
  return out + tail;
}

/**
 * 按句末标点切成整句，再把每句里过长的分句做一次停顿整形。
 * @param {string} s
 * @returns {string[]}
 */
function shapeSentences(s) {
  return s
    .split(/(?<=[。！？!?…\n])/)
    .map((seg) => seg.trim())
    .filter(Boolean)
    .map((seg) => pauseInside(seg));
}

/**
 * 按句子边界截断，避免把一句话从中间砍断（砍断的 TTS 会念出半个词）。
 * 找不到合适边界才硬切。
 */
export function cutAtSentence(text, maxLen) {
  const s = String(text ?? '');
  const limit = Math.max(1, Math.floor(Number(maxLen) || s.length));
  if (s.length <= limit) return s;
  const head = s.slice(0, limit);
  let cut = -1;
  for (let i = head.length - 1; i >= 0; i -= 1) {
    if ('。！？!?…；;'.includes(head[i])) { cut = i + 1; break; }
  }
  // 只在"截掉的部分不算太多"时才按标点收 —— 否则会只剩前半句，信息丢了
  if (cut >= Math.floor(limit * 0.55)) return head.slice(0, cut);
  // 退一步：逗号也行，但要把逗号收成句号，别留一个没说完的悬空逗号
  cut = Math.max(head.lastIndexOf('，'), head.lastIndexOf(','));
  if (cut >= Math.floor(limit * 0.6)) return head.slice(0, cut) + '。';
  return head;
}

/**
 * 核心：把一段文本口语化。
 * @param {string} text 原始文本
 * @param {{maxLen?:number, aggressive?:boolean}} opts
 * @returns {string} 口语化后的文本
 */
export function colloquialize(text, { maxLen = 300, aggressive = false } = {}) {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return s;

  // 0) 上限保护（按句子边界，不按字符数硬切）
  if (s.length > maxLen) s = cutAtSentence(s, maxLen);

  // 1) 删掉书面连接词，换成停顿（。或，）
  for (const w of WRITTEN_CONNECTORS) {
    s = s.split(w).join(aggressive ? '' : '，');
  }

  // 2) 书面语 → 口语 同义替换
  for (const [from, to] of WRITTEN_TO_SPOKEN) {
    s = s.split(from).join(to);
  }

  // 3) 中文之间的空格不是标点（模型爱用空格断句，TTS 会念成不自然的停顿）
  s = s.replace(/(?<=[\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '');

  // 4) 长分句的停顿整形
  s = shapeSentences(s).join('');

  // 5) 标点清理
  s = s
    .replace(/[，,]{2,}/g, '，')
    .replace(/[。.]{2,}/g, '。')
    .replace(/…{2,}/g, '…')
    .replace(/^[，,、…。]+/, '')
    .replace(/，…，/g, '，…')
    .replace(/…，/g, '…')
    .replace(/，…/g, '…');

  // 6) 「…」限流：超出的还原成逗号（从后往前还原，保住靠前的停顿）
  let seen = 0;
  s = s.replace(/…/g, (m) => { seen += 1; return seen > MAX_ELLIPSIS ? '，' : m; });

  // 7) 句末微调语气词
  for (const [from, to] of ENDING_MAP) {
    if (s.endsWith(from)) { s = s.slice(0, -from.length) + to; break; }
  }

  return s.replace(/^[，,、。…\s]+/, '').trim();
}

/**
 * 语音前基础文本清洗：剥掉 Markdown、括号动作（（笑）/*点头*）、方括号标签（[叹气]/[face:...]）、
 * URL 与 Emoji，避免 TTS 把舞台说明或符号念出来/吞字。
 * 若整段全是动作/符号（洗完变空），退回仅去 URL/Markdown 的文本，防止返回空串。
 */
export function cleanSpeechRaw(text) {
  const src = String(text ?? '').trim();
  if (!src) return '';
  // 先剥 URL 与单星号中文动作（如 *挥手*），再走 mdToPlain 与 stripParenActions
  // （stripParenActions 遇到 https:// 会整段跳过，mdToPlain 会把 *挥手* 展开成正文）
  let s = src
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/(?<!\*)\*([^*\n]{1,16})\*(?!\*)/g, (m, inner) => (/[\u4e00-\u9fa5]/.test(inner) ? '' : m));
  s = mdToPlain(s);
  s = stripParenActions(s).text;
  s = String(s || '')
    .replace(/\[(?:face|emoji|sticker|img|image|cq|at)[^\]]*\]/gi, '')
    .replace(/\[[^\]]{1,12}\]/g, (m) => (/[\u4e00-\u9fa5]/.test(m) && !/[0-9]/.test(m) ? '' : m))
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F\u200D]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s) return s;
  return mdToPlain(src).replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim();
}

/**
 * 从 LLM 生成的 text 里提炼出「适合 TTS 的短句」。
 * 如果 text 里已经含标点停顿且够短，就直接用；否则套 colloquialize。
 */
export function toSpeechText(text, { maxLen = 300 } = {}) {
  const raw = cleanSpeechRaw(text);
  if (!raw) return '';
  if (raw.length > maxLen) return colloquialize(raw, { maxLen });
  // 已经足够口语（短、有停顿）就不重写，避免二次加工失真
  if (raw.length <= 20 && /[。！？!?…，,、]/.test(raw)) return raw;
  return colloquialize(raw, { maxLen });
}