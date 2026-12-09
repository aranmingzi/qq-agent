import { addresseeOf, describeTarget, isSideTalk, TARGET } from './addressee.js';

// 唤醒预判（省钱层移植）—— 弱触发先用一次极小请求判断「这句要不要接」，判不接就整轮不跑。
//
// ── 为什么需要它（省钱层实测数据）──────────────────────────────────────
// 概率/关键词这类「弱触发」把机器人叫起来后，它要跑一整轮（人设+记忆+存档+工具 ≈ 上万 prompt）
// 才决定"潜水观望"。实测 320 次运行里 71 次是这种空跑、约 100 万 token（全天 16.5%）。
// 这一层只带"最近几条消息"，不带人设/记忆/工具，关思考，输出一个词：
// 约 300~600 token，比整轮便宜 20 倍以上；判"不接"就整轮不跑。
//
// 设计约束（照抄省钱层，一条都不改）：
//  1) 只对群聊、只对弱触发（概率唤醒）生效 —— 被@/私聊/关键词必回，不预判。
//  2) 失败按「接」处理（fail-open）：宁可多花一轮，也不能把该回的消息吞了。
//  3) 拿不准时倾向「接」—— 这是省钱闸门，不是让机器人变哑巴。
//  4) 本模块不 import config（纯函数 + 注入 chat），方便直接单测。
//  5) 本地能拍板的先本地判（`localGateVerdict`，2026-11-20）：只许判"不接"，不许本地判"接"。

/** 这一次唤醒需要预判吗（弱触发 + 群聊才预判）。 */
export function shouldGate({ decision = null, kind = 'group', cfg = {} } = {}) {
  const gate = cfg?.gate?.cheapWakeGate || {};
  if (gate.enabled !== true) return false;
  if (String(kind) !== 'group') return false;                    // 私聊必回，不预判
  if (!decision || decision.wake !== true) return false;
  // 只预判弱触发：概率唤醒（强触发 reason 是 at/named/keyword/reply-self/private 等）
  //
  // ⚠️ dryRun 下"本来会跳过"的那批也算弱触发（2026-10-27 修）。
  //   以前只认 reason==='probability'，而 dryRun 时 decideWake 返回的是
  //   `{ wake:true, reason:'dry-run', wouldSkip:true }` —— 于是演练模式一开，
  //   这一层**整层失效**：概率路径 100% 唤醒，又没人预判，闸门等于不存在。
  //   实测 data/usage/2026-10-25~27 的 side 账本里连 `wake-gate` 这个键都没有（零调用），
  //   而群里每批未读都会跑一轮主模型（344~481 轮/天）。
  if (decision.reason === 'probability') return true;
  return decision.reason === 'dry-run' && decision.wouldSkip === true;
}

/**
 * 本地先手预判 —— 能本地拍板的部分，根本不该问模型（2026-11-20，改 #5）。
 *
 * 起因：`cheapWakeGate` 的提示词里已经写着两条铁律（"行末标了「（对某某说）」→ 直接判不接"、
 * "标了「（聊到我，没叫我）」→ 也判不接"），而这两条**都是本地早就知道的事实**
 * （addressee.js 已经算出来了）。花一次 300~600 token 的往返去问模型一个它只能照抄的结论，
 * 是纯粹的延迟 + 钱：每次弱触发都多等 0.5~1.5 秒，而她真正要说话时这笔钱也照付。
 *
 * 所以：本地能判「不接」的先判掉，判不了的（null）才交给模型。
 * 纪律沿袭预判层：**只许判"不接"，不许本地判"接"**——
 * 本地判接等于绕过模型，她会去接一堆接不上的话；判不接只是省钱，最坏情况是少接一句。
 *
 * @param cfg 本地规则开关（config.gate.cheapWakeGate.local）
 * @returns {{verdict:'skip'|null, why:string}}
 */
export function localGateVerdict({
  entries = [], aliases = [], selfId = '', selfNickname = '', cfg = {}
} = {}) {
  const opts = { aliases, selfIds: [selfId].filter(Boolean), selfNickname };
  const rows = (Array.isArray(entries) ? entries : [])
    .filter((m) => m && !m.self && String(m?.text ?? '').trim());
  if (!rows.length) return { verdict: null, why: '窗口里没有别人的话' };
  const infos = rows.map((m) => addresseeOf(m, opts));
  const targets = infos.map((a) => a.target);

  // 明确叫它 / @全体：这不是"要不要接"的问题，是"怎么接"的问题 —— 必须交给模型。
  // （正常情况下这类强触发根本不进预判层，这里是兜底：别用本地规则吞掉叫它的话。）
  if (targets.includes(TARGET.SELF)) return { verdict: null, why: '有人明确叫它，交给模型' };
  if (targets.includes(TARGET.ALL)) return { verdict: null, why: '@全体，交给模型' };

  if (cfg.toOtherSkip !== false && targets[targets.length - 1] === TARGET.OTHER) {
    return { verdict: 'skip', why: '最后一条在对别人说（@别人 / 引用别人的话）' };
  }
  if (cfg.sideTalkSkip === true && isSideTalk(rows, targets)) {
    return { verdict: 'skip', why: '最后两条是两个不同的人在对话，她在旁听' };
  }
  // ⚠️ 默认关：只是"聊到它"也照样值得接一句（"小鲸鱼今天怎么没来"这种它完全能接）。
  //    要她彻底不当话题参与者再打开。
  if (cfg.mentionOnlySkip === true && infos.every((a) => a.target === TARGET.NONE && a.mentionSelf)) {
    return { verdict: 'skip', why: '整窗都只是在聊到它，没叫它' };
  }
  return { verdict: null, why: '本地判不出来（交给模型）' };
}

