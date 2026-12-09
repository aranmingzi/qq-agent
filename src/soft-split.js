// 出站「软拆分」：把明显超出"她说话形态"的超长气泡拆成几条短的 —— 对齐提示词
// 【分条发送】"／ 表示分成两条发"的形态，但**不靠模型自觉**。
//
// ── 为什么要在出站闸门做（与 space-split.js / paren-action.js 同一条论证链）──
// rule-audit 实测 long-bubble（>30 字）目标 8%，提示词写了"多数 ≤30 字"却没人拦。
// 拆分是零模型感知的后处理：模型写小作文，用户看到的是几条自然分段的短消息。
//
// ── 纪律 ─────────────────────────────────────────────────────────────────
// ① 只对"闲聊形态"的文本生效：代码块、URL、多行排版、占位符/卡片一概不碰
//    （那类拆了就是破坏结构 —— 引用、歌词、点歌卡都有固定格式）。
// ② 软拆分的切点**只落在句子边界**（。！？；…后），切不干净就整条保留 ——
//    宁可漏拆，不可把半句话拆成两条。这与 hardSplitAt（QQ 硬限制，按长度硬切）
//    是两回事：软拆分管"像不像她"，硬切分管"发不发得出去"。
// ③ 不拆出空段；拆完每段去掉首尾空白。
// ④ 纯函数、无 IO、可单测；没拆时返回原引用，调用方用 `changed` 判断。
//
// 默认 60 字起拆（splitSoftAt=60）：30 字是"多数"目标，60 字以上是明确的小作文；
// 目标段长默认 40（splitTargetAt=40），在句子边界就近落点。
// 配置在 config.send.splitSoftAt / splitTargetAt；0 = 关闭。

/** 句子结束符：软拆分只允许在这些字符后面下刀。 */
const SENTENCE_END = /[。！？；…!?;]\s*$/;

/** 这些形状整段跳过（与 space-split 的 shouldSkip 同一个白名单）。 */
function shouldSkip(s) {
  if (!s) return true;
  if (/```|https?:\/\/|base64:/i.test(s)) return true;  // 代码块 / 链接
  if (/^[[【]/.test(s)) return true;                     // [表情包：…] 【正在播放…】占位/卡片
  if (/^#{1,3}\s|^\s*[-*]\s|^\s*\d+[.、)]\s/m.test(s)) return true; // 列表/标题排版
  return false;
}

/**
 * 把超长闲聊气泡按句子边界拆成几条。
 *
 * @param {string} text
 * @param {{softAt?:number, targetAt?:number}} [opts]
 *   softAt:   整段达到这个字数才考虑拆（默认 60，0 = 关闭）
 *   targetAt: 每段的目标字数（默认 40）；实际切点在不超过 targetAt 的最后一个句末
 * @returns {{parts:string[], changed:boolean}}
 *   changed=false 时 `parts` 是含原引用的数组
 */
export function splitLongBubble(text, opts = {}) {
  const s = String(text ?? '');
  if (!s) return { parts: [s], changed: false };
  const softAt = Number.isFinite(Number(opts.softAt)) ? Math.floor(Number(opts.softAt)) : 60;
  if (softAt <= 0) return { parts: [s], changed: false };
  // targetAt 只做下限保护（不低于 12 字），不与 softAt 比较：
  //   「60 字起拆、每段 40」是正常配置（targetAt < softAt）。
  //   下限的意义是防止 targetAt=1 把一段话拆成 N 个标点碎片。
  const targetAt = Math.max(12, Number.isFinite(Number(opts.targetAt)) ? Math.floor(Number(opts.targetAt)) : 40);
  if (s.length < softAt) return { parts: [s], changed: false };
  if (shouldSkip(s)) return { parts: [s], changed: false };

  // 单行多句（没有换行）才走句子边界拆；多行文本拆行就是破坏排版
  if (/\n/.test(s)) return { parts: [s], changed: false };

  const parts = [];
  let rest = s;
  while (rest.length > targetAt) {
    // ① 先找 targetAt 窗口内**最后一个**句末（切得越靠后，条数越少、越自然）
    const scan = rest.slice(0, targetAt);
    let cut = -1;
    const re = /[。！？；…!?;]/g;
    let m;
    while ((m = re.exec(scan))) cut = m.index + m[0].length;
    // ② 窗口里一个句末都没有（第一句本来就比 targetAt 长）→ 退到**第一个**句末。
    //    仍然是句子边界，不会切出半句话；只是这一条会比其他条长一点。
    if (cut <= 0) {
      const first = /[。！？；…!?;]/.exec(rest);
      if (!first) break;
      cut = first.index + first[0].length;
    }
    // 切完没剩东西（句末就在结尾）→ 等于没拆，整段保留
    if (cut >= rest.length) break;
    const head = rest.slice(0, cut).trim();
    const tail = rest.slice(cut).trim();
    if (!head || !tail) break;
    parts.push(head);
    rest = tail;
  }
  if (parts.length) parts.push(rest);
  // 只拆出一段等于没拆
  if (parts.length <= 1) return { parts: [s], changed: false };
  if (parts.some((p) => !p)) return { parts: [s], changed: false };
  return { parts, changed: true };
}
