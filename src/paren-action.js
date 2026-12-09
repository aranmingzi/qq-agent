// 出站「括号动作」剥除：把（笑）（叹气）（伸了个懒腰）这类写进正文里的动作描写
// 在发送前摘掉 —— 提示词早写了【不写（笑）（叹气）这类括号动作】，但模型仍然会写。
//
// ── 为什么要在出站闸门做（与 space-split.js 同一条论证链）──────────────
// 提示词规则「只进不出」：模型看得见要求，但没人核、也没拦住。
// 出站剥除是**零模型感知**的兜底：模型犯错，用户看不见 —— 看板上 paren-aside
// 这条规则的违规率会掉，但这正是闸门的功劳（原稿违规量看 rule-audit 的
// paren-aside-raw 一列，与 space-split-raw 同一个设计）。
//
// ── 纪律（对齐 space-split.js 的三条纪律）────────────────────────────
// ① 只摘「括号里是中文动作/语气描写」的：纯符号/英文/数字括号一律不动
//    （颜文字 (≧▽≦)、(qq)、(2026) 不是动作，摘掉是误伤 —— 判据与 rule-audit
//    的 paren-aside 检出器同源：括号内含汉字才算）。
// ② 不认识的东西一概不碰：代码块、URL、占位符/卡片（[表情包：…]、【正在播放…】）。
// ③ 纯函数、无 IO、可单测；没改时返回原引用，调用方用 `changed` 判断。
//
// 方括号（[叹气]）**不摘**：[开头会被当成占位符/系统标记（[拍一拍] [图片]），
// 在这里动方括号的风险远大于收益。monologue-guard 已在工具侧拦整段括号旁白，
// 这里只管圆括号这种"正文里夹一个动作"的形态。
//
// 副作用（有意为之，与 despace 相同）：改后的文本才进 ChatStore，
// 下一轮【过去状态】里她自己的历史发言也是干净的 —— 切断"照着自己括号动作的
// 样本继续写"的自循环。

/** 汉字。括号里有汉字 = 在描述动作/旁白（rule-audit 的 paren-aside 同判据）。 */
const HAN = /[\u4e00-\u9fff]/;

/** 圆括号（全角/半角混用都管）：（笑）(笑)。嵌套/不对称的（（笑（内层）））不碰。 */
const PAREN_ACTION = /[（(]([^（）()（(]{1,24})[）)]/g;

/**
 * 这些形状整段跳过：不是"她写给人看的一句话"，动括号只会破坏结构。
 * 与 space-split 的 shouldSkip 同一个白名单（宁可漏改，不可改坏）。
 */
function shouldSkip(s) {
  if (!s) return true;
  if (s.length > 400) return true;                     // 长文（多半是引用/代码/整段粘贴）
  if (/```|https?:\/\/|base64:/i.test(s)) return true; // 代码块 / 链接
  return false;
}

/**
 * 摘掉正文里的括号动作描写。
 *
 * @param {string} text
 * @param {{strip?:boolean}} [opts] strip=false 时只探测不修改（诊断用）
 * @returns {{text:string, changed:boolean, stripped:number}}
 *   changed=false 时 `text` 是**原引用**（调用方可以 `!==` 判断）
 */
export function stripParenActions(text, opts = {}) {
  const s = String(text ?? '');
  if (!s) return { text: s, changed: false, stripped: 0 };
  if (shouldSkip(s)) return { text: s, changed: false, stripped: 0 };

  const strip = opts.strip !== false;
  if (!strip) {
    let probe = 0;
    for (const m of s.matchAll(PAREN_ACTION)) {
      if (HAN.test(m[1])) probe += 1;
    }
    return { text: s, changed: false, stripped: probe };
  }

  // 嵌套形态（（笑（内层）））：内层先被摘掉后，外层 （笑） 也成了合法动作 ——
  // 一趟扫描处理不干净，循环到不再变化为止（上限 3 轮防病态回环）。
  let cur = s;
  let stripped = 0;
  for (let round = 0; round < 3; round += 1) {
    let out = '';
    let last = 0;
    let hit = 0;
    for (const m of cur.matchAll(PAREN_ACTION)) {
      if (!HAN.test(m[1])) continue;                 // 颜文字/英文括号放行
      // 前面如果是空白，连同空白一起摘（别留双空格或行首空格）；
      // 但摘完剩下纯空白的整段要还原 —— "（笑）"整条就是动作，删完等于空消息。
      let start = m.index;
      while (start > last && /[ \t\u3000]/.test(cur[start - 1])) start -= 1;
      out += cur.slice(last, start);
      last = m.index + m[0].length;
      hit += 1;
    }
    if (!hit) break;
    out += cur.slice(last);
    cur = out;
    stripped += hit;
    if (!PAREN_ACTION.test(cur)) break;
    PAREN_ACTION.lastIndex = 0;
  }

  if (!stripped) return { text: s, changed: false, stripped: 0 };

  // 摘完之后收拾残局：行首尾空白、连续空格、空行堆叠
  cur = cur
    .split('\n')
    .map((line) => line.replace(/^[ \t\u3000]+|[ \t\u3000]+$/g, ''))
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();

  // 整条只剩符号/空白 → 当没改过（发空消息比发括号动作更糟）
  if (!cur || !/[\p{L}\p{N}]/u.test(cur)) return { text: s, changed: false, stripped: 0 };
  return { text: cur, changed: true, stripped };
}

/**
 * 诊断用：列出这段文字里会被摘掉的每一处。
 * 只给日志/看板用，不参与发送。
 */
export function scanParenActions(text) {
  const s = String(text ?? '');
  const hits = [];
  for (const m of s.matchAll(PAREN_ACTION)) {
    if (!HAN.test(m[1])) continue;
    hits.push({ at: m.index, token: m[0] });
  }
  return { hits, count: hits.length };
}