/** 把最近几条消息渲染成极简清单（每条截断，省 token）。 */
export function formatGateLines(entries = [], {
  limit = 12, perLine = 80, selfName = '我', aliases = [], selfId = '', selfNickname = ''
} = {}) {
  const opts = { aliases, selfIds: [selfId], selfNickname };
  return (Array.isArray(entries) ? entries : []).slice(-limit).map((m) => {
    const who = m?.self ? selfName : String(m?.senderName || m?.senderId || '某人');
    let text = String(m?.text ?? '').replace(/\s+/g, ' ').trim();
    // 只在真的带图时补占位符；带视频的消息 already 有 [视频]，补成 [视频][图片] 会误导判活模型
    if (Array.isArray(m?.media) && m.media.some((x) => x?.kind === 'image') && !text.includes('[图片]')) {
      text = `${text}[图片]`.trim();
    }
    if (text.length > perLine) text = text.slice(0, perLine) + '…';
    // 寻址标注：让这个极简模型一眼看出"这条在跟谁说话"。
    // 少了它，"@张三 晚上吃啥" 在它眼里和公屏闲聊没区别，容易判成"接"。
    const info = addresseeOf(m, opts);
    const tag = describeTarget(info);
    // 「对某某说」= 在跟别人说；「聊到我」= 只是提了名字，同样不是在叫它（m00001）
    let suffix = '';
    if (info.target === TARGET.OTHER) suffix = `（${tag}说）`;
    else if (tag === '聊到我') suffix = '（聊到我，没叫我）';
    return `${who}：${text}${suffix}`;
  });
}

/** 组装预判请求（越小越好：不带人设、不带工具、不带思考）。 */
export function buildGateMessages({
  botName = '机器人', entries = [], limit = 12, aliases = [], selfId = '', selfNickname = ''
} = {}) {
  const lines = formatGateLines(entries, { limit, aliases, selfId, selfNickname });
  return [
    {
      role: 'user',
      content: [
        `你是 QQ 群里的群友「${botName}」。下面是你刚看到的最近几条消息：`,
        '',
        ...(lines.length ? lines : ['（没有消息）']),
        '',
        '这几条里有你想接一句的吗？只回答一个词：接 / 不接。',
        '接：跟你有关、有人点了你的名或在问你、你对这个话题有想说的、能自然插一句。',
        '不接：纯粹是别人之间的闲聊、跟你无关、接不上、你只是路过。',
        '★ 行末标了「（对某某说）」= 那是他在跟那个人说话，不是跟你 —— 直接判「不接」。',
        '★ 行末标了「（聊到我，没叫我）」= 只是提到了你的名字，没在叫你 —— 也判「不接」。',
        '拿不准时倾向于「接」。'
      ].join('\n')
    }
  ];
}

/** 解析回答：'reply' | 'skip' | null（看不懂）。先判「不接」再判「接」。 */
export function parseGateVerdict(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  if (/不接|不回|不用说|潜水|没必要|无关|不参与/.test(t)) return 'skip';
  if (/^接|接$|要接|回一句|^回/.test(t)) return 'reply';
  return null;
}

/**
 * 真正跑一次预判。
 * @param chat 注入的对话函数（生产用 llm.js 的 chatCompletion；测试传假的）
 * @returns {{engage:boolean, verdict:string|null, usage?:object, text?:string, ms:number}}
 */
export async function cheapWakeGate({
  entries = [], botName = '机器人', limit = 12, chat, log = () => {},
  aliases = [], selfId = '', selfNickname = ''
} = {}) {
  const t0 = Date.now();
  const messages = buildGateMessages({ botName, entries, limit, aliases, selfId, selfNickname });
  try {
    const r = await chat({ messages, temperature: 0, maxTokens: 16, thinking: 'off' });
    const text = String(r?.message?.content ?? '').trim();
    const verdict = parseGateVerdict(text);
    const ms = Date.now() - t0;
    if (verdict === 'skip') {
      log(`预判=不接（${text.slice(0, 20)}），跳过整轮；${ms}ms/${r?.usage?.total_tokens ?? '?'} token`);
      return { engage: false, verdict, usage: r?.usage, text, ms };
    }
    log(`预判=${verdict === 'reply' ? '接' : `看不懂(${text.slice(0, 12)})→按接处理`}；${ms}ms/${r?.usage?.total_tokens ?? '?'} token`);
    return { engage: true, verdict, usage: r?.usage, text, ms };
  } catch (error) {
    const ms = Date.now() - t0;
    log(`预判调用失败（${String(error?.message ?? error)}），按"接"处理`);   // fail-open
    return { engage: true, verdict: null, error: String(error?.message ?? error), ms };
  }
}
