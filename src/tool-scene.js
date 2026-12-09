/**
 * 工具按场景装载 —— 让 46 个工具定义不再每轮全部铺给模型。
 *
 * 起因（2026-10-25 实测）：
 *   群里普通人触发一次调用，工具定义 18,072 字符，比整个人格提示词（9,346）还大一倍；
 *   而 1000 轮真实会话里，**只有 5 个工具做了 95% 的活**
 *   （send_message 1108 / finish 462 / get_message_images 384 / send_sticker 100 / web_search 40），
 *   其余 41 个合计不到 60 次。sing_lyrics 一个就 2,830 字符 —— 比它一辈子被调用 2 次贵得多。
 *
 * 收益不是钱（system 有前缀缓存，这部分几乎免费），是**工具选择的准确率**和首字延迟：
 * 40 多个工具摆在一起，选错、选重、被相似描述带跑的概率是实打实的。
 *
 * 设计约束：
 *   1. **只对群聊生效**。私聊是主人的一对一会话，唱歌/日记/文件都在那儿用，工具一个不动
 *      （与「连发折叠」「自己发言降采样」同样的取舍）。
 *   2. 被裁掉的包必须**随时可装载**：`load_tools` 元工具 + `ctx.enablePack()` 真的把定义
 *      加回本轮的工具数组，下一轮 round 就能调 —— 不是"告诉你有个工具但调不了"的假货。
 *   3. 关键词命中只是**加速**，不是唯一入口：没命中时模型照样能主动 load_tools。
 *   4. 装载后按包**粘住**一段时间（stickyMs），避免"唱到一半工具消失"。
 *
 * 纯函数，不碰配置、不碰网络，便于单测。
 */

/**
 * 工具 → 工具包。没登记的 = 常驻（永远挂着）。
 *
 * 判断标准不是"重不重要"，而是**"没挂着会不会当场哑巴"**：
 *   · send_message / finish / get_message_images / send_sticker / web_search / memory_*
 *     是聊天主循环的器官，常驻；
 *   · 唱歌、表情库管理、网页精读、查梗 是**被点名才用**的能力，可装载；
 *   · get_sticker_image 故意常驻（204 字符）：它是"发之前先看一眼"的安全阀，
 *     裁掉它等于让模型瞎发表情。
 */
export const PACK_OF = {
  sing_lyrics: 'song',
  sing_cover: 'song',
  sing_convert: 'song',
  play_song: 'song',
  queue_status: 'song',
  cancel_song: 'song',
  // send_voice / voice_to_text 归 voice 包，但 voice 包是**常驻包**（见 PACKS.voice.always）。
  // 2026-11-08 回调：10-31 把它们收进按需包，理由是「1000 轮只被调 2 次，铺着浪费 1,132 字符」。
  // 但代价是**没人装得动它**：模型要先 load_tools，而 describeOmitted 当时还只教了 4 个包名。
  // 实测安装版 66 个群会话、5 天，send_voice 调用 0 次、voice 包装载 0 次 —— 语音功能等于下线。
  // 1.3KB 换「她真的会说话」是划算的：省下的是几十字符的 prompt，输掉的是整个能力。
  send_voice: 'voice',
  voice_to_text: 'voice',
  list_stickers: 'stickerBox',
  sticker_note: 'stickerBox',
  collect_sticker: 'stickerBox',
  web_fetch: 'webRead',
  watch_video: 'webRead',
  search_meme: 'meme',
  propose_meme: 'meme',
  // ── 2026-10-31 扩容：从"常驻 28 个"再收 10 个进包 ────────────────────
  // 实测常驻 28 个共 12,494 字符，其中 10 个是"被要求才用"的能力，
  // 群聊闲聊根本不需要它们挂着。收进包后常驻降到 18 个 = 7,257 字符。
  // 每个的挪入理由写在 PACKS 的新包定义里。
  send_image: 'image',
  receive_file: 'file',
  send_file: 'file',
  memory_forget: 'forget',
  escalate_reasoning: 'control',
  schedule_task: 'task',
  dsh_task: 'task'
};

/**
 * 包定义。
 *
 * `patterns` 只在**这一批新消息**里匹配（不含提示词、不含表情包段），
 * 否则「表情包」两个字会把 stickerBox 永久点亮 —— 那个段每轮都在。
 */
