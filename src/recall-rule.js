/**
 * 「这句话还能不能撤回」的判据（纯函数，零 IO）。
 *
 * 为什么要有这一层：撤回是不可撤销的操作 —— 撤错了那句话就永远没了，
 * 而且 QQ 的 2 分钟窗口一过，服务端会拒绝。三条判据缺一不可：
 *   ① 必须是**我自己发的**（撤回别人的消息＝删别人的话，绝对不能做）；
 *   ② 必须在**时间窗**内（QQ 实测 2 分钟，超时服务端必拒，别让它去撞）；
 *   ③ 必须查得到 mid（没有 mid 就没有撤回的对象，只有本地序号不算）。
 *
 * 判据集中在这里，是为了让 test 能把边界钉死：刚好 120000ms 放行、
 * 120001ms 拒绝这种差一个毫秒的事，写在工具里没人测得动。
 */

/** QQ 自己撤回消息的窗口（毫秒）。取服务端实测值，不留"试试看"的余地。 */
export const RECALL_WINDOW_MS = 120000;

/**
 * @param {object} p
 * @param {object|null} p.entry  会话存档里的那一条（store 条目）
 * @param {number} p.now
 * @param {number} [p.windowMs]
 * @returns {{ok:boolean, reason:string}}
 */
export function canRecall({ entry, now = Date.now(), windowMs = RECALL_WINDOW_MS } = {}) {
  if (!entry) return { ok: false, reason: '找不到这条消息' };
  const mid = entry.mid;
  if (mid === null || mid === undefined || String(mid).trim() === '') {
    return { ok: false, reason: '这条没有 QQ 消息 id，撤不了' };
  }
  if (entry.self !== true) {
    return { ok: false, reason: '只能撤回自己发的消息' };
  }
  const age = Math.max(0, Number(now) - Number(entry.ts || 0));
  if (age > windowMs) {
    return { ok: false, reason: `发出去 ${Math.round(age / 1000)} 秒了，超过 ${Math.round(windowMs / 1000)} 秒就撤不回来` };
  }
  return { ok: true, reason: '' };
}
