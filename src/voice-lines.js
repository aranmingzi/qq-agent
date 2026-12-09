// 把「一句话」拆成「能马上念的小段」，以及语气标签的解析。
//
// ── 为什么需要拆句 ────────────────────────────────────────────────────
// 老链路是：等模型整段回完 → 等 TTS 整段合成完 → 一次性推给前端。
// 一句话 120 字，TTS 要 3~6 秒才吐第一个字节，用户听到的就是"它想了好久"。
// 业界（LiveKit/Pipecat）都是**按句流式**：第一句说完就开合成、发出去，
// 后端一边合成第二句，前端一边播第一句。
//
// 这里只做"文本层面的切分"，不碰网络，纯函数，方便单测。
//
// ── 语气标签（P3）────────────────────────────────────────────────────
// 模型可以写成 `[soft] 我没事。` —— 标签不念出来，只用来给 TTS 传 instruction。
// CosyVoice 的指令控制是"整段一句话一个风格"，所以标签天然是**句首**的。

/** 语气标签 → TTS instruction。只收这几种，模型自造的一律当普通文字去掉。 */
export const TONE_INSTRUCTIONS = Object.freeze({
  soft: '语气轻柔、音量偏低，像在耳边说话',
  warm: '语气温和亲切，带一点笑意',
  excited: '语气兴奋，语速稍快，有精神',
  serious: '语气认真平稳，不要夸张',
  sigh: '语气有点无奈，轻轻叹一口气',
  whisper: '气声，压低音量，说得很轻'
});

/** 句末一定是"说话人停下来了"的标点。 */
const HARD_END = '。！？!?；;…\n';

/** 可以断，但只是"喘气"的标点：句太长时才在这里切。 */
const SOFT_END = '，,、：:';

/** 英文句号要额外判：1.5 / v1.2 里的点不是句末。 */
function isEnglishPeriod(buf, i) {
  if (buf[i] !== '.') return false;
  const prev = buf[i - 1] ?? '';
  const next = buf[i + 1] ?? '';
  if (/\d/.test(prev) && /\d/.test(next)) return false;
  if (prev === '.' || next === '.') return false;
  // 后面必须是空白或结尾，才算句末
  return next === '' || /\s/.test(next) || next === '"' || next === ')';
}

/**
 * 一个"完整句"太长时，再按软标点切一次。
 *
 * 为什么要有：模型很爱写"我今天……然后……结果……。"这种一整段只有一个句号的
 * 长句。按句号切确实只有一句，但一句 90 字要合成 4 秒，首字延迟又回去了。
 */