// ── 「这条链接是不是一首歌」的判定 ─────────────────────────────────────
// 音乐平台的链接本身就是一首歌（页面里只有那首），直接算点歌意图；
// 视频站（B站/抖音/YouTube…）只多认一种情况：**光秃秃一条链接**
// （群友甩完链接一个字不说，就是要你扒下来唱），
// 带别的话时仍归 webRead（"看看这个视频"不该被当成点歌）。
const MUSIC_HOST_RE = /(^|\/\/|\.)(music\.163\.com|163cn\.tv|music\.126\.net|y\.qq\.com|kugou\.com|kuwo\.cn|music\.migu\.cn|music\.apple\.com|open\.spotify\.com)(\/|$|\?|#)/i;
const VIDEO_HOST_RE = /(^|\/\/|\.)(bilibili\.com|b23\.tv|acfun\.cn|youtube\.com|youtu\.be|douyin\.com|iesdouyin\.com|kuaishou\.com|ixigua\.com|v\.qq\.com|weibo\.com|weibo\.cn|xiaohongshu\.com|xhslink\.com)(\/|$|\?|#)/i;
// QQ 小程序转发卡片：jumpUrl 指向腾讯 CDN 上的封面图，不是能打开的页面
// （webRead 拿它只能读到一张 JPEG，翻唱也读不出歌名）—— 所以只有 song 包能处理它。
const CARD_HOST_RE = /(^|\/\/|\.)qq\.ugcimg\.cn(\/|$|\?|#)/i;
const ANY_URL_RE = /https?:\/\/[^\s，。、）)】"'<>]+/i;

/** 文本里最后一条链接（群友连甩几条时，最近那条才是这次要唱的）。 */
function lastUrl(text) {
  const all = String(text || '').match(new RegExp(ANY_URL_RE.source, 'gi'));
  return all && all.length ? all[all.length - 1] : '';
}

export function songLinkIntent(text) {
  const src = String(text || '');
  const url = lastUrl(src);
  if (!url) return false;
  if (MUSIC_HOST_RE.test(url)) return true;
  // 小程序卡片：卡片文本本身就是「[卡片消息：标题 — 简介 链接=…]」一长串，
  // 用「剩下几个字」的规则永远点不亮；而这条链接除了当歌听没有第二种用法，直接算点歌。
  if (CARD_HOST_RE.test(url)) return true;
  if (!VIDEO_HOST_RE.test(url)) return false;
  // 视频链接：只有当这条链接几乎就是全部内容时才算「要唱」。
  // 允许剩下零星的语气词（"这个 唱下"之外的情况交给唱歌关键词处理）。
  const rest = src.replace(new RegExp(ANY_URL_RE.source, 'gi'), '')
    .replace(/[\s，。、,.!?！？~～…:：;；'"“”()（）\[\]【】]+/g, '');
  return rest.length <= 4;
}

export const PACKS = {
  song: {
    label: '唱歌/点歌',
    patterns: [
      /唱|点歌|来一首|来一段|放一首|放首|翻唱|歌词|旋律|歌单|听歌|这首歌|那首歌|BGM|bgm/i,
      /什么歌|歌名|好不好听/,
      // 链接本身也可能是「这首歌」：以前只认「唱」字，于是群友只甩一条网易云/歌视频链接
      // 时 song 包不装、sing_cover 不在手上，她只能把链接当网页处理 —— 群里看起来就是
      // 「发链接她不会扒」。现在音乐平台链接直接算点歌，裸视频链接也算。
      songLinkIntent
    ],
    // 唱歌是异步任务：唱到一半把 queue_status/cancel_song 收走 = 她要停都停不了。
    stickyMs: 15 * 60 * 1000
  },
  stickerBox: {
    label: '表情库管理',
    patterns: [/表情|斗图|梗图|贴图|收藏.*(表情|图)/],
    stickyMs: 10 * 60 * 1000
  },
  webRead: {
    label: '打开网页正文/看视频',
    patterns: [
      /https?:\/\//i,
      /链接|正文|文章|视频|看看这个|看下这个|读一下|讲了啥|讲了什么/,
      /B站|bilibili|抖音|快手|YouTube|youtube|微博/
    ],
    stickyMs: 15 * 60 * 1000
  },
  meme: {
    label: '查梗/记梗',
    patterns: [
      /什么梗|这梗|啥梗|新梗|梗是|网络用语|什么意思啊这/,
      // 没说出"梗"字、但明显是「这个词我没听懂」——这种才是真需要查的。
      // 上游实测：78% 的"梗查询"其实是这种整句话，所以别只认「梗」字。
      /听不懂|没听懂|这是啥|什么来头|啥意思|什么意思|这词|新词|黑话|缩写|谐音|出处|跟不上了|落伍/
    ],
    stickyMs: 10 * 60 * 1000
  },
  // ── 2026-10-31 扩容：从"常驻 28"再收 10 个 ─────────────────────────
  voice: {
    label: '发语音/听语音',
    patterns: [/语音|发语音|用语音|说句话.*语音|语音说|听一下|说话.*听|语音消息/i],
    stickyMs: 10 * 60 * 1000,
    // ★ 常驻：tools 侧不裁，模型随时能发语音/转写。
    //   2026-11-08 实测：收进按需包后 5 天 66 个群会话 send_voice 调用 0 次 ——
    //   「想发语音」和「先想起来装载、装对了再发」之间的那一步，模型不会走。
    always: true
  },
  image: {
    label: '发图片',
    patterns: [/发图|发一张|图片发|发.*图|截图|生成.*图|画.*图/i],
    stickyMs: 10 * 60 * 1000
  },
  file: {
    label: '收发文件',
    // ★ 2026-10-31（group:10000003）：光认「文件」两个字不够。主人说"给我讲讲启示的知识"，
    //   她要发的是长文 —— 提示词让她"用文件发"，可这一批消息里没有任何"文件"字样，
    //   于是 file 包不装载，send_file 不在手上，长文出口整条断掉。她只剩"先答应一句"这条路，
    //   发了「拿去，不许嫌字多啊」然后什么都没写。所以把"明显要交付长内容"的意图也点亮。
    patterns: [
      /文件|发文件|传文件|下载|收文件/i,
      /长文|长篇|干货|长清单|知识点|资料|原文|全文|作文|报告|总结|大纲|教案|教程|攻略|笔记/,
      /写一篇|列个清单|列个表|整理成|整理好|展开说|详细说|掰开说|讲透|盘点|梳理/,
      // 事故原文「我要学习，你告诉我启示的知识就行了」一条都没命中上面三行 ——
      // 那正是这一轮 file 包没装上的直接原因。补一组"要我讲一大段东西"的说法。
      /知识|启示|科普|典故|来历|讲讲|讲一讲|讲一下|教教我|说说看|说清楚|解释一下|解读|概括/
    ],
    stickyMs: 10 * 60 * 1000
  },
  forget: {
    label: '遗忘记忆',
    patterns: [/忘掉|删掉|别记着|记错了|记反了/i],
    stickyMs: 10 * 60 * 1000
  },
  task: {
    label: '定时任务/后台任务',
    patterns: [/提醒我|叫我起床|定时|每天.*问|监督|闹钟|倒计时|后台.*任务|帮我.*写|帮我.*做.*网页|做.*PPT|画.*图|批量处理/i],
    stickyMs: 10 * 60 * 1000
  },
  control: {
    label: '深度推理',
    patterns: [/数学|证明|推导|复杂|代码.*调试|多步|深度思考/i],
    stickyMs: 10 * 60 * 1000
  }
};

export const PACK_NAMES = Object.keys(PACKS);

/** 某个工具属于哪个包；null = 常驻。 */
export function packOfTool(name) {
  return PACK_OF[String(name ?? '')] || null;
}

/**
 * 从这批新消息里推断该装载哪些包。
 *
 * @param {object}   o
 * @param {string}   o.text   这一批新消息的纯文本（触发器 + 用户原话）。
 * @param {object}   o.prev   上一次的装载状态 { song: 时间戳, ... }（只用到命中时刻）
 * @param {number}   o.now    当前时间戳（注入以便测试）
 * @returns {{ active: Set<string>, matched: string[], kept: string[], text: string }}
 */
export function selectPacks({ text = '', prev = {}, now = Date.now() } = {}) {
  const src = String(text ?? '');
  const matched = [];
  for (const name of PACK_NAMES) {
    const def = PACKS[name];
    // patterns 允许函数：纯正则表达不了「这条链接几乎是这条消息的全部内容」这类判断，
    // 与其在正则里堆断言，不如让判定逻辑自己写成一个函数（仍然纯函数，无副作用）。
    if ((def.patterns || []).some((p) => (typeof p === 'function' ? p(src) : p.test(src)))) matched.push(name);
  }
  const active = new Set(matched);
  const kept = [];
  // 粘住：上一轮装过的包，在 stickyMs 内继续保持，避免"唱着唱着工具没了"。
  for (const name of PACK_NAMES) {
    if (active.has(name)) continue;
    const at = Number(prev?.[name]) || 0;
    if (!at) continue;
    const ttl = Number(PACKS[name].stickyMs) || 0;
    if (now - at < ttl) { active.add(name); kept.push(name); }
  }
  return { active, matched, kept, text: src };
}

/** 把一次装载记进状态（命中时刻 = now），返回新状态对象。 */
export function stampPacks(prev, names, now = Date.now()) {
  const out = { ...(prev || {}) };
  for (const name of names || []) {
    if (PACKS[name]) out[name] = now;
  }
  // 清掉过期项，别让状态无限长
  for (const name of Object.keys(out)) {
    const ttl = Number(PACKS[name]?.stickyMs) || 0;
    if (!ttl || now - out[name] >= ttl) delete out[name];
  }
  return out;
}

/**
 * 哪些包**当前没装载**（要写进提示词告诉模型"缺什么就去 load_tools"）。
 * @returns {string[]} 例如 ['唱歌/点歌/语音', '表情库管理']
 */
export function omittedLabels(active) {
  const on = active instanceof Set ? active : new Set(active || []);
  // 常驻包（always）的工具一直挂着，写进"目前没装"只会让模型白跑一趟 load_tools。
  return PACK_NAMES.filter((n) => !on.has(n) && PACKS[n]?.always !== true).map((n) => PACKS[n].label);
}

/** 一句话给提示词用；全都装着时返回空串（整段不出现）。 */
export function describeOmitted(active) {
  const on = active instanceof Set ? active : new Set(active || []);
  const missing = PACK_NAMES.filter((n) => !on.has(n) && PACKS[n]?.always !== true);
  if (!missing.length) return '';
  // ★ 包名必须从 PACKS 里现算，不能手写死。
  //   2026-10-31 把 10 个工具收进包时，这句还是老文案（只列了 song / stickerBox /
  //   webRead / meme 四个）—— 于是线上模型看到"目前没装：…发语音/听语音…"，
  //   却不知道 pack 该填什么，只能猜或者干脆不装。实测安装版 66 个群会话
  //   send_voice 全被裁、voice 包装载 0 次。现在把「名字(中文标签)」成对列出来，
  //   缺哪个列哪个，模型照着括号前的字填就对了。
  const list = missing.map((n) => `${n}(${PACKS[n].label})`).join('、');
  return `【按需工具】重工具平时不挂着（省上下文）。要用时先调 load_tools，pack 填下面括号前的英文字，装载后下一轮就能调。目前没装：${list}。`;
}

/**
 * 把工具定义按包过滤。
 *
 * @param {Array}  defs     全部工具定义（buildToolDefs 的结果）
 * @param {object} o
 * @param {Set|Array} o.active  已装载的包
 * @param {boolean} o.enabled   false = 不裁剪（全部保留）
 * @returns {{ defs: Array, removed: string[], keep: function }}
 */
export function selectToolDefs(defs, { active = new Set(), enabled = true } = {}) {
  const list = Array.isArray(defs) ? defs : [];
  if (!enabled) return { defs: list, removed: [], keep: () => true };
  const on = active instanceof Set ? active : new Set(active || []);
  const keep = (d) => {
    const pack = packOfTool(d?.name);
    if (!pack || on.has(pack)) return true;
    // 常驻包（PACKS[x].always）：进包只是为了让 load_tools 的语义统一，
    // 但工具本身不裁 —— 否则「想发语音」要先想起来装载，实测就是 0 次。
    return PACKS[pack]?.always === true;
  };
  const kept = list.filter(keep);
  const removed = list.filter((d) => !keep(d)).map((d) => d.name);
  return { defs: kept, removed, keep };
}
