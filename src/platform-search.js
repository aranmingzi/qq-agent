// 多平台查梗 / 查人 / 查事（2026-11-05）
//
// 为什么要有这一层：原来的 web_search 是「全网」搜索 —— 一个刚在抖音/B站火起来两天的梗，
// 百科词条还没有、通用搜索也还没收录，模型就只能硬猜。而群友聊的那个主播、那场比赛、
// 那个"今天那个事"，恰恰只在站内有人讲（弹幕、评论区、UP主解说、微博现场）。
//
// 三条边界：
//   1. **站内接口优先**：B站 有公开搜索接口（video / bili_user 两种），微博有 m.weibo.cn 搜索，
//      能拿到真数据（标题 / UP主 / 播放量 / 原帖 / 点赞数），比"site: 过滤"准得多。
//   2. **拿不到就老实说拿不到**：抖音站内搜索要登录签名，我们没有 —— 只能给热榜 + 全网收录，
//      并且把这件事写进 note。绝不把「没查到」渲染成「查到了」。
//   3. **永不抛错给工具层**：这里每个函数都返回结构体，失败带 error/note；
//      工具层再决定是说"换平台"还是"如实说不懂"。超时/风控/解析失败都算正常结果。
//
// 已知坑（写下来免得下次重踩）：
//   · B站搜索接口不带 cookie 一律 412。cookie 由 link-audio.biliCookie() 提供
//     （访问一次首页拿 buvid3 + b_nut），这里动态 import，避免测试时把 yt-dlp 那条链拖进来。
//   · B站搜索**搜不到时不会返回空**，而是塞一堆"相关推荐"：只靠 tag 沾边、或者只对上一个字
//     （拿"一个根本不存在的词"去搜，它也能靠一个"梗"字凑出四条）。所以命中判定只认硬证据 ——
//     标题里的 <em> 高亮片段（B站自己标的命中词）得是查询的一部分且至少两个字，或者 UP主名命中；
//     其余一律当相关推荐丢掉，让上层退到「全网收录」，绝不拿错的视频当事实讲。
//   · B站这个接口的总数上限是 1000（50 页 × 20 条），再大也只报 1000 —— 别把天花板当"共约 1000 条"。
//   · 站内搜索会插恰饭广告位（is_union_video=1），当资料用会被带偏，直接跳过。
//   · 微博 m.weibo.cn 的 containerid 要整体 URL 编码（`100103type=1&q=词`），只编码词是查不到的。

import { sanitizeQuery } from './web-search.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BILI_SEARCH = 'https://api.bilibili.com/x/web-interface/search/type';
const BILI_RANKING = 'https://api.bilibili.com/x/web-interface/ranking/v2';
const WEIBO_SEARCH = 'https://m.weibo.cn/api/container/getIndex';
const WEIBO_HOT = 'https://weibo.com/ajax/side/hotSearch';
const ZHIHU_HOT = 'https://www.zhihu.com/api/v3/feed/topstory/hot-lists/total';
const DOUYIN_HOT = 'https://www.iesdouyin.com/web/api/v2/hotsearch/billboard/word/';

/**
 * 平台表。`site` 用于「通用搜索引擎 + site:」的兜底；`native` 说什么都没有时别浪费时间：
 *   video = 有站内搜索（视频）；post = 有站内搜索（帖子）；'' = 只能热榜 / site: 兜底。
 */
export const PLATFORMS = {
  bilibili: { label: 'B站', site: 'bilibili.com', native: 'video' },
  douyin: { label: '抖音', site: 'douyin.com', native: '' },
  weibo: { label: '微博', site: 'weibo.com', native: 'post' },
  zhihu: { label: '知乎', site: 'zhihu.com', native: '' },
  xiaohongshu: { label: '小红书', site: 'xiaohongshu.com', native: '' },
  kuaishou: { label: '快手', site: 'kuaishou.com', native: '' },
  tieba: { label: '贴吧', site: 'tieba.baidu.com', native: '' }
};

