// 黑话参考：**这批消息里出现了哪些已知的词，先把意思摆在它眼前**。
//
// 为什么要有它（2026-11-04，学自 MaiBot 的 jargon_context_matcher）：
// 我们已经有三个"词"的库 —— 群梗库（data/memes.json，人工确认）、梗百科
// （data/memewiki/wiki.json，6792 条）、群印象里的 kind='meme' 事实。但它们全靠
// 模型**主动调** search_meme 才能看到。而模型不认识那个词的时候，它根本不会想到去查：
// 它会把"典"当成"典型"，把"急了"当成陈述，然后一本正经接一句错的。
//
// 这里补的是那半个机械动作：**扫一遍这批消息，把命中的已知词条连释义一起贴上去**，
// 让"要不要查"这一步不再依赖模型自觉。
//
// ── 四条纪律（改之前先看） ─────────────────────────────────────────────
//   ① **只给参考，不给台词**。段头必须写明"不一定对得上这个群的用法"，
//      并且禁止"我查了一下""出处是…"这类科普腔 —— 查词是为了接对话，不是为了讲课。
//   ② **失败绝不影响本轮**。全程 try/catch，任何异常返回 ''（这层是锦上添花，
//      不能因为它让一整轮不出声）。文件缺失/损坏同理。
//   ③ **候选池永不参与匹配**。只读 memes.js 的正式库（listMemes 内部走 loadEntries），
//      没确认过的梗就当没听过 —— 与 memes.js 的立身之本一致。
//   ④ **宁可漏，不要错**。单字词条（典/草/乐/急）必须独立成词才算命中，
//      否则"经典""草原""快乐"全会被当成梗查一遍，段子没接上先念了段释义。
//
// 纯本地、零模型调用、零新存储。

import { listMemes } from './memes.js';
import { loadWiki } from './meme-wiki.js';

export const JARGON_DEFAULTS = Object.freeze({
  enabled: true,
  limit: 4,            // 最多几条参考（超过就变成词典，模型会去复述它）
  perItemChars: 60,    // 单条释义截断（长释义对"接话"没有增量价值）
  perReplyChars: 24,   // 「可回」示例截断：只是一句示范，不是台词本
  maxScan: 40,         // 最多回头扫多少条消息
  minChars: 1,         // 词条最短长度
  maxTermChars: 16,    // 词条最长长度：再长的标题基本不会原样出现在闲聊里，扫它纯属浪费
  group: true,         // 用群梗库
  wiki: true           // 用梗百科（关掉它就不加载那 6792 条索引）
});

/** 词表缓存：梗库与梗百科都是磁盘数据，每轮重扫 6792 条不值。60 秒内复用（同 MaiBot 的 TTL）。 */
const TERM_TTL_MS = 60 * 1000;
let termCache = { at: 0, key: '', terms: [] };

function cacheKeyOf(opts) {
  return `${opts.group ? 1 : 0}${opts.wiki ? 1 : 0}${opts.minChars}|${opts.maxTermChars}`;
}

function clipText(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const cap = Math.max(8, Number(max) || 60);
  if (s.length <= cap) return s;
  return `${s.slice(0, cap)}…`;
}

/** 释义取第一句：后面的用法/出处对"看懂这句在说什么"没有帮助。 */
function firstSentence(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const m = s.match(/^[^。！？!?；;\n]{2,200}/);
  return (m ? m[0] : s).trim();
}

/**
 * 示范回法（「可回」）。
 *
 * ① 优先抠**紧跟在回复动词后面**的引号（回复/回/说/表示/发…）—— 词条正文常写成
 *    「当对方…时，可以直接回复“典”」。只认动词后面的，因为单纯的第一个引号不可靠：
 *    「暴走漫画，简称“暴漫”，又有“哏漫”…」抠出来是别名，不是回话。
 * ② 抠不到就退回词条本身 —— 大多数梗（尊嘟假嘟/绝绝子/栓Q）本来就是一句能直接回的话。
 *    但名词类标题（…梗/文化/漫画/表情包）回出去像报菜名，宁可不给。
 * ③ 都没有就返回 '' —— 不硬编台词（这层的纪律是「只给参考，不给台词」）。
 */
function replySample(text, term = '') {
  const s = String(text || '').replace(/\s+/g, ' ');
  const re = /(?:回复|回一句|回|说|表示|打出|发|刷)[：:，, ]*[“"「『']([^”"」』'\n]{1,24})[”"」』']/;
  const m = s.match(re);
  if (m) {
    const v = m[1].trim();
    // 「当…」「如果…」这类是条件不是回话。
    if (v && !/^(?:当|如果|假如|比如|例如|如|若)/.test(v)) return v;
  }
  const t = String(term || '').trim();
  if (t && t.length <= 10 && !/[，。！？、\s]/.test(t)
    && !/(?:梗|文化|漫画|表情|图片|视频|事件|系列|主义|游戏|歌曲|电影|动画|节目|圈子|运动)$/.test(t)) {
    return t;
  }
  return '';
}

