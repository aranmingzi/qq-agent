// 「他到底说完没有」—— 语义断句的最小可用版本。
//
// ── 为什么纯能量 VAD 不够 ────────────────────────────────────────────
// 现在的 VAD 只会数静音：停 700ms 就出段。中文里这种停顿到处都是：
//   「我明天……那个……（0.8s）……要去一趟医院」
// 按 700ms 切，前半句「我明天那个」会被当成完整一句送去模型，
// 于是它回一句牛头不对马嘴的话，用户还得重说一遍。
//
// LiveKit 用音频端到端的 EOT 模型（140~250MB）判断这个，Pipecat 用
// Smart Turn 模型。我们暂时引不进模型权重，就退一步：
// **先用 ASR 文本看尾巴像不像话说到一半**，像就在原地多等一会儿；
// 用户真接着说，就把两段音频接起来重新识别一次。
//
// 代价是"多看一次 ASR"，但只在疑似没说完时发生，且换来的是
// 「不用重复说一遍」——这是通话里最伤体验的一件事。

/** 句尾出现这些词，多半是"话还没说完"的连词/语气词。 */
const TAIL_CONNECTORS = [
  /因为$/u, /所以$/u, /但是$/u, /但$/u, /然后$/u, /而且$/u, /不过$/u,
  /如果$/u, /要是$/u, /虽然$/u, /可是$/u, /还有$/u, /就是$/u,
  /那个$/u, /这个$/u, /其实$/u, /反正$/u, /接着$/u, /之后$/u,
  /就是说$/u, /也就是说$/u, /比方说$/u, /比如说$/u, /问题是$/u,
  /我觉得$/u, /我感觉$/u, /我跟你讲$/u, /怎么说呢$/u, /那个啥$/u
];

/** 以这些词开头、又没有任何句末标点 → 几乎一定是从句的半截。 */
const STARTS_CONNECTOR = /^(因为|所以|但是|然后|如果|要是|虽然|可是|不过|而且|就是|比如|比方|其实|反正|接着|之后)/u;

/** 明确的"说完了"：句末标点（问号、感叹号、句号都算）。 */
const TERMINAL = /[。！？!?]$/u;

/**
 * 这句话看起来没说完吗？
 *
 * @param {string} text  ASR 出来的文本
 * @param {{hasTerminal?: boolean|null}} [options]
 *   hasTerminal=false 表示整段文本里一个句末标点都没有（说明这家 ASR 不加标点，
 *   "没有句号"就不能当成"没说完"的证据，否则每一轮都要多等一次）。
 */
export function looksUnfinished(text, { hasTerminal = null } = {}) {
  const t = String(text ?? '').trim();
  if (!t) return false;

  // 明确的句末标点 → 说完了。问号感叹号也算：用户就是在问/在感叹。
  if (TERMINAL.test(t)) return false;

  // 拖尾：省略号、破折号、波浪号 —— 典型的"话说一半顿住"。
  if (/(…|\.{2,}|—+|~|～)$/u.test(t)) return true;

  // "因为我"「所以呢」这种：开头就是连词，整句又没有句末标点 —— 是从句的半截。
  // 这条是为了兜住 ASR 只截到两个字的极端情况（"因为我"结尾并不是"因为"）。
  if (STARTS_CONNECTOR.test(t)) return true;

  // 逗号/顿号/冒号/左括号结尾：物理上就断在半句。
  if (/[，,、：:；;（(]$/u.test(t)) return true;

  const tail = t.replace(/[。！？!?，,、：:；;…\s"'」』）)]+$/u, '');
  if (TAIL_CONNECTORS.some((re) => re.test(tail))) return true;

  // 剩下这条只看"有没有标点可用"：有句末标点的文本里，一个 8 字以上、
  // 结尾又没标点的句子，八成是被静音截断的。
  const reliable = hasTerminal === null ? /[。！？!?]/u.test(t) : hasTerminal === true;
  return reliable && t.length >= 8;
}

/** 这些短词只是"我在听/我同意"，不是要接话。 */
const BACKCHANNELS = new Set([
  '嗯', '嗯嗯', '嗯嗯嗯', '嗯对', '嗯呢', '哦', '哦哦', '噢', '噢噢', '啊', '啊对',
  '对', '对对', '对的', '对呀', '对啊', '好', '好的', '好嘞', '好啊', '行', '行吧',
  '是', '是啊', '是的', '确实', '确实是', '真的', '哈', '哈哈', '哈哈哈', '呵呵',
  'ok', 'okay', 'yeah', 'yep', 'mhm', 'uhhuh', 'right', 'sure'
]);

/**
 * 这是不是一声"嗯/好/对"，而不是真的要说话？
 *
 * 判据比想象中要紧：用户一边听一边"嗯"，如果被当成抢话，
 * 它就会停下来重新回答，用户听着的答案被打断——非常烦人。
 * LiveKit 的 adaptive interruption / Pipecat 的 backchannel 处理的就是这件事。
 *
 * 注意：带问号的「嗯？」「啊？」**不算**，那是在问"你说什么"。
 */
export function isBackchannel(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return false;
  if (/[?？]$/u.test(raw)) return false;             // 反问 / 没听清
  const clean = raw
    .replace(/[\s。，,、！!…~～\.]+/gu, '')
    .toLowerCase();
  if (!clean) return false;
  if (clean.length > 6) return false;
  if (BACKCHANNELS.has(clean)) return true;
  // 「嗯嗯嗯」「哦哦」
  return /^(嗯|哦|噢|啊|哈|呵)+$/u.test(clean);
}

/** 文本里有没有任何句末标点：判断"没有句号"能不能当证据用。 */
export function hasTerminalPunctuation(text) {
  return /[。！？!?]/u.test(String(text ?? ''));
}