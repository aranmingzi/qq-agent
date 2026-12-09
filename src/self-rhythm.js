// 自我节奏（self-rhythm）—— 量「她**自己**最近怎么说话」，不是量对方。
//
// ── 为什么需要它（与 style-profile / phrase-guard 的分工）──────────────────
// style-profile.js  量的是**对方**：他们句子多长、爱不爱问、有什么口癖 → 让她跟节奏。
// phrase-guard.js   量的是**她自己的用词**：同一个梗换着说法反复用 → 点名。
// 这里量的是**她自己的句式**：反问句占比、句子长度分布、连续同句式。
//
// 起因（2026-11-08）：提示词 humanVoice 里写着「反问十句里一两次」，实测完全拦不住 ——
// 跟 phrase-guard 当初的教训一字不差：**模型看不见自己说过几次**。
// "频率"类约束对软提示天然失效，必须由外部量出来再喂回去。
//
// ── 为什么先做反问率这一项 ────────────────────────────────────────────────
// 群里最刺眼的一种 AI 腔是「连问」：明明在闲聊，句句都以「你不觉得…吗」「是吧？」结尾。
// 真人闲聊里反问是**偶尔**的调味，连问三句就是审问。这一项判据干净、可断言、不误伤：
//   · 只统计她自己的发言（self=true）
//   · 只数问号形态（? ？）+ 句末反问词（吗/呢/吧/么）收尾的句子
//   · 样本不足（< 6 条）明确不提醒 —— 宁可不说，也别带偏
//
// ── 纪律 ─────────────────────────────────────────────────────────────────
// ① 纯函数：时间/随机都不进来，每个判据都能直接写断言。
// ② 不落盘、不留痕：这是"这一批历史长什么样"的描述，不是长期属性。
//    （phrase-guard 需要落盘是因为"屡犯"跨会话有意义；反问率不需要。）
// ③ 措辞刻意写成"别人会觉得你在审问"，不是"禁止使用反问句" —— 前者是像人的理由，
//    后者是客服纪律，而被客服纪律管住的角色一眼就是 AI。
// ④ 输出进 user prompt（每轮变），**绝不进 system**（会破坏前缀缓存）。

const PLACEHOLDER_RE = /\[[^\]]{1,200}\]/g;
const MENTION_RE = /@[^\s@]{1,24}/g;

function plainOf(text) {
  return String(text ?? '')
    .replace(PLACEHOLDER_RE, ' ')
    .replace(MENTION_RE, ' ')
    .trim();
}

/** 反问判据：问号形态，或句末带"吗/呢/吧/么"的句子。 */
const ASK_RE = /[?？]|(?:吗|呢|吧|么)[。！～~…\s]*$/;

/** 反问句判定：逐句看，任一句是反问就算这条消息带反问。 */
function isAsking(text) {
  const t = plainOf(text);
  if (!t) return false;
  if (/[?？]/.test(t)) return true;
  return t.split(/[。！…；\n]/).some((part) => ASK_RE.test(part.trim()));
}

const round2 = (n) => Math.round(n * 100) / 100;

export const DEFAULTS = {
  enabled: true,
  windowMessages: 20,   // 只看最近多少条自己的发言
  minSamples: 6,        // 少于这个条数不判定（样本太少，一句反问就是 50%）
  askRatioWarn: 0.45,   // 反问占比达到这个值就提醒（真人闲聊大约 15~25%）
  longRatioWarn: 0.5,   // 超过 softSplitAt 的长条占比达到这个值也提醒
  softSplitAt: 60       // "长条"的门槛，与 send.softSplitAt 对齐
};

/**
 * 量她自己的说话节奏。
 *
 * @param {Array} entries store 的消息条目（self=true 的才进统计）
 * @param {{config?:object, now?:number, limit?:number}} [opts]
 * @returns {{
 *   enabled:boolean, checked:number, enough:boolean,
 *   askCount:number, askRatio:number, medianChars:number, longRatio:number,
 *   streak:number, warns:string[], text:string
 * }}
 */