function splitLong(piece, maxChars) {
  let rest = piece.trim();
  if (!rest || rest.length <= maxChars) return rest ? [rest] : [];
  const out = [];
  while (rest.length > maxChars) {
    const windowEnd = Math.min(rest.length, maxChars + 10);
    let cut = -1;
    for (let k = windowEnd - 1; k >= Math.floor(maxChars * 0.6); k--) {
      if (SOFT_END.includes(rest[k])) { cut = k + 1; break; }
    }
    if (cut < 0) cut = maxChars;
    const head = rest.slice(0, cut).trim();
    if (head) out.push(head);
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * 从缓冲区里切出**已经完整**的句子。
 *
 * @param {string} buf
 * @param {{maxChars?: number, final?: boolean}} options
 * @returns {{sentences: string[], rest: string}}
 */
function sliceSentences(buf, { maxChars = 42, final = false } = {}) {
  const sentences = [];
  let start = 0;
  let i = 0;

  for (; i < buf.length; i++) {
    const ch = buf[i];
    const hard = HARD_END.includes(ch) || isEnglishPeriod(buf, i);
    if (!hard) continue;
    // 连续标点（"？！" "。。。"）算同一个句末，别切成两条空句
    let end = i + 1;
    while (end < buf.length && '。！？!?…'.includes(buf[end])) end++;
    const piece = buf.slice(start, end).trim();
    if (piece) sentences.push(...splitLong(piece, maxChars));
    start = end;
    i = end - 1;
  }

  let rest = buf.slice(start);

  // 剩下这段还没有句末标点。太长了就先在软标点处切一刀 ——
  // 不切的话，模型写了一个 80 字没标点的长句，第一段音频会等很久。
  while (rest.length > maxChars) {
    const windowEnd = Math.min(rest.length, maxChars + 10);
    let cut = -1;
    for (let k = windowEnd - 1; k >= Math.floor(maxChars * 0.6); k--) {
      if (SOFT_END.includes(rest[k])) { cut = k + 1; break; }
    }
    if (cut < 0) cut = maxChars;
    const piece = rest.slice(0, cut).trim();
    if (piece) sentences.push(piece);
    rest = rest.slice(cut).replace(/^\s+/, '');
  }

  if (final && rest.trim()) {
    sentences.push(...splitLong(rest, maxChars));
    rest = '';
  }

  return { sentences, rest };
}

/** 一次性切分（非流式场景，测试和兜底用）。 */
export function splitSentences(text, { maxChars = 42 } = {}) {
  return sliceSentences(String(text ?? ''), { maxChars, final: true }).sentences;
}

/**
 * 流式切句器：push 一段增量文本，返回"现在就能念"的句子。
 *
 * 关键点：**不许把半个句子吐出去**。模型的一个 token 可能正好是"。"，
 * 如果不等下一个字符就切，第一句会少一个标点；更糟的是英文 "v1." 这种。
 * 所以只在遇到确定的句末标点时切，剩下的留在缓冲区。
 */
export function createSentenceSplitter({ maxChars = 42 } = {}) {
  let buf = '';
  return {
    push(chunk) {
      buf += String(chunk ?? '');
      const { sentences, rest } = sliceSentences(buf, { maxChars, final: false });
      buf = rest;
      return sentences;
    },
    /** 文本流结束：把剩下的（没有句末标点的半句）也吐出来。 */
    flush() {
      const { sentences, rest } = sliceSentences(buf, { maxChars, final: true });
      buf = rest;
      return sentences;
    },
    get pending() { return buf; }
  };
}

/**
 * 取出句首的语气标签：`[soft] 我没事。` / `【warm】好呀` / `[tone:sigh]唉`。
 * 收不到已知标签就原样返回，交给后面清洗（会把方括号内容当动作描写删掉）。
 */
export function parseTone(raw) {
  const s = String(raw ?? '').trim();
  const m = /^[[【]\s*(?:tone\s*[:：]\s*)?([a-zA-Z]{2,12})\s*[\]】]\s*/.exec(s);
  if (!m) return { tone: null, text: s };
  const tone = m[1].toLowerCase();
  if (!TONE_INSTRUCTIONS[tone]) return { tone: null, text: s };
  return { tone, text: s.slice(m[0].length).trim() };
}

/** 去掉文本里所有语气标签（历史记录/字幕用，别把标签念出来或存进上下文）。 */
export function stripTones(text) {
  return String(text ?? '').replace(
    /[[【]\s*(?:tone\s*[:：]\s*)?([a-zA-Z]{2,12})\s*[\]】]\s*/g,
    (all, name) => (TONE_INSTRUCTIONS[String(name).toLowerCase()] ? '' : all)
  );
}

/** 语气 → instruction 字符串（给 synthesizeSpeech 用）。 */
export function toneInstruction(tone) {
  return TONE_INSTRUCTIONS[String(tone ?? '').toLowerCase()] ?? null;
}

/** 给 system 提示词用的一句话：可选标签清单。 */
export const TONE_HINT = `如果这句话的情绪和平时不一样，可以在句首加一个标签，只加这些：${Object.keys(TONE_INSTRUCTIONS)
  .map((k) => `[${k}]`)
  .join(' ')}。标签不会念出来，只影响语气；没有特别情绪就别加。`;