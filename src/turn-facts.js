// 本轮事实账本（turn-facts.js）—— 2026-10-31，降幻觉架构的第二步
//
// ── 为什么要有这个文件 ────────────────────────────────────────────────
// 先把实测摆出来：扫了 1000 份真机 session（971 条群聊正文），按"有没有对应工具调用"
// 判可证实性，结果是这样的：
//     声称查过/搜过   1 条（不可证实 1）
//     声称看过图     4 条（不可证实 1）
//     声称记着/记住   7 条（不可证实 7）
//     宣称发过/已在   0 条
//     假装看不见     2 条
//     编造身份/在场   2 条（都是角色扮演，不是幻觉）
//     道歉式空承诺    0 条
// ⇒ **文字层面"编造事实"的幻觉，在真实语料里是个位数**。再写一个文本分类器没有收益。
//
// 真正的幻觉是行为层的，而且有硬数据：
//   · src/send-quota.js 头注释：78 个会话因为限流 `sent.length === 0`，却已经烧掉
//     2,550,975 prompt tokens（占全部 32,849,688 的 7.77%），平均每轮 32,943 tokens。
//     这 78 个会话的共同点是：开跑前 60 秒内同群已经发满 4 条。
//     ⇒ 它**以为自己在回话**，其实是空跑一整轮。事后它当然不记得发生过什么。
//   · 发送失败后补一句「我走神了你说啥」—— `monologue-guard.js` 的
//     `looksLikeFakeAbsence` 就是为这个建的，但那是**事后拦截**，不是让模型知道真相。
//   · 群友让它做主人专属的事，它调了 dsh_task 被告知"只有主人能做"，
//     下一轮很可能就忘了"我没做成"，接着往下编。
//
// ⇒ 方向不是"再加一个守卫"，是**每轮把真实状态告诉它**。模型不是坏，是瞎。
//    它看不到"这句话到底发出去没有"，只能从上下文里猜；猜错了就是幻觉。
//
// ── 四条纪律 ──────────────────────────────────────────────────────
// ① **只陈述事实，不训话**。写"已经发出去 2 条"，不写"你要诚实"。
//    训话类的提示词模型会当成角色设定，事实类它会当成环境。
// ② **必须落在缓存前缀之后**。首轮进 user bundle（append-only 的静态段），
//    后续轮作为新的 role:'user' 消息追加 —— 全部是"往后加"，不重写已发内容。
//    任何"每轮回改前面"的做法都会把 KV 缓存打个稀烂（Manus 那条铁律）。
// ③ **文案里不许出现时间/日期**。哪天跑一遍都会变的东西不能进提示词：
//    首轮那段是静态层，写日期等于每天废一次前缀缓存（test-prompt-prefix 会抓）。
// ④ **私聊一个字节都不变**。私聊兜底逻辑已经够密（monologue-guard 三道闸），
//    往里塞新段只会增加回归面。这个模块只服务群聊。
//
// ⑤ 没东西可说时返回空串 —— 空段不许进提示词（`context-budget.js` 的老规矩）。

/** 一次处理（run）里最多记多少条工具记录，防止长轮次把账本本身撑大。 */
export const MAX_TOOL_NOTES = 12;
/** 已发送记录最多列几条（超出的折叠成"…等 N 条"）。 */
export const MAX_SENT_NOTES = 6;
/** 渲染出来的整段上限（字数）。超了就砍"调过的工具"那几行，保留已发送与配额。 */
export const MAX_RENDER_CHARS = 700;

/** 建一本空账。 */
export function newTurnFacts() {
  return {
    sent: [],        // [{ type, text }]  真的发出去了的
    sentAttempts: 0, // 调了几次发送类工具（含失败）
    tools: [],       // [{ name, ok, code }]  调过的工具
    denied: [],      // [{ name, reason }]  被动作权限挡下的
    quota: null      // { limit, used, left }  本轮开始时的发送额度快照
  };
}

const SEND_TOOLS = new Set(['send_message', 'send_sticker', 'send_image', 'send_voice', 'send_poke', 'send_file']);

/**
 * 记一条真的发出去了的东西。
 * @param {object} facts newTurnFacts() 的返回
 * @param {{type?:string, text?:string}} item
 */
export function noteSent(facts, item = {}) {
  if (!facts) return facts;
  const type = String(item.type || 'text');
  const text = String(item.text ?? '').trim();
  facts.sent.push({ type, text: text.slice(0, 60) });
  return facts;
}

/**
 * 记一次工具调用。isError 为真时也记 —— "调了但失败"恰恰是最需要它知道的事实。
 * @param {object} facts
 * @param {{name?:string, isError?:boolean, code?:string}} call
 */
export function noteTool(facts, call = {}) {
  if (!facts) return facts;
  const name = String(call.name || '').trim();
  if (!name) return facts;
  if (SEND_TOOLS.has(name)) facts.sentAttempts += 1;
  facts.tools.push({ name, ok: !call.isError, code: String(call.code || '').trim() });
  if (facts.tools.length > MAX_TOOL_NOTES) facts.tools = facts.tools.slice(-MAX_TOOL_NOTES);
  return facts;
}