function buildTerms(opts) {
  const key = cacheKeyOf(opts);
  const now = Date.now();
  if (termCache.key === key && now - termCache.at < TERM_TTL_MS) return termCache.terms;

  const map = new Map(); // term → { term, meaning, reply, source, group }
  const add = (term, meaning, source, group, usage = '') => {
    const t = String(term || '').trim();
    if (t.length < opts.minChars || t.length > opts.maxTermChars) return;
    if (!String(meaning || '').trim()) return;
    const prev = map.get(t);
    // 群梗优先于梗百科：本群人工确认过的用法比百科的通用解释更贴。
    if (prev && prev.source === '群梗') return;
    map.set(t, {
      term: t,
      meaning: String(meaning).trim(),
      reply: replySample(usage, t),
      source,
      group
    });
  };

  if (opts.group) {
    const list = listMemes();
    for (let i = 0; i < list.length; i += 1) {
      const e = list[i];
      const meaning = firstSentence(e.meaning);
      // group = 词条身份：同一个词条的 key 与它的各个别名是一个意思，
      // 匹配结果里只该出现一条（判据见 collectJargon 里的去重）。
      const g = `m${i}:${e.key}`;
      add(e.key, meaning, '群梗', g, e.meaning);
      for (const a of Array.isArray(e.aliases) ? e.aliases : []) add(a, meaning, '群梗', g, e.meaning);
    }
  }
  if (opts.wiki) {
    const wiki = loadWiki();
    const items = Array.isArray(wiki?.items) ? wiki.items : [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      const t = String(it?.t || it?.title || '').trim();
      const u = it?.u || it?.meaning || it?.desc || '';
      const meaning = firstSentence(u);
      const g = `w${i}:${t}`;
      add(t, meaning, '梗百科', g, u);
      // 别名也参与匹配（"暴漫"→"暴走漫画"、"yyds"→"YYDS"），但和标题算同一条。
      for (const a of Array.isArray(it?.a) ? it.a : []) add(a, meaning, '梗百科', g, u);
    }
  }

  const terms = [...map.values()];
  termCache = { at: now, key, terms };
  return terms;
}

/**
 * 单字词条的**常见复合词**黑名单 —— 单字梗几乎都嵌在别的词里出现，纯边界匹配会全漏。
 *
 * 踩过的坑：`太典了`（3 个字，真的在玩梗）以前判不中，因为「典」前后都是汉字。
 * 而放宽成 includes 又会把「经典」「草原」「快乐」全当梗查一遍。
 *
 * 所以判定顺序是：**先把这些复合词从文本里剔掉，再看那个单字还在不在**。
 *   「这个很经典」→ 剔掉「经典」→ 没了 → 不命中 ✔
 *   「太典了」   → 剔不掉什么 → 还有「典」 → 命中 ✔
 *
 * 新加单字梗时**必须**同时想清楚它有哪些常见搭配：表里没有的单字退回严格的
 * "前后不是汉字"判定（宁可漏，不要错）。这张表是白名单式的，故意不追求完备。
 */
const SINGLE_NEGATIVES = Object.freeze({
  典: ['经典', '词典', '典故', '典型', '法典', '庆典', '典雅', '典籍', '恩典'],
  草: ['草原', '草莓', '起草', '草案', '草稿', '草率', '草木', '药草', '水草', '草根', '花草', '草地', '稻草', '烟草'],
  乐: ['快乐', '音乐', '乐团', '娱乐', '乐园', '乐意', '乐器', '乐观', '欢乐', '游乐', '乐子', '乐趣', '乐评'],
  急: ['着急', '紧急', '急诊', '加急', '急事', '焦急', '急切', '急需', '急救', '急促', '急转'],
  绷: ['绷带', '紧绷', '绷紧'],
  笑: ['笑容', '笑话', '微笑', '搞笑', '笑声', '玩笑', '可笑', '嘲笑', '笑点', '说笑']
});

/**
 * 单个词是否出现在文本里。
 *
 * 两个字以上直接 includes（"绷不住了"不会误伤谁）；
 * 单字先剔掉常见复合词（SINGLE_NEGATIVES）再看剩余文本里有没有它。
 * 表里没有的单字退回严格边界判定 —— 宁可漏，不要错。
 */