export function analyzeSelfRhythm(entries, opts = {}) {
  const cfg = { ...DEFAULTS, ...(opts.config || {}) };
  const empty = {
    enabled: false, checked: 0, enough: false,
    askCount: 0, askRatio: 0, medianChars: 0, longRatio: 0, streak: 0,
    warns: [], text: ''
  };
  if (cfg.enabled === false) return empty;

  const limit = Math.max(2, Number(opts.limit) || Number(cfg.windowMessages) || DEFAULTS.windowMessages);
  const selfEntries = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && e.self && String(e.text || '').trim())
    .filter((e) => plainOf(e.text).length > 0)      // 纯占位符（[表情]）不算一次"说话"
    .slice(-limit);

  const checked = selfEntries.length;
  if (checked < Math.max(2, Number(cfg.minSamples) || DEFAULTS.minSamples)) {
    return { ...empty, enabled: true, checked };
  }

  const texts = selfEntries.map((e) => plainOf(e.text));
  const askFlags = texts.map(isAsking);
  const askCount = askFlags.filter(Boolean).length;
  const askRatio = round2(askCount / checked);

  const lens = texts.map((t) => t.replace(/\s/g, '').length).filter((n) => n > 0);
  const sorted = [...lens].sort((a, b) => a - b);
  const medianChars = sorted.length
    ? (sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]
      : round2((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2))
    : 0;

  const softSplitAt = Math.max(1, Number(cfg.softSplitAt) || DEFAULTS.softSplitAt);
  const longRatio = lens.length ? round2(lens.filter((n) => n >= softSplitAt).length / lens.length) : 0;

  // 连续反问：从最近一条往回数，连续多少条都在问。
  // 这个数字比占比更刺眼 —— "最后三条全是反问"是模型最常掉进去的坑。
  let streak = 0;
  for (let i = askFlags.length - 1; i >= 0; i -= 1) {
    if (!askFlags[i]) break;
    streak += 1;
  }

  const warns = [];
  if (askRatio >= (Number(cfg.askRatioWarn) || DEFAULTS.askRatioWarn)) warns.push('ask');
  if (streak >= 2) warns.push('streak');
  if (longRatio >= (Number(cfg.longRatioWarn) || DEFAULTS.longRatioWarn)) warns.push('long');

  return {
    enabled: true,
    checked,
    enough: true,
    askCount,
    askRatio,
    medianChars,
    longRatio,
    streak,
    warns,
    text: renderSelfRhythm({ checked, askCount, askRatio, streak, longRatio, warns })
  };
}

/**
 * 量出来的节奏 → 提示词里的一段。
 * 没有可提醒的项目时返回空串（空段不吃配额，也不会让模型以为"我又有毛病了"）。
 */
export function renderSelfRhythm(r) {
  const warns = Array.isArray(r?.warns) ? r.warns : [];
  if (!warns.length) return '';
  const lines = ['【你刚才那样说话 · 这轮换个法子】'];
  if (warns.includes('ask')) {
    lines.push(`- 最近 ${r.checked} 条发言里你有 ${r.askCount} 条是反问（${Math.round(r.askRatio * 100)}%）。两句里就有一句在问，听着像审问，不像聊天。`);
    lines.push('  这轮**先把问题放下**：想说什么就直说结论，或者只接对方话里最具体的那一点。真的需要问，一句就够。');
  }
  if (warns.includes('streak') && !warns.includes('ask')) {
    lines.push(`- 你连着 ${r.streak} 条都在反问。真人不会句句把话头推回去。`);
  }
  if (warns.includes('long')) {
    lines.push(`- 你最近的发言里有 ${Math.round(r.longRatio * 100)}% 是长条。你不是在写文章，你是在群里说话 —— 一条说一件事，剩下的分条说。`);
  }
  lines.push('真人闲聊大多是在陈述、附和、吐槽，不是在一问一答地采访对方。');
  return lines.join('\n');
}