/** 记一次被动作权限挡下的调用（tool-policy.js 的判定结果）。 */
export function noteDenied(facts, item = {}) {
  if (!facts) return facts;
  const name = String(item.name || '').trim();
  if (!name) return facts;
  facts.denied.push({ name, reason: String(item.reason || '').trim().slice(0, 80) });
  return facts;
}

/** 记本轮开始时的发送额度快照（send-quota.js 的 assessQuota 结果）。 */
export function snapshotQuota(facts, quota) {
  if (!facts || !quota) return facts;
  const limit = Number(quota.limit);
  const used = Number(quota.used);
  if (!Number.isFinite(limit) || limit <= 0) return facts;
  facts.quota = {
    limit: Math.floor(limit),
    used: Number.isFinite(used) ? Math.max(0, Math.floor(used)) : 0,
    left: Math.max(0, Math.floor(limit - (Number.isFinite(used) ? used : 0)))
  };
  return facts;
}

/** 这次处理到底发出去东西没有（供 orchestrator 判 noreply / 兜底）。 */
export function hasSent(facts) {
  return Boolean(facts && Array.isArray(facts.sent) && facts.sent.length > 0);
}

/** 一句话摘要，给日志用（不是给模型看的）。 */
export function summarizeTurnFacts(facts) {
  if (!facts) return '';
  const parts = [`发出 ${facts.sent.length} 条`];
  if (facts.tools.length) parts.push(`工具 ${facts.tools.length} 次`);
  if (facts.denied.length) parts.push(`被拒 ${facts.denied.length} 次`);
  return parts.join(' / ');
}

function joinNames(list, limit = 5) {
  const names = list.map((x) => x.name);
  const uniq = [...new Set(names)];
  if (uniq.length <= limit) return uniq.join('、');
  return `${uniq.slice(0, limit).join('、')} 等 ${uniq.length} 个`;
}

/**
 * 渲染给模型看的事实段。
 *
 * @param {object} facts
 * @param {{phase?:'start'|'progress'}} [opts]
 *   phase='start'    首轮：只有配额（还没发生任何事，别硬凑内容）
 *   phase='progress' 工具轮之后：完整事实
 * @returns {string} 空串表示这一段不该出现
 */
export function renderTurnFacts(facts, opts = {}) {
  if (!facts) return '';
  const phase = opts.phase === 'start' ? 'start' : 'progress';
  const lines = [];

  if (phase === 'start') {
    // 首轮唯一有价值的事实：这一分钟还剩几条额度。
    // 起因就是那 78 个空跑的会话 —— 它规划了三条话，第一条就撞额度，
    // 然后整轮什么都没发出去却烧掉三万 token。
    if (facts.quota && facts.quota.left <= 2) {
      lines.push(
        `【这一分钟的发送额度】还能发 ${facts.quota.left} 条（上限 ${facts.quota.limit} 条，已用 ${facts.quota.used} 条）。`
      );
      lines.push('额度紧就挑最要紧的那一句说，别一次规划三条然后发现发不出去。');
    }
    return lines.length ? lines.join('\n') : '';
  }

  // progress：完整事实
  if (facts.sent.length) {
    const head = facts.sent.slice(0, MAX_SENT_NOTES).map((s) => {
      const body = s.type === 'text' ? `「${s.text}」` : s.text || `[${s.type}]`;
      return body;
    });
    const more = facts.sent.length > MAX_SENT_NOTES ? `，另 ${facts.sent.length - MAX_SENT_NOTES} 条` : '';
    lines.push(`· 已经真的发出去了 ${facts.sent.length} 条：${head.join(' ')}${more}`);
  } else if (facts.sentAttempts > 0) {
    // 调了发送工具但一条都没成 —— 这是最危险的一格，必须说死
    lines.push('· 你调过发送，但**一条都没真正发出去**（被额度或闸门挡了）。群友什么都没看到。');
  } else if (facts.tools.length || facts.denied.length) {
    // 只是在查东西、还没开口。这一句只在"确实动过手"时才说 ——
    // 否则每次刚开跑就冒一句"你还没发过话"，纯属噪音。
    lines.push('· 这次处理到目前为止**一条消息都没发出去**（你自己还没发过话）。');
  }

  const okTools = facts.tools.filter((t) => t.ok);
  const badTools = facts.tools.filter((t) => !t.ok);
  if (okTools.length) lines.push(`· 真的运行完了的工具：${joinNames(okTools)}`);
  if (badTools.length) lines.push(`· 报错或没做成的工具：${joinNames(badTools)}`);
  if (facts.denied.length) {
    const why = facts.denied[0].reason ? `（${facts.denied[0].reason}）` : '';
    lines.push(`· 被权限挡下的动作：${joinNames(facts.denied)}${why}`);
  }
  if (facts.quota) {
    lines.push(`· 这一分钟还能发 ${facts.quota.left} 条（上限 ${facts.quota.limit}）。`);
  }

  if (!lines.length) return ''; // 什么都没发生：不给它添噪音

  const body = [
    '【这次处理真实发生的事（系统记录，不是群友说的话）】',
    ...lines,
    '以上是系统告诉你的事实，不是谁在跟你说话。别把"打算发"当成"已经发了"，也别把"没发出去"说成"我说过了"。'
  ].join('\n');

  return body.length > MAX_RENDER_CHARS ? body.slice(0, MAX_RENDER_CHARS - 1) + '…' : body;
}