export function hit(hay, term) {
  const h = String(hay || '');
  const t = String(term || '');
  if (!h || !t) return false;
  // 纯 ASCII 词条（YYDS / yyds / kskbl）不分大小写：没人会严格照标题的写法打。
  // 只对两字以上生效 —— 单字还得走下面的严格边界（`.` 这种不能被当成通配）。
  if (t.length >= 2) {
    if (/^[\x20-\x7e]+$/.test(t)) return h.toLowerCase().includes(t.toLowerCase());
    return h.includes(t);
  }
  const negatives = SINGLE_NEGATIVES[t];
  if (Array.isArray(negatives) && negatives.length) {
    let rest = h;
    for (const w of negatives) {
      if (rest.includes(w)) rest = rest.split(w).join('｜');
    }
    return rest.includes(t);
  }
  const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\u4e00-\\u9fa5A-Za-z0-9])${esc}([^\\u4e00-\\u9fa5A-Za-z0-9]|$)`).test(h);
}

/** 段头。任何"参考释义"类的块都必须带这段免责 —— 否则模型会把它当成本群共识去科普。 */
const JARGON_HEAD =
  '【这批消息里出现的梗词】命中是想让你把话接住，不是讲词条：'
  + '照「可回」接一句短的（没有「可回」就按释义的意思接），释义只用来判断对方在说什么——'
  + '不一定对得上这个群的用法，别把释义念出来、别说"我查了一下"、别科普出处；'
  + '只有对方明确问"这是什么梗"才解释，一两句。';

/**
 * 匹配结果 → 提示词段。没命中返回 ''（整段不出现，不是空段）。
 */
export function buildJargonBlock(matches = [], {
  perItemChars = JARGON_DEFAULTS.perItemChars,
  perReplyChars = JARGON_DEFAULTS.perReplyChars
} = {}) {
  const list = (Array.isArray(matches) ? matches : [])
    .filter((m) => m && m.term && m.meaning)
    .map((m) => ({
      term: m.term,
      meaning: clipText(m.meaning, perItemChars),
      reply: m.reply ? clipText(m.reply, perReplyChars) : ''
    }));
  if (!list.length) return '';
  return [
    JARGON_HEAD,
    ...list.map((m) => `- ${m.term}：${m.meaning}${m.reply ? `｜可回：${m.reply}` : ''}`)
  ].join('\n');
}

/**
 * 一站式：吃「这批消息」，吐提示词段。空串 = 整段不出现。全程 fail-open。
 *
 * @param entries 待处理的消息（store 条目，含 { text, self }）
 * @param opts    { cfg } —— cfg 就是 config.jargon 段
 */
export function collectJargon(entries = [], { cfg = null } = {}) {
  try {
    const c = { ...JARGON_DEFAULTS, ...(cfg && typeof cfg === 'object' ? cfg : {}) };
    if (c.enabled === false) return '';
    const list = Array.isArray(entries) ? entries : [];
    if (!list.length) return '';
    const scan = list.slice(-Math.max(1, Number(c.maxScan) || JARGON_DEFAULTS.maxScan));
    // 只扫**别人的**话：自己刚说过的词不需要再被解释一遍（而且自己说的话本来就在
    // 【过去状态】里，再匹配一遍等于自我暗示"我刚用了个新梗"）。
    const texts = scan.filter((m) => m && m.self !== true).map((m) => String(m.text ?? ''));
    if (!texts.length) return '';
    const opts = {
      group: c.group !== false,
      wiki: c.wiki !== false,
      minChars: Math.max(1, Number(c.minChars) || 1),
      maxTermChars: Math.max(2, Number(c.maxTermChars) || JARGON_DEFAULTS.maxTermChars)
    };
    const terms = buildTerms(opts);
    if (!terms.length) return '';

    const found = [];
    for (const t of terms) {
      let count = 0;
      let first = -1;
      for (let i = 0; i < texts.length; i++) {
        if (!hit(texts[i], t.term)) continue;
        count += 1;
        if (first < 0) first = i;
        if (count >= 2 && first >= 0) break; // 计数只用于排序，两条够排了
      }
      if (count > 0) found.push({ ...t, count, first, len: t.term.length });
    }
    if (!found.length) return '';
    // 同一个词条只留一条：群梗的 key 与别名是同一个意思（"绷不住了"和"绷不住"、
    // "典"和"太典了"），两个词形都命中就只该出现一行 —— 否则四行里三行在说同一件事。
    // 留**命中次数最多**的那个词形；一样多时留更长的（更具体、更像原话）。
    const byGroup = new Map();
    for (const f of found) {
      const g = f.group || f.term;
      const prev = byGroup.get(g);
      if (!prev || f.count > prev.count || (f.count === prev.count && f.len > prev.len)) byGroup.set(g, f);
    }
    const uniq = [...byGroup.values()];
    // 排序：出现得多的先看；同样多的，早出现的先看；再同则词长的先看。
    uniq.sort((a, b) => (b.count - a.count) || (a.first - b.first) || (b.len - a.len));
    const limit = Math.max(1, Number(c.limit) || JARGON_DEFAULTS.limit);
    return buildJargonBlock(uniq.slice(0, limit), {
      perItemChars: c.perItemChars,
      perReplyChars: c.perReplyChars
    });
  } catch {
    return ''; // 这层坏了就当没有，绝不影响本轮出不出声
  }
}

/** 测试用：清掉词表缓存（改了数据文件之后要能立刻看到）。 */
export function _resetJargonCache() {
  termCache = { at: 0, key: '', terms: [] };
}