/** 模型爱写的口头叫法（"去B站查查""上抖音看看"）。 */
const ALIASES = {
  b站: 'bilibili', 哔哩哔哩: 'bilibili', bili: 'bilibili', 小破站: 'bilibili', blbl: 'bilibili', bilibili视频: 'bilibili',
  抖音: 'douyin', 抖音短视频: 'douyin', dy: 'douyin', 抖: 'douyin', 抖音热榜: 'douyin',
  微博: 'weibo', 新浪微博: 'weibo', 微博热搜: 'weibo', wb: 'weibo',
  知乎: 'zhihu', 知乎热搜: 'zhihu',
  小红书: 'xiaohongshu', xhs: 'xiaohongshu', 红薯: 'xiaohongshu',
  贴吧: 'tieba', 百度贴吧: 'tieba',
  快手: 'kuaishou', ks: 'kuaishou'
};

/**
 * 把模型给的值归一成平台 key。
 * @returns {string} 平台 key；'auto' / 'all' / 认不出来 → 空串（= 走原来的全网搜索）
 */
export function normalizePlatform(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw === 'auto' || raw === 'all' || raw === 'web' || raw === '全网') return '';
  if (PLATFORMS[raw]) return raw;
  const hit = ALIASES[raw];
  if (hit) return hit;
  // "bilibili.com" / "www.douyin.com" 这种带域名的写法也认
  for (const [key, def] of Object.entries(PLATFORMS)) {
    if (raw === def.site || raw.endsWith('.' + def.site)) return key;
  }
  return '';
}

/** 平台中文名（认不出来就原样回）。 */
export function platformLabel(platform) {
  return PLATFORMS[platform]?.label || String(platform || '');
}

/** 通用搜索引擎的站点限定写法；认不出来的平台不加 site:（宁可搜全网，也别搜一个不存在的站）。 */
export function scopedQuery(query, platform) {
  const site = PLATFORMS[platform]?.site || '';
  const q = String(query ?? '').trim();
  return site ? `${q} site:${site}` : q;
}

// ── 小工具 ─────────────────────────────────────────────────────────────

