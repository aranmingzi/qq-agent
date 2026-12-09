/**
 * 消息表情回应（QQ 的「表情回应」，不是发一条表情包）。
 *
 * 为什么单独一个叶子模块：emoji_id 是一堆没有任何语义的整数，散在工具定义里
 * 既没人看得懂也没法测。把「名字 → id」收在一处，模型只说名字（thumbs_up），
 * 这里负责翻译；写错名字时能给出合法清单，而不是让模型自己编一个 id 试。
 *
 * id 取值来自 QQ 表情体系的语义位（与 NapCat/snowLuma 的 set_msg_emoji_like 一致）。
 * **只收 14 个高频的**：真人贴表情是随手一下，不是收藏夹全开；
 * 给模型 40 个选项它就真会去挑第 37 个。
 */

/** 名字 → { id, label }。label 是给提示词和日志看的中文，模型实际只填 name。 */
export const REACTIONS = Object.freeze({
  thumbs_up: { id: 76, label: '赞' },
  heart: { id: 66, label: '比心' },
  clap: { id: 99, label: '鼓掌' },
  laugh: { id: 182, label: '笑' },
  hug: { id: 49, label: '抱抱' },
  ok: { id: 124, label: 'OK' },
  question: { id: 32, label: '问号' },
  no: { id: 123, label: '不行' },
  cry: { id: 5, label: '哭' },
  facepalm: { id: 264, label: '无奈' },
  cheer: { id: 144, label: '加油' },
  victory: { id: 79, label: '耶' },
  salute: { id: 282, label: '敬礼' },
  doge: { id: 179, label: '狗头' }
});

export const REACTION_NAMES = Object.freeze(Object.keys(REACTIONS));

/**
 * 把「名字 / 数字 id / 带空格的脏名字」统一成一个可用条目。
 * 认不出来返回 null —— 调用方据此给出合法清单，绝不猜一个最近的。
 */
export function resolveReaction(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const hit = REACTION_NAMES.find((k) => String(REACTIONS[k].id) === raw);
    return hit ? { name: hit, ...REACTIONS[hit] } : null;
  }
  const key = raw.toLowerCase().replace(/[\s-]+/g, '_');
  const hit = REACTIONS[key];
  return hit ? { name: key, ...hit } : null;
}

/** 给模型看的清单：「thumbs_up=赞、heart=比心 …」。 */
export function describeReactions() {
  return REACTION_NAMES.map((k) => `${k}=${REACTIONS[k].label}`).join('、');
}