function clamp(n, lo, hi) {
  const v = Number(n);
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

/** 去 HTML 标签 + 实体（B站标题里的 <em class="keyword">、微博正文里的 <a>）。 */
function strip(html) {
  return String(html ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cut(s, n) {
  const t = strip(s);
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 万/亿这种口语单位，模型和人看着都比 1234567 直观。 */
function hotText(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1e8) return (n / 1e8).toFixed(1).replace(/\.0$/, '') + '亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
  return String(Math.round(n));
}

async function getJson(url, { headers = {}, timeout = 8000, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, {
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9', ...headers },
    signal: AbortSignal.timeout(timeout)
  });
  if (res.status === 412) {
    const e = new Error('412 风控');
    e.code = 412;
    throw e;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ── B站 ────────────────────────────────────────────────────────────────

let _lastBiliAt = 0;
let BILI_MIN_GAP = 1200;

/**
 * 清掉节流状态（测试用）。
 * @param {{gap?:number}} o gap 传了就换掉最小间隔（测试里设 0，免得每个用例干等 1.2 秒）
 */
export function _resetForTest({ gap } = {}) {
  _lastBiliAt = 0;
  if (gap !== undefined) BILI_MIN_GAP = Math.max(0, Number(gap) || 0);
}

/**
 * B站站内搜索（真接口）。
 *
 * @param {string} keyword
 * @param {object} o
 * @param {'video'|'user'} o.type   video=搜视频，user=搜 UP主/用户（查"这人是谁"就用这个）
 * @param {number} o.limit          返回条数（1~8）
 * @param {Function} o.getCookie    async ({force}) => cookie 串；不传就去 link-audio 拿
 * @param {Function} o.fetchImpl
 * @returns {Promise<{platform:string, kind:string, query:string, results:object[], note?:string, error?:string}>}
 */
export async function biliSearch(keyword, o = {}) {
  const kw = sanitizeQuery(keyword);
  const kind = o.type === 'user' ? 'user' : 'video';
  const limit = clamp(o.limit ?? 6, 1, 8);
  const fetchImpl = o.fetchImpl || fetch;
  const out = { platform: 'bilibili', kind, query: kw, results: [] };
  if (!kw) return { ...out, error: '查询词为空' };

  const getCookie = typeof o.getCookie === 'function' ? o.getCookie : defaultCookie;
  const url = `${BILI_SEARCH}?search_type=${kind === 'user' ? 'bili_user' : 'video'}&keyword=${encodeURIComponent(kw)}&page=1`;

  let json = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // 全局最小间隔：连着查两三次必 412（实测），宁可慢 1 秒也别把窗口打红。
    const gap = BILI_MIN_GAP - (Date.now() - _lastBiliAt);
    if (gap > 0) await new Promise((r) => setTimeout(r, gap));
    _lastBiliAt = Date.now();
    let cookie = '';
    try { cookie = String((await getCookie({ force: attempt > 0 })) || ''); } catch { cookie = ''; }
    try {
      json = await getJson(url, {
        headers: { referer: 'https://search.bilibili.com/', ...(cookie ? { cookie } : {}) },
        fetchImpl,
        timeout: 9000
      });
      // 风控在业务层也可能是 -412 而不是 HTTP 412
      if (json?.code === -412) {
        out.error = 'B站风控（412）';
        json = null;
        continue;
      }
      delete out.error;  // 前一次的风控错误不该跟着成功结果一起返回
      break;
    } catch (error) {
      out.error = error?.code === 412 ? 'B站风控（412）' : String(error?.message ?? error);
      json = null;
    }
  }

  if (!json) {
    return { ...out, error: out.error || 'B站搜索没有响应', note: '可以直接换 douyin/weibo 查，或者用 platform=auto 走全网。' };
  }
  if (json.code !== 0 || !json.data) {
    return { ...out, error: json.message || `B站返回 code=${json.code}`, note: '这个说法在 B站站内搜不到；换个更正式的名字（全名 / 作品名 / 队伍名）再试一次。' };
  }

  const list = Array.isArray(json.data.result) ? json.data.result : [];
  const total = Number(json.data.numResults) || list.length;

  if (kind === 'user') {
    out.results = list.slice(0, limit).map((u) => ({
      name: strip(u.uname),
      uid: String(u.mid ?? ''),
      url: u.mid ? `https://space.bilibili.com/${u.mid}` : '',
      fans: hotText(u.fans),
      videos: Number(u.videos) || 0,
      sign: cut(u.usign, 60),
      official: u.official_verify?.type === 1 ? cut(u.official_verify?.desc, 30) : ''
    })).filter((u) => u.name && u.url);
  } else {
    // 站内搜索的"命中"必须是真的命中。B站搜不到时**照样返回一屏相关推荐**：
    // 只靠 tag 沾边、或者只对上一个字（查"不存在的词"它都能靠一个"梗"字凑出四条）。
    // 这些混进结果里，模型拿去就会拿错的视频当事实讲 —— 所以先按下面的证据筛，再切片。
    const minLen = kw.length <= 1 ? 1 : 2;
    const tokens = kw.split(/\s+/).filter((t) => t.length >= minLen);
    for (const v of list) {
      // 恰饭广告位（is_union_video=1）是买来的位置，不是搜索结果
      if (Number(v.is_union_video) === 1) continue;
      const rawTitle = String(v.title ?? '');
      // 高亮 <em> 是 B站自己认的"命中片段"——剥标签之前先抠出来，这是唯一硬证据
      const marks = [...rawTitle.matchAll(/<em[^>]*>([\s\S]*?)<\/em>/g)]
        .map((m) => strip(m[1]))
        .filter(Boolean);
      const author = strip(v.author);
      // 光"片段是查询的一部分"不够：长查询会被 B站拆成碎片，"一个根本不存在的梗xyzzy"
      // 能命中"的梗""根本不存在""梗梗"—— 那全是推荐位。所以片段还得覆盖这个词的大半，
      // 或者正好是它的开头（"原神7.3" 匹配"原神"）。
      const direct = marks.some((m) => m.length >= minLen && tokens.some((t) => {
        if (!t.includes(m)) return false;
        return m.length >= Math.max(minLen, Math.ceil(t.length * 0.5)) || t.startsWith(m);
      })) || (author && author.includes(kw));
      if (!direct) continue;
      const url = v.bvid ? `https://www.bilibili.com/video/${v.bvid}` : strip(v.arcurl).replace(/^\/\//, 'https://');
      if (!url) continue;
      out.results.push({
        title: cut(rawTitle, 80),
        author,
        url,
        play: hotText(v.play),
        danmaku: hotText(v.danmaku),
        duration: strip(v.duration),
        published: Number(v.pubdate) ? new Date(Number(v.pubdate) * 1000).toISOString().slice(0, 10) : '',
        snippet: cut(v.description, 70)
      });
      if (out.results.length >= limit) break;
    }
  }

  // 总数：B站这个接口的上限就是 1000（50 页 × 20 条），再多也只报 1000。
  // 原样写"共约 1000 条"等于把天花板当数据，所以按档位说。
  if (out.results.length && kind === 'user') {
    // 账号列表同样是 1000 封顶，别把天花板当"共约 1000 个账号"
    out.note = total >= 1000
      ? `B站站内同名/相关账号很多（接口只报到 1000 就封顶），下面是前 ${out.results.length} 个；空间页里能看到他发过什么、最近在带什么梗。`
      : `B站站内共约 ${total} 个账号，下面是前 ${out.results.length} 个；空间页里能看到他发过什么、最近在带什么梗。`;
  } else if (out.results.length) {
    out.note = total >= 1000
      ? `B站站内命中很多（接口只报到 1000 就封顶），下面是按相关度取的前 ${out.results.length} 条；播放量高的那条通常讲得最全，想真弄懂就 watch_video 打开它。`
      : `B站站内共约 ${total} 条，下面是前 ${out.results.length} 条；播放量高的那条通常讲得最全，想真弄懂就 watch_video 打开它。`;
  } else {
    out.note = 'B站站内没有标题/简介直接命中的视频 —— 它给的那一屏"相关推荐"（只靠标签沾边、或只对上一个字）跟这个词没关系，已经丢掉了。换个说法（全名 / 番剧名 / 队伍名 / 加"梗"字）再搜，或者看下面的全网收录。';
  }
  return out;
}

async function defaultCookie({ force = false } = {}) {
  try {
    const mod = await import('./link-audio.js');
    return String((await mod.biliCookie({ force })) || '');
  } catch {
    return '';
  }
}

// ── 微博 ───────────────────────────────────────────────────────────────

/**
 * 微博搜索（m.weibo.cn 公开接口，不用登录）。
 * 拿的是**原帖正文**：比通用搜索的摘要更接近"群里在传的那个说法"。
 */
export async function weiboSearch(keyword, o = {}) {
  const kw = sanitizeQuery(keyword);
  const limit = clamp(o.limit ?? 5, 1, 10);
  const fetchImpl = o.fetchImpl || fetch;
  const out = { platform: 'weibo', kind: 'post', query: kw, results: [] };
  if (!kw) return { ...out, error: '查询词为空' };

  const container = encodeURIComponent(`100103type=1&q=${kw}`);
  const url = `${WEIBO_SEARCH}?containerid=${container}&page_type=searchall&page=1`;
  let json = null;
  try {
    json = await getJson(url, { headers: { referer: 'https://m.weibo.cn/' }, fetchImpl, timeout: 9000 });
  } catch (error) {
    return { ...out, error: `微博搜索没通（${error?.message ?? error}）` };
  }

  const posts = [];
  const walk = (cards) => {
    for (const c of Array.isArray(cards) ? cards : []) {
      if (c?.mblog) posts.push(c.mblog);
      if (Array.isArray(c?.card_group)) walk(c.card_group);
    }
  };
  walk(json?.data?.cards);

  out.results = posts
    .filter((m) => m && (m.text || m.longText?.longTextContent))
    .slice(0, limit)
    .map((m) => ({
      text: cut(m.longText?.longTextContent || m.text, 110),
      user: strip(m.user?.screen_name),
      at: strip(m.created_at),
      likes: Number(m.attitudes_count) || 0,
      url: m.id ? `https://m.weibo.cn/detail/${m.id}` : ''
    }))
    .filter((m) => m.text);

  out.note = out.results.length
    ? '这是微博上的原帖，能看出这事什么时候开始传、谁在说；细节还是得看正文/评论。'
    : '微博没搜到。事件名换个说法（官方叫法 / 热搜词）再试，或者用 hot_board 看微博热搜上怎么写的。';
  return out;
}

// ── 热榜 ───────────────────────────────────────────────────────────────

/**
 * 各平台热榜/热搜。
 *
 * @param {'all'|'weibo'|'zhihu'|'bilibili'|'douyin'} platform
 * @returns {Promise<{platform:string, sections?:object[], items?:object[], note?:string}>}
 */
export async function hotBoard(platform = 'all', o = {}) {
  const limit = clamp(o.limit ?? 10, 3, 20);
  const targets = [];
  const want = String(platform || 'all').toLowerCase();
  if (want === 'all' || !want) {
    targets.push('weibo', 'zhihu', 'bilibili');
  } else {
    const p = normalizePlatform(want);
    targets.push(p || 'weibo');
  }

  const runs = await Promise.all(targets.map((p) => hotOne(p, { limit, fetchImpl: o.fetchImpl })));
  if (targets.length === 1) {
    const one = runs[0];
    return { platform: one.platform, items: one.items, ...(one.error ? { error: one.error } : {}), ...(one.note ? { note: one.note } : {}) };
  }
  const sections = runs.map((r) => ({
    platform: r.platform,
    label: platformLabel(r.platform),
    items: r.items,
    ...(r.error ? { error: r.error } : {})
  }));
  const alive = sections.filter((s) => s.items.length);
  return {
    platform: 'all',
    sections: alive.length ? alive : sections,
    note: alive.length ? '榜上有的说明是这两天正热的事；榜上没有，可能已经过气或者还没出圈。' : '几个热榜都没拿到，直接 web_search 搜关键词吧。'
  };
}

async function hotOne(platform, { limit = 10, fetchImpl = fetch } = {}) {
  try {
    if (platform === 'weibo') return { platform, items: await weiboHot({ limit, fetchImpl }) };
    if (platform === 'zhihu') return { platform, items: await zhihuHot({ limit, fetchImpl }) };
    if (platform === 'bilibili') return { platform, items: await biliHot({ limit, fetchImpl }) };
    if (platform === 'douyin') return { platform, items: await douyinHot({ limit, fetchImpl }) };
    return { platform, items: [], error: '这个平台没有热榜接口' };
  } catch (error) {
    return { platform, items: [], error: String(error?.message ?? error) };
  }
}

async function weiboHot({ limit, fetchImpl }) {
  const json = await getJson(WEIBO_HOT, { headers: { referer: 'https://weibo.com/' }, fetchImpl, timeout: 7000 });
  const list = json?.data?.realtime;
  if (!Array.isArray(list)) throw new Error('微博热搜结构变了');
  return list
    .filter((x) => x && !x.is_ad && (x.word || x.word_scheme || x.note))
    .slice(0, limit)
    .map((x, i) => ({
      rank: i + 1,
      title: strip(x.word_scheme || x.word),
      hot: hotText(x.num ?? x.raw_hot),
      tag: strip(x.note)
    }))
    .filter((x) => x.title);
}

async function zhihuHot({ limit, fetchImpl }) {
  const json = await getJson(`${ZHIHU_HOT}?limit=${limit}`, { headers: { referer: 'https://www.zhihu.com/hot' }, fetchImpl, timeout: 7000 });
  const list = json?.data;
  if (!Array.isArray(list)) throw new Error('知乎热榜结构变了');
  return list.slice(0, limit).map((d, i) => {
    const t = d?.target || {};
    const title = strip(t.title_area?.text || t.title);
    const qid = Number(t.id) || Number(t.question?.id) || 0;
    return {
      rank: i + 1,
      title,
      hot: strip(t.metrics_area?.text || ''),
      summary: cut(t.excerpt_area?.text || d.detail_text, 60),
      url: qid ? `https://www.zhihu.com/question/${qid}` : ''
    };
  }).filter((x) => x.title);
}

async function biliHot({ limit, fetchImpl }) {
  const json = await getJson(`${BILI_RANKING}?rid=0&type=all`, { headers: { referer: 'https://www.bilibili.com/' }, fetchImpl, timeout: 7000 });
  const list = json?.data?.list;
  if (!Array.isArray(list)) throw new Error('B站排行榜结构变了');
  return list.slice(0, limit).map((v, i) => ({
    rank: i + 1,
    title: cut(v.title, 70),
    up: strip(v.owner?.name),
    play: hotText(v.stat?.view),
    url: v.bvid ? `https://www.bilibili.com/video/${v.bvid}` : ''
  })).filter((x) => x.title);
}

async function douyinHot({ limit, fetchImpl }) {
  // 抖音的站内搜索要登录签名，热榜这个老接口还开着；拿不到就明说，别编。
  const json = await getJson(DOUYIN_HOT, { headers: { referer: 'https://www.douyin.com/' }, fetchImpl, timeout: 7000 });
  const list = json?.word_list || json?.data?.word_list;
  if (!Array.isArray(list)) throw new Error('抖音热榜结构变了');
  return list.slice(0, limit).map((w, i) => ({
    rank: i + 1,
    title: strip(w.word),
    hot: hotText(w.hot_value),
    tag: strip(w.label || w.sentence_tag)
  })).filter((x) => x.title);
}

// ── 统一入口 ───────────────────────────────────────────────────────────

/**
 * 按平台查一个词。给工具层用的唯一入口。
 *
 * 顺序：站内接口（B站 / 微博）→ 站内没结果就退回「通用搜索 + site:」→ 都没有就如实说。
 *
 * @param {string} keyword
 * @param {object} o
 * @param {string} o.platform           normalizePlatform 已归一过的 key
 * @param {'video'|'user'} o.type       B站专用
 * @param {number} o.limit
 * @param {Function} o.search           async (query) => {query, results}; 走到兜底时才用（由工具层注入，带 provider 策略）
 * @returns {Promise<object|null>}      platform 认不出来时返回 null（= 走全网搜索）
 */
export async function platformSearch(keyword, o = {}) {
  const kw = sanitizeQuery(keyword);
  const platform = normalizePlatform(o.platform);
  if (!platform) return null;
  const label = platformLabel(platform);
  const limit = clamp(o.limit ?? 6, 1, 8);
  const search = typeof o.search === 'function' ? o.search : null;

  if (!kw) return { platform, query: '', results: [], error: '查询词为空' };

  let native = null;
  if (platform === 'bilibili') native = await biliSearch(kw, { type: o.type, limit, fetchImpl: o.fetchImpl, getCookie: o.getCookie });
  else if (platform === 'weibo') native = await weiboSearch(kw, { limit, fetchImpl: o.fetchImpl });
  else if (platform === 'douyin') {
    // 先看一眼是不是热榜上的事 —— 比搜全网准，而且不用猜关键词。
    let hot = [];
    try { hot = await douyinHot({ limit: Math.min(limit, 10), fetchImpl: o.fetchImpl }); } catch { hot = []; }
    const hit = hot.filter((x) => x.title.includes(kw) || (kw.length >= 3 && kw.includes(x.title)));
    if (hit.length) {
      return { platform, query: kw, kind: 'hot', results: hit, note: '这个词正在抖音热榜上；点开看看是哪个视频在带（抖音站内搜索我们拿不到，热榜和全网收录是有的）。' };
    }
    native = { platform, query: kw, results: [], note: '抖音热榜上没有这个词。' };
  }

  if (native?.results?.length) return native;

  // 站内没结果 / 平台没有站内接口 → 通用搜索 + site: 兜底
  if (search) {
    try {
      const r = await search(scopedQuery(kw, platform));
      const results = (r?.results || []).slice(0, limit);
      if (results.length) {
        return {
          platform,
          query: kw,
          kind: 'site',
          engine: r.engine || '',
          results,
          note: `${label}站内${native?.error ? '接口没通' : '没直接命中'}，下面是全网收录的${label}页面；`
            + '点进去看正文，别只信标题。'
        };
      }
    } catch (error) {
      return {
        platform,
        query: kw,
        results: [],
        error: `${label}站内和全网收录都没查成：${error?.message ?? error}`
      };
    }
  }

  return {
    ...(native || {}),
    platform,
    query: kw,
    results: [],
    note: `在${label}没查到这个说法。换个平台（douyin / weibo / zhihu）或换个关键词再搜一次；实在没有就如实说不懂。`
  };
}