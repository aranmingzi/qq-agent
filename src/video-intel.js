// 看视频：群友甩一个视频链接，先把它变成「能读的材料」，再让模型说人话总结。
//
// 为什么要有这一层（而不是把链接丢给模型自己编）：
//   模型拿到的只有一个 URL，它要么编造内容（最糟），要么老实说"我看不了"。
//   真正能拿到的是**这层代码去抓的材料**：标题/简介/UP主/章节/字幕/弹幕/热评/关键帧画面。
//   材料的多少决定总结能说到几分 —— 所以每一步都记进 intel.materials / intel.missing，
//   最后总结不出来时，说清楚"缺什么"，而不是糊一句"大概是个讲XX的视频"。
//
// 三条硬规矩：
//   1. 只认材料，不编内容。材料只有标题时，总结必须说"只看到标题，内容猜不准"。
//   2. 缺材料要留痕（intel.missing），不许静默降级 —— 否则"总结得挺像"其实全是模型脑补。
//   3. 每一步都能单独失败。字幕拿不到不影响弹幕，弹幕拿不到不影响标题；
//      最后只要还有一点点材料就返回，全没有才算失败。
//
// 站点顺序（实测，见 docs/视频理解-2026-10-22.md）：
//   · B站  → 官方 API 最快最全（view / player/v2 / 弹幕 / 热评 / 标签）
//             ⚠️ AI 字幕要登录（player/v2 的 need_login_subtitle），匿名拿不到，别硬试。
//   · 其余（YouTube / 抖音 / 西瓜 / 微博 / A站…）→ yt-dlp -J（有字幕轨就顺下来）
//   · 都不行 → 抓页面 og:title / og:description 兜底（只够说"这是个什么标题的视频"）

import fs from 'node:fs';
import path from 'node:path';
import { getConfig, DATA_DIR } from './config.js';
import { readJsonSafe, writeJsonAtomic } from './json-store.js';
import { chatCompletion } from './llm.js';
import { validateFetchUrl } from './safe-fetch.js';
import { resolveFfmpeg, runProc } from './media-tools.js';
import { classifyUrl, biliCookie, ytdlpJson, ytdlpDownload } from './link-audio.js';
import { analyzeWithQwenVision, qwenVisionInfo } from './qwen-vision.js';
import { transcribeVideo, needsFramesFor, transcriptConfig, speechCharsPerMinute } from './video-transcript.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 抓过的视频存这里（同一个链接被转好几遍时不用重复抓）
const CACHE_FILE = path.join(DATA_DIR, 'video-cache.json');
const FRAME_DIR = path.join(DATA_DIR, 'video', 'frames');

// ── 小工具 ─────────────────────────────────────────────────────────────

/** 数字兜底。⚠️ Number('') / Number(null) 都是 0 —— 先判空，否则缺省字段会静默变 0。 */
function num(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

/** 秒 → mm:ss（超过一小时给 h:mm:ss）。 */
export function mmss(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = String(m).padStart(h > 0 ? 2 : 1, '0');
  return h > 0 ? `${h}:${mm}:${String(r).padStart(2, '0')}` : `${mm}:${String(r).padStart(2, '0')}`;
}

function hostSite(host) {
  const h = String(host || '').toLowerCase();
  if (/bilibili\.com|b23\.tv|bili2233\.cn/.test(h)) return 'bilibili';
  if (/acfun\.cn/.test(h)) return 'acfun';
  if (/youtube\.com|youtu\.be/.test(h)) return 'youtube';
  if (/douyin\.com|iesdouyin\.com/.test(h)) return 'douyin';
  if (/kuaishou\.com|chenzhongtech/.test(h)) return 'kuaishou';
  if (/ixigua\.com/.test(h)) return 'ixigua';
  if (/v\.qq\.com/.test(h)) return '腾讯视频';
  if (/xiaohongshu\.com|xhslink\.com/.test(h)) return '小红书';
  if (/weibo\.com|weibo\.cn/.test(h)) return '微博';
  return h || '未知站点';
}

// ── 配置 ───────────────────────────────────────────────────────────────

export function videoConfig(raw = null) {
  const c = (raw || getConfig()).video || {};
  return {
    enabled: c.enabled !== false,
    autoReply: c.autoReply !== false,
    keyframes: c.keyframes === true,          // 默认关：要下整个视频，群里一个链接几百 MB 受不了
    maxFrameDurationSec: clamp(num(c.maxFrameDurationSec, 900), 60, 3600),
    frameCount: clamp(num(c.frameCount, 4), 1, 6),
    maxChars: clamp(num(c.maxChars, 6000), 1000, 30000),   // 喂给模型的材料上限
    cacheHours: clamp(num(c.cacheHours, 12), 0, 720),
    danmakuTop: clamp(num(c.danmakuTop, 12), 0, 40),
    commentTop: clamp(num(c.commentTop, 8), 0, 20),
    summaryMaxChars: clamp(num(c.summaryMaxChars, 400), 80, 1200),
    quietFromHour: clamp(num(c.quietFromHour, 0), 0, 23),
    quietToHour: clamp(num(c.quietToHour, 6), 0, 23),
    perChatCooldownMs: Math.max(0, num(c.perChatCooldownMs, 60000)),
    maxPerHour: clamp(num(c.maxPerHour, 4), 1, 30),
    timeoutMs: clamp(num(c.timeoutMs, 60000), 8000, 180000),
    // 语音转写那一段原样透传（具体字段与默认值在 src/video-transcript.js 的
    // transcriptConfig 里统一归一化 —— 两处各写一份默认值迟早会不一致）
    transcript: c.transcript && typeof c.transcript === 'object' ? c.transcript : {},
    // 分镜图（contact sheet）：一张拼 N 格，替代旧"抽 4 张散帧" ——
    // 时间覆盖连续，一次视觉调用看全片。cells=每张格数，maxSheets=最多几张。
    storyboardCells: clamp(num(c.storyboardCells, 16), 4, 36),
    maxSheets: clamp(num(c.maxSheets, 4), 1, 8)
  };
}

/** 深夜不自动开口（跟 gesture 一个道理：凌晨自动发一段总结，是骚扰不是贴心）。 */
export function isQuietHour(cfg = videoConfig(), now = new Date()) {
  const h = now.getHours();
  const from = cfg.quietFromHour;
  const to = cfg.quietToHour;
  if (from === to) return false;
  return from < to ? (h >= from && h < to) : (h >= from || h < to);
}

// ── 自动看视频的预算（纯内存，重启清零：这是"防抖"，不是配额账本）────────

const autoRecent = new Map();   // `${chatKey}|${url}` -> ts（同一个链接别重复抓）
const autoTimes = new Map();    // chatKey -> [ts]
const AUTO_SAME_URL_MS = 30 * 60 * 1000;

/**
 * 这一条要不要自动看。
 * 返回 { ok:false, reason } 时 reason 是**能直接进日志/给人看的话**，不许返回空原因。
 */
export function canAutoWatch(chatKey, url, cfg = videoConfig(), now = Date.now()) {
  if (!cfg.enabled) return { ok: false, reason: '视频功能已关闭' };
  const key = String(chatKey || '');
  const norm = normalizeVideoUrl(String(url || ''));
  const last = autoRecent.get(`${key}|${norm}`) || 0;
  if (last && now - last < AUTO_SAME_URL_MS) {
    return { ok: false, reason: `这个链接 ${Math.round((now - last) / 60000)} 分钟前刚看过` };
  }
  const times = (autoTimes.get(key) || []).filter((t) => now - t < 3600000);
  if (times.length >= cfg.maxPerHour) {
    return { ok: false, reason: `这个会话一小时已经自动看了 ${times.length} 个视频` };
  }
  const lastAt = times.length ? times[times.length - 1] : 0;
  if (lastAt && now - lastAt < cfg.perChatCooldownMs) {
    return { ok: false, reason: '刚看过一个，缓一下' };
  }
  return { ok: true, reason: '' };
}

/** 记账。**先记再干活**（canAutoWatch → noteAutoWatch → 抓取）：并发消息不会重复抓同一个链接。 */
export function noteAutoWatch(chatKey, url, now = Date.now()) {
  const key = String(chatKey || '');
  const norm = normalizeVideoUrl(String(url || ''));
  autoRecent.set(`${key}|${norm}`, now);
  const times = (autoTimes.get(key) || []).filter((t) => now - t < 3600000);
  times.push(now);
  autoTimes.set(key, times.slice(-30));
  if (autoRecent.size > 200) {
    for (const [k, t] of autoRecent) if (now - t > AUTO_SAME_URL_MS) autoRecent.delete(k);
  }
}

// ── URL ────────────────────────────────────────────────────────────────

const SHORT_HOSTS = /^(b23\.tv|bili2233\.cn|youtu\.be|v\.douyin\.com|www\.iesdouyin\.com|xhslink\.com|dwz\.cn|t\.cn|url\.cn|sourl\.cn|m\.toutiao\.com)$/i;

/**
 * QQ 小程序卡的中转域。2026-11 群里实测：B站视频小程序卡的 jumpUrl 不再是 b23.tv，
 * 而是 qq.ugcimg.cn/v1/… —— 内容其实是腾讯 CDN 上的一张封面 JPEG。
 * 直接喂 yt-dlp 会"成功"返回一个标题是 URL 尾段乱码的假总结（2026-11-01 群里复现）。
 */
export function isQqUgcimgUrl(raw) {
  try { return /(^|\.)qq\.ugcimg\.cn$/i.test(new URL(String(raw || '').trim()).hostname); }
  catch { return false; }
}

/**
 * 从卡片文本里抠标题。segmentsToText 渲染成「[卡片消息：标题 — 简介 链接=URL]」，
 * 标题去掉方括号头和链接尾巴就是它。
 */
export function cardTitleFromText(text, url) {
  const s = String(text || '');
  const m = s.match(/\[卡片消息[：:]([^\]]*?)\s*(?:链接=|$)/);
  let t = m ? m[1].trim() : '';
  if (t && url) t = t.split(String(url)).join(' ').trim();   // 链接偶尔混进标题段
  // 卡片标题可能是「哔哩哔哩 — 真标题」形态（app 名在前）：取最后一个 — 分段，
  // 因为真标题自己也可能带破折号，但 app 名一定是最前面那段。
  const segs = t.split(/\s+[-—]\s+/);
  if (segs.length > 1 && /^哔哩哔哩$/i.test(segs[0].trim())) t = segs.slice(1).join(' — ').trim();
  return t.replace(/^哔哩哔哩\s*[-—]?\s*/i, '').trim();
}

/**
 * 拿标题去 B站搜索接口反查 BV 号（ugcimg 中转链还原成真视频的唯一办法）。
 * 接口匿名可用但要带 buvid3/referer，不然 412（biliCookie 里已有这层）。
 * @returns {Promise<string>} BV 号；搜不到/接口挂了返回 ''（调用方决定怎么兜）
 */
export async function biliSearchBvid(title, { timeoutMs = 8000, log = null } = {}) {
  const kw = String(title || '').trim();
  if (!kw) return '';
  try {
    const cookie = await biliCookie().catch(() => '');
    const headers = {
      'user-agent': UA,
      'referer': 'https://search.bilibili.com/',
      'accept-language': 'zh-CN,zh;q=0.9'
    };
    if (cookie) headers.cookie = cookie;
    const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(kw)}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) { log?.(`[视频] B站搜索 HTTP ${res.status}（反查失败）`); return ''; }
    const j = await res.json();
    const hits = (j?.code === 0 && Array.isArray(j?.data?.result)) ? j.data.result : [];
    if (!hits.length) { log?.(`[视频] B站搜索没搜到「${kw.slice(0, 40)}」`); return ''; }
    // 卡片标题和视频标题通常一字不差，精确匹配优先。
    // ⚠️ B站搜索对搜不到的词会兜底返回 1000 条"相关推荐"（numResults 恒 >0），
    // 直接取第一条会拿到毫不相干的视频 —— 所以无精确匹配就当没搜到，
    // 宁可让群友补发 BV 号，也别总结一个错的。
    const strip = (x) => String(x || '').replace(/<[^>]+>/g, '').replace(/\s+/g, '').trim();
    const want = strip(kw);
    const exact = hits.find((it) => strip(it.title) === want);
    if (!exact) {
      log?.(`[视频] B站搜索无精确匹配（${hits.length} 条推荐里挑不出「${kw.slice(0, 40)}」），放弃反查`);
      return '';
    }
    return String(exact?.bvid || '').trim();
  } catch (e) {
    log?.(`[视频] B站搜索反查失败：${e?.message ?? e}`);
    return '';
  }
}

/** 缓存键：去掉查询串和末尾斜杠（同一视频带不同 p / 不同追踪参数算一条）。 */
export function normalizeVideoUrl(raw) {
  const s = String(raw || '').trim();
  try {
    const u = new URL(s);
    let p = u.pathname.replace(/\/+$/, '');
    // 分 P 单独成键（p=2 讲的内容和 p=1 不是一回事）
    const page = u.searchParams.get('p');
    return `${u.hostname.toLowerCase()}${p}${page ? `?p=${page}` : ''}`;
  } catch {
    return s;
  }
}

/**
 * 一段话里找视频链接。
 * 群里常见三种：① 完整链接 ② 短链（b23.tv / youtu.be）③ 直接甩 BV 号（连 http 都没有）。
 * 音乐平台链接不算（那是翻唱的地盘，见 link-audio）。
 *
 * @returns {{url:string, site:string, raw:string, bare:boolean}|null}
 */
export function findVideoUrl(text) {
  const s = String(text || '');
  if (!s) return null;
  // ① 裸 BV 号：B站分享文案里常把链接和标题一起甩，BV 号一定在里面
  const bv = s.match(/(BV[0-9A-Za-z]{10})/);
  if (bv) {
    return { url: `https://www.bilibili.com/video/${bv[1]}`, site: 'bilibili', raw: bv[1], bare: true };
  }
  const m = s.match(/https?:\/\/[^\s，。、；;）)\]】"'<>]+/i);
  if (!m) return null;
  const url = m[0].replace(/[，。、；;）)\]】"'<>]+$/, '');
  // QQ 小程序卡的中转链（qq.ugcimg.cn，内容是封面图）不是视频页：
  // 不能当 unknown 丢掉（模型会拿去喂 yt-dlp 得到乱码假总结），
  // 也不能当 video 直接抓 —— 带上卡片标题回去走 B站搜索反查。
  if (isQqUgcimgUrl(url)) {
    const title = cardTitleFromText(s, url);
    return { url, site: 'bilibili-card', raw: url, bare: false, ugcimg: true, title };
  }
  const c = classifyUrl(url);
  if (c.kind === 'video') {
    let host = '';
    try { host = new URL(/^https?:/i.test(url) ? url : `https://${url}`).hostname; } catch { /* 认不出就算了 */ }
    return { url: c.url, site: hostSite(host), raw: url, bare: false };
  }
  return null;
}

/** B站链接 → { bvid, aid, page }。av 号 / BV 号 / 短链里的 BV 都认。 */
export function parseBiliRef(raw) {
  const s = String(raw || '');
  let page = 1;
  try {
    const u = new URL(/^https?:/i.test(s) ? s : `https://${s}`);
    page = Math.max(1, Number(u.searchParams.get('p')) || 1);
  } catch { /* 不是 URL 就当纯 ID */ }
  const bv = s.match(/(BV[0-9A-Za-z]{10})/);
  if (bv) return { bvid: bv[1], aid: 0, page };
  const av = s.match(/\bav(\d{1,15})\b/i);
  if (av) return { bvid: '', aid: Number(av[1]), page };
  return { bvid: '', aid: 0, page };
}

// ── 抓取小件（都带超时，都 fail-soft：拿不到就返回空，不抛）─────────────

async function getJson(url, { headers = {}, timeoutMs = 12000 } = {}) {
  const { url: safe } = await validateFetchUrl(url);   // SSRF 防护复用同一层，别自己 new URL 就 fetch
  const res = await fetch(safe.toString(), {
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9', ...headers },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

async function getText(url, { headers = {}, timeoutMs = 12000 } = {}) {
  const { url: safe } = await validateFetchUrl(url);
  const res = await fetch(safe.toString(), {
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9', ...headers },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

// ── B站 ────────────────────────────────────────────────────────────────

/**
 * 弹幕 XML → { count, top:[{text,n}], timeline:[{at,text}] }
 *
 * 为什么要「时间线」：高频弹幕只能说明"大家都在刷什么梗"，
 * 按时间桶取每段的代表弹幕，才能看出"这个视频从头到尾在讲什么"。
 * 短视频（<2 分钟）不切桶 —— 桶里没东西，切了反而更看不懂。
 */
export function aggregateDanmaku(xml, { duration = 0, topN = 12, buckets = 6 } = {}) {
  const out = { count: 0, top: [], timeline: [] };
  const text = String(xml || '');
  const re = /<d p="([^"]*)">([\s\S]*?)<\/d>/g;
  const counter = new Map();
  const byTime = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    const p = String(m[1] || '').split(',');
    const t = Number(p[0]);
    const body = String(m[2] || '').replace(/[\r\n]+/g, ' ').trim();
    // B站单条弹幕上限 50 字，超过的一定是拼接/刷屏，留着只会污染高频榜
    if (!body || body.length > 50) continue;
    out.count++;
    counter.set(body, (counter.get(body) || 0) + 1);
    if (Number.isFinite(t)) byTime.push({ t, text: body });
  }
  // 高频：重复 2 次以上才算"大家都在说"；弹幕太少时放宽到 1 次
  const minRepeat = out.count > 200 ? 2 : 1;
  out.top = [...counter.entries()]
    .filter(([, n]) => n >= minRepeat)
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(0, topN))
    .map(([text, n]) => ({ text, n }));

  const dur = Number(duration) || 0;
  if (dur >= 120 && byTime.length) {
    const size = dur / Math.max(1, buckets);
    for (let i = 0; i < buckets; i++) {
      const lo = i * size;
      const hi = lo + size;
      const inBucket = byTime.filter((x) => x.t >= lo && x.t < hi);
      if (!inBucket.length) continue;
      const freq = new Map();
      for (const x of inBucket) freq.set(x.text, (freq.get(x.text) || 0) + 1);
      const best = [...freq.entries()].sort((a, b) => b[1] - a[1])[0];
      out.timeline.push({ at: Math.round(lo), text: best ? best[0] : '' });
    }
    out.timeline = out.timeline.filter((x) => x.text);
  }
  return out;
}

/** 章节/看点文案：B站有的给纯文本，有的塞一段 JSON。 */
export function chapterText(content) {
  const s = String(content || '').trim();
  if (!s) return '';
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      return String(j?.title || j?.content || j?.text || '').trim();
    } catch { /* 不是 JSON 就当纯文本 */ }
  }
  return s;
}

/** 热评（sort=2 = 按热度）。评论是"观众看完在聊什么"，比简介更能说明视频是什么气质。 */
async function biliHotComments(aid, { limit = 8, timeoutMs = 12000, headers = {} } = {}) {
  try {
    const j = await getJson(`https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=2&ps=10&pn=1`, { headers, timeoutMs });
    const list = (j?.data?.replies || []).map((r) => String(r?.content?.message || '').replace(/\s+/g, ' ').trim());
    return list.filter((t) => t && t.length <= 140).slice(0, limit);
  } catch {
    return [];
  }
}

async function biliTags(bvid, { limit = 10, timeoutMs = 12000, headers = {} } = {}) {
  try {
    const j = await getJson(`https://api.bilibili.com/x/tag/archive/tags?bvid=${bvid}`, { headers, timeoutMs });
    return (j?.data || []).map((t) => String(t?.tag_name || '').trim()).filter(Boolean).slice(0, limit);
  } catch {
    return [];
  }
}

async function intelBilibili(url, { log = null, cfg = videoConfig(), timeoutMs = 0 } = {}) {
  // 单次接口超时：整体预算紧就跟着紧，但给个下限（4s 以下连握手都不够）
  const per = timeoutMs ? clamp(timeoutMs, 4000, 15000) : 12000;
  const ref = parseBiliRef(url);
  if (!ref.bvid && !ref.aid) throw new Error('这个 B站链接里没有 BV 号/av 号');
  // 匿名也要带 buvid3：B站接口不带 cookie 一律 412（link-audio 里踩过同一个坑）
  let cookie = '';
  try { cookie = await biliCookie(); } catch { /* 拿不到就空着试一次 */ }
  const H = { referer: 'https://www.bilibili.com/' };
  if (cookie) H.cookie = cookie;

  const q = ref.bvid ? `bvid=${ref.bvid}` : `aid=${ref.aid}`;
  const view = await getJson(`https://api.bilibili.com/x/web-interface/view?${q}`, { headers: H, timeoutMs: per });
  if (view?.code !== 0) throw new Error(`B站接口 ${view?.code}：${view?.message || '拿不到视频信息'}`);
  const d = view.data || {};
  const page = Math.min(ref.page, Math.max(1, Number(d.videos) || 1));
  const cid = page > 1 && Array.isArray(d.pages) ? (d.pages[page - 1]?.cid || d.cid) : d.cid;

  const intel = {
    site: 'B站',
    url: `https://www.bilibili.com/video/${d.bvid || ref.bvid}${page > 1 ? `?p=${page}` : ''}`,
    title: String(d.title || '').trim(),
    author: String(d.owner?.name || '').trim(),
    duration: Number(d.duration) || 0,
    desc: String(d.desc || '').replace(/\s*\n\s*/g, ' ').trim(),
    dynamic: String(d.dynamic || '').replace(/\s*\n\s*/g, ' ').trim(),
    publishedAt: Number(d.pubdate) ? new Date(Number(d.pubdate) * 1000).toISOString().slice(0, 10) : '',
    stats: {
      view: Number(d.stat?.view) || 0,
      like: Number(d.stat?.like) || 0,
      reply: Number(d.stat?.reply) || 0,
      danmaku: Number(d.stat?.danmaku) || 0
    },
    cover: String(d.pic || '').trim(),
    pages: Array.isArray(d.pages) && d.pages.length > 1
      ? d.pages.map((p, i) => ({ no: i + 1, title: String(p.part || '').trim(), duration: Number(p.duration) || 0 }))
      : [],
    chapters: [],
    tags: [],
    subtitle: null,
    danmaku: null,
    comments: [],
    frames: [],
    // 「简介」不算拿到了 —— 得等真的读到非空 desc 才 push。
    // 之前写死在这里，结果这条视频 desc 是空的，digest 里材料清单却声称有简介，
    // 模型于是可能去"引用简介"（其实什么都没有）。清单必须诚实。
    materials: ['标题'],
    missing: []
  };

  // 字幕 + 章节（player/v2 一次给齐）
  try {
    const p = await getJson(`https://api.bilibili.com/x/player/v2?bvid=${d.bvid || ref.bvid}&cid=${cid}`, { headers: H, timeoutMs: per });
    const subs = p?.data?.subtitle?.subtitles || [];
    const picked = subs.find((s) => /^zh/i.test(String(s.lan || ''))) || subs[0];
    if (picked?.subtitle_url) {
      const u = String(picked.subtitle_url).startsWith('//') ? `https:${picked.subtitle_url}` : picked.subtitle_url;
      const j = await getJson(u, { timeoutMs: Math.max(per, 15000) });
      const body = Array.isArray(j?.body) ? j.body : [];
      if (body.length) {
        intel.subtitle = {
          lang: String(picked.lan_doc || picked.lan || '字幕'),
          text: body.map((b) => String(b?.content || '')).filter(Boolean).join(' ')
        };
        intel.materials.push('字幕');
      }
    } else {
      // 不是"没字幕"就是"没登录" —— 这两种在日志里必须分得开，否则会一直以为是接口坏了
      intel.missing.push(p?.data?.subtitle?.need_login_subtitle ? 'AI字幕（要登录，匿名拿不到）' : '字幕');
    }
    const vps = p?.data?.view_points || [];
    intel.chapters = vps
      .map((v) => ({ from: Number(v.from) || 0, to: Number(v.to) || 0, title: chapterText(v.content) }))
      .filter((c) => c.title);
    if (intel.chapters.length) intel.materials.push('章节');
  } catch (e) {
    intel.missing.push(`字幕/章节（${String(e?.message || e).slice(0, 40)}）`);
  }

  // 弹幕
  if (cfg.danmakuTop > 0 && cid) {
    try {
      const xml = await getText(`https://api.bilibili.com/x/v1/dm/list.so?oid=${cid}`, { headers: H, timeoutMs: Math.max(per, 15000) });
      const agg = aggregateDanmaku(xml, { duration: intel.duration, topN: cfg.danmakuTop });
      if (agg.count) {
        intel.danmaku = agg;
        intel.materials.push('弹幕');
      }
    } catch (e) {
      intel.missing.push(`弹幕（${String(e?.message || e).slice(0, 40)}）`);
    }
  }

  // 简介只在真有内容时才记账（B站很多稿件 desc 是空串）
  if (intel.desc) intel.materials.push('简介');

  // 标签 + 热评（顺便拿的，失败无所谓；带上 H 的 Referer/Cookie 避免 B站匿名风控）
  intel.tags = await biliTags(d.bvid || ref.bvid, { limit: 10, timeoutMs: per, headers: H });
  if (intel.tags.length) intel.materials.push('标签');
  intel.comments = await biliHotComments(d.aid || ref.aid, { limit: cfg.commentTop, timeoutMs: per, headers: H });
  if (intel.comments.length) intel.materials.push('热评');

  if (!intel.title) throw new Error('B站没返回标题');
  if (log) log(`[视频] B站：${intel.title.slice(0, 30)}（材料：${intel.materials.join('/')}）`);
  return intel;
}

// ── yt-dlp（YouTube / 抖音 / 西瓜…）────────────────────────────────────

const SUB_LANGS = ['zh-Hans', 'zh-CN', 'zh', 'zh-TW', 'zh-HK', 'en'];

/** 从 yt-dlp 元数据里挑一条最合适的字幕轨（人工字幕优先于自动字幕）。 */
export function pickSubtitleTrack(meta) {
  const pools = [meta?.subtitles, meta?.automatic_captions];
  for (const pool of pools) {
    if (!pool || typeof pool !== 'object') continue;
    for (const lang of SUB_LANGS) {
      const list = pool[lang];
      if (!Array.isArray(list) || !list.length) continue;
      const fmt = list.find((x) => x?.ext === 'json3') || list.find((x) => x?.ext === 'vtt') || list[0];
      if (fmt?.url) return { url: fmt.url, ext: String(fmt.ext || ''), lang, auto: pool === meta.automatic_captions };
    }
  }
  return null;
}

export function vttToText(vtt) {
  return String(vtt || '')
    .replace(/^WEBVTT[^\n]*\n/, '')
    .replace(/^\d{2}:\d{2}:\d{2}\.\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}\.\d{3}[^\n]*\n/gm, '')
    .replace(/<[^>]+>/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ');
}

export function json3ToText(j) {
  const events = Array.isArray(j?.events) ? j.events : [];
  const parts = [];
  for (const ev of events) {
    const segs = Array.isArray(ev?.segs) ? ev.segs : [];
    const line = segs.map((s) => String(s?.utf8 || '')).join('').replace(/\n/g, ' ').trim();
    if (line) parts.push(line);
  }
  return parts.join(' ');
}

async function intelYtdlp(url, { log = null, cookie = '', timeoutMs = 0 } = {}) {
  const headers = [];
  if (cookie) headers.push('Cookie:' + cookie);
  const meta = await ytdlpJson(url, { log, headers, timeoutMs: timeoutMs || 120000 });
  const intel = {
    site: hostSite(meta?.extractor_key || meta?.webpage_url || url),
    url: String(meta?.webpage_url || url),
    title: String(meta?.title || meta?.fulltitle || '').trim(),
    author: String(meta?.uploader || meta?.channel || meta?.artist || '').trim(),
    duration: Number(meta?.duration) || 0,
    desc: String(meta?.description || '').replace(/\s*\n\s*/g, ' ').trim(),
    dynamic: '',
    publishedAt: String(meta?.upload_date || '').replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'),
    stats: {
      view: Number(meta?.view_count) || 0,
      like: Number(meta?.like_count) || 0,
      reply: Number(meta?.comment_count) || 0,
      danmaku: 0
    },
    cover: String(meta?.thumbnail || '').trim(),
    pages: [],
    chapters: Array.isArray(meta?.chapters)
      ? meta.chapters.map((c) => ({ from: Number(c?.start_time) || 0, to: Number(c?.end_time) || 0, title: String(c?.title || '').trim() })).filter((c) => c.title)
      : [],
    tags: Array.isArray(meta?.tags) ? meta.tags.map(String).filter(Boolean).slice(0, 10) : [],
    subtitle: null,
    danmaku: null,
    comments: [],
    frames: [],
    materials: ['标题'],
    missing: []
  };
  if (intel.desc) intel.materials.push('简介');
  if (intel.chapters.length) intel.materials.push('章节');
  if (intel.tags.length) intel.materials.push('标签');

  const track = pickSubtitleTrack(meta);
  if (track) {
    try {
      const raw = await getText(track.url, { timeoutMs: 20000 });
      const text = track.ext === 'json3' ? json3ToText(JSON.parse(raw)) : vttToText(raw);
      if (text) {
        intel.subtitle = { lang: track.auto ? `${track.lang}（自动字幕）` : track.lang, text };
        intel.materials.push('字幕');
      }
    } catch {
      intel.missing.push('字幕（下载失败）');
    }
  } else {
    intel.missing.push('字幕');
  }

  if (!intel.title) throw new Error('yt-dlp 没解析出标题');
  return intel;
}

// ── 兜底：只看页面 ──────────────────────────────────────────────────────

async function intelFromPage(url, { log = null, timeoutMs = 0 } = {}) {
  const { safeFetch } = await import('./safe-fetch.js');
  const r = await safeFetch(url, { maxChars: 4000 });
  const og = (r.rawBody.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i)
    || r.rawBody.match(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:title["']/i)
    || [])[1] || '';
  const ogDesc = (r.rawBody.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i)
    || r.rawBody.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)
    || [])[1] || '';
  const title = String(og || r.title || '').trim();
  if (!title) throw new Error('这个页面里连标题都没找着');
  return {
    site: hostSite(new URL(r.url).hostname),
    url: r.url,
    title,
    author: '',
    duration: 0,
    desc: String(ogDesc || '').replace(/\s+/g, ' ').trim(),
    dynamic: '',
    publishedAt: '',
    stats: { view: 0, like: 0, reply: 0, danmaku: 0 },
    cover: '',
    pages: [],
    chapters: [],
    tags: [],
    subtitle: null,
    danmaku: null,
    comments: [],
    frames: [],
    materials: ['标题'].concat(ogDesc ? ['简介'] : []),
    missing: ['字幕', '弹幕', '热评']
  };
}

// ── 关键帧（真的"看"一眼画面）──────────────────────────────────────────

/**
 * 抽 N 帧画面 → 视觉模型描述。
 *
 * 只在显式要求时做（config.video.keyframes 或工具传 keyframes:true）：
 * 要先下整个视频，群友随手一个链接就可能拖进来几百 MB，所以默认关。
 * 三道闸：时长上限、ffmpeg 存在、视觉模型配了 key —— 缺一个就明说缺什么，不静默跳过。
 */
// ── 画面：分镜图（contact sheet）────────────────────────────────────────
// 2026-10-31 改版：不再抽 4 张散帧，改为拼格分镜图（参考 dsh-bili-eyes 的做法）。
// 为什么：散帧只覆盖 4 个时间点，MV/快剪类视频中间发生的事全丢；
// 分镜图一张 16 格、每格约 60 秒，一次视觉调用看完全片，格号烧在图上还能被模型引用。

/**
 * 纯函数：按时长规划分镜图。
 * 返回 [{ sheet, cells: [{from, to}] }]，每格约 secondsPerCell 秒、每张 cols×rows 格、最多 maxSheets 张。
 * 头尾各躲 3%（黑屏/logo）。时长未知（0）时给一张单格图，让调用方照走"抽一帧"的兜底。
 */
export function storyboardPlan(duration, {
  secondsPerCell = 60, cells = 16, maxSheets = 4, headTailTrim = 0.03
} = {}) {
  const cols = Math.ceil(Math.sqrt(cells));      // 16 → 4×4；9 → 3×3
  const rows = Math.ceil(cells / cols);
  const dur = Number(duration) || 0;
  if (dur <= 0) return [{ sheet: 0, cells: [{ from: 0, to: 0 }] }];
  const trim = Math.max(0, Math.min(0.2, headTailTrim)) * dur;
  const usable = Math.max(1, dur - trim * 2);
  // 需要多少格：每格约 secondsPerCell 秒，向上取整；同时被单张格数和总张数卡住。
  // 尾张只有 1~2 格时（如 dur600 cells8 → 9+1）不如并进前一张：格数不超过 cells 就收成一张。
  const wantCells0 = Math.max(1, Math.ceil(usable / Math.max(1, secondsPerCell)));
  const perSheet = cols * rows;
  const maxTotal = perSheet * Math.max(1, maxSheets);
  const wantCells = Math.min(wantCells0, maxTotal);
  const rawSheets = Math.ceil(wantCells / perSheet);
  const totalCells = (rawSheets > 1 && wantCells % perSheet <= 2)
    ? Math.min(wantCells + (perSheet - wantCells % perSheet), maxTotal, Math.ceil(wantCells0 / perSheet) * perSheet)
    : wantCells;
  const sheets = Math.ceil(totalCells / perSheet);
  const perCell = usable / totalCells;
  const out = [];
  for (let s = 0; s < sheets; s++) {
    const cs = [];
    const n = Math.min(perSheet, totalCells - s * perSheet);
    for (let i = 0; i < n; i++) {
      const k = s * perSheet + i;
      cs.push({ from: trim + k * perCell, to: trim + (k + 1) * perCell });
    }
    out.push({ sheet: s, cells: cs });
  }
  return out;
}

/** 纯函数：zoom 秒段归一化。最多 60 秒（超了从 from 起截 60 秒），非法输入给空对象。 */
export function normalizeZoomRange(from, to, duration = 0) {
  const ZOOM_MAX_SEC = 60;
  const f = num(from, NaN);
  const t = num(to, NaN);
  if (!Number.isFinite(f) || !Number.isFinite(t) || t <= f) return { ok: false };
  let a = Math.max(0, f);
  let b = t;
  let truncated = false;
  if (b - a > ZOOM_MAX_SEC) { b = a + ZOOM_MAX_SEC; truncated = true; }
  const dur = Number(duration) || 0;
  if (dur > 0) {
    if (a >= dur) return { ok: false };
    b = Math.min(b, dur);
  }
  return { ok: true, from: Math.round(a), to: Math.round(Math.max(a + 1, b)), truncated };
}

export async function extractFrames(url, { duration = 0, count = 4, log = null, cookie = '', cells = 16, maxSheets = 4, secondsPerCell = 60 } = {}) {
  const ff = resolveFfmpeg();
  if (!ff) throw new Error('本机没找到 ffmpeg，抽不了帧');
  const info = qwenVisionInfo();
  if (!info?.hasKey) throw new Error('没配视觉模型（设置 → 模型 API → 识图模式），看不了画面');

  fs.mkdirSync(FRAME_DIR, { recursive: true });
  const stem = 'vframe-' + Date.now();
  const dl = await ytdlpDownload(url, {
    dir: FRAME_DIR,
    stem,
    log,
    cookie,
    // 只要画面：清晰度够认内容就行。⚠️ 必须 worstvideo —— 只写 worst 会挑到纯音轨
    // （B站音视频是分开的流），下完 ffmpeg 抽帧直接报 "Requested format is not available"。
    format: 'worstvideo[height<=480]/worstvideo/worst[height<=480]/worst'
  });
  const file = dl?.file;
  if (!file || !fs.existsSync(file)) throw new Error('视频没下载下来，抽不了帧');

  const dur = Number(duration) > 0 ? Number(duration) : 0;
  const plan = storyboardPlan(dur, { secondsPerCell, cells, maxSheets });
  // 分镜图每格的小图（拼图原料）：格小图小，320 宽足够认场景，一张 16 格约 384 token
  const CELL_W = 320;
  const CELL_H = 180;
  const sheetJpgs = [];
  try {
    let cellIdx = 0;
    for (const { sheet, cells: cellList } of plan) {
      const cellFiles = [];
      for (const c of cellList) {
        const out = path.join(FRAME_DIR, `${stem}-s${sheet}c${cellIdx}.jpg`);
        const at = dur > 0 ? (c.from + c.to) / 2 : 0;   // 取格中点，别对着格边界抽
        const args = ['-y', '-hide_banner', '-v', 'error'];
        if (at > 0) args.push('-ss', at.toFixed(2));
        args.push('-i', file, '-frames:v', '1', '-vf', `scale=${CELL_W}:-2`, '-q:v', '5', out);
        const r = await runProc(ff, args, { timeoutMs: 60000 });
        if (r.code === 0 && fs.existsSync(out)) cellFiles.push(out);
        cellIdx++;
      }
      if (!cellFiles.length) continue;
      // 拼格：concat demuxer 读文件列表 + tile 网格。不满的格自动黑块，不影响读图。
      // n4.3.2 的 tile 滤镜在 concat 后可用；xstack 要逐路输入太啰嗦，不做。
      const cols = Math.ceil(Math.sqrt(cellList.length));
      const rows = Math.ceil(cellList.length / cols);
      const tile = `${cols}x${rows}`;
      const sheetOut = path.join(FRAME_DIR, `${stem}-sheet${sheet}.jpg`);
      const listFile = path.join(FRAME_DIR, `${stem}-list.txt`);
      // ffmpeg concat 对图片要求同尺寸 —— scale 后宽可能差 1px（奇数宽），统一再走一遍
      // scale=CELL_W:CELL_H 保证完全一致，tile 才不会报错。
      const norm = [];
      for (const f of cellFiles) {
        const nf = f.replace(/\.jpg$/, '-n.jpg');
        await runProc(ff, ['-y', '-hide_banner', '-v', 'error', '-i', f,
          '-vf', `scale=${CELL_W}:${CELL_H}:force_original_aspect_ratio=decrease,pad=${CELL_W}:${CELL_H}:(ow-iw)/2:(oh-ih)/2`, '-q:v', '4', nf], { timeoutMs: 60000 });
        norm.push(nf);
      }
      fs.writeFileSync(listFile, norm.map((f) => `file '${f.replace(/\\/g, '/')}'`).join('\n') + '\n');
      const r = await runProc(ff, ['-y', '-hide_banner', '-v', 'error',
        '-f', 'concat', '-safe', '0', '-i', listFile,
        '-vf', `tile=${tile}`, '-frames:v', '1', '-q:v', '4', sheetOut], { timeoutMs: 120000 });
      for (const f of [...cellFiles, ...norm]) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
      try { fs.unlinkSync(listFile); } catch { /* ignore */ }
      if (r.code === 0 && fs.existsSync(sheetOut)) sheetJpgs.push(sheetOut);
      else if (log) log(`[画面] 第 ${sheet + 1} 张分镜拼图失败，跳过`);
    }
  } finally {
    try { fs.unlinkSync(file); } catch { /* 临时视频删不掉无所谓 */ }
  }
  if (!sheetJpgs.length) throw new Error('一张分镜图都没拼出来');

  const dataUrls = sheetJpgs.map((f) => {
    const buf = fs.readFileSync(f);
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  });
  for (const f of sheetJpgs) { try { fs.unlinkSync(f); } catch { /* ignore */ } }

  // 每格的时间范围表：拼图上格子按行优先排，模型按位置对照这张表就知道"第几格是几分几秒"。
  const legend = plan.map(({ sheet, cells: cellList }) => {
    const head = `图${sheet + 1}（${cellList.length} 格，行优先从左到右）`;
    return `${head}：` + cellList.map((c, i) => `格${i + 1}=${mmss(c.from)}~${mmss(c.to)}`).join('，');
  }).join('\n');
  const prompt = `下面是同一个视频的 ${dataUrls.length} 张分镜图（每张把全片按时间切成多个小格拼在一起）。`
    + `每格的时间范围：\n${legend}\n`
    + '请按顺序逐格描述**看得清**的内容：场景、人物/物体、画面上的文字，并在开头标注格号（如「格3(1:20~1:40)」）。'
    + '看不清就写"看不清"，绝不许编造。最后用 1~2 句话总结这个视频大概在拍什么。';
  // 视觉接口回的是 { text, model, usage, latencyMs }，不是字符串。
  // maxImages: 8 —— 分镜图最多 4 张，zoom 最多 9 格；不显式给会被配置默认 4 砍掉。
  const r = await analyzeWithQwenVision({ dataUrls, prompt, timeoutMs: 120000, maxImages: 8 });
  return {
    count: plan.reduce((s, p) => s + p.cells.length, 0),
    text: String(r?.text || '').trim(),
    sheets: dataUrls.length,
    plan
  };
}

/** zoom 二段式：某几秒重看 —— 格子少、每格大、取更高清晰度（值得多花流量）。 */
export async function zoomVideo(url, { from = 0, to = 0, cells = 6, log = null, cookie = '' } = {}) {
  const ff = resolveFfmpeg();
  if (!ff) throw new Error('本机没找到 ffmpeg，抽不了帧');
  const info = qwenVisionInfo();
  if (!info?.hasKey) throw new Error('没配视觉模型（设置 → 模型 API → 识图模式），看不了画面');
  const rng = normalizeZoomRange(from, to, 0);
  if (!rng.ok) return { ok: false, text: '', error: '秒段不对：要给 0 ≤ from < to' };

  fs.mkdirSync(FRAME_DIR, { recursive: true });
  const stem = 'vzoom-' + Date.now();
  const dl = await ytdlpDownload(url, {
    dir: FRAME_DIR, stem, log, cookie,
    // zoom 是"追问细节"，多花点流量换 720P —— 平时全片分镜用不上
    format: 'bestvideo[height<=720]/bestvideo[height<=480]/bestvideo'
  });
  const file = dl?.file;
  if (!file || !fs.existsSync(file)) return { ok: false, text: '', error: '视频没下载下来' };
  const n = clamp(Math.round(Number(cells) || 6), 1, 9);
  const span = rng.to - rng.from;
  const step = span / n;
  const files = [];
  try {
    for (let i = 0; i < n; i++) {
      const at = rng.from + step * (i + 0.5);
      const out = path.join(FRAME_DIR, `${stem}-${i}.jpg`);
      const r = await runProc(ff, ['-y', '-hide_banner', '-v', 'error', '-ss', at.toFixed(2),
        '-i', file, '-frames:v', '1', '-vf', 'scale=960:-2', '-q:v', '3', out], { timeoutMs: 60000 });
      if (r.code === 0 && fs.existsSync(out)) files.push(out);
    }
  } finally {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
  if (!files.length) return { ok: false, text: '', error: '一帧都没抽出来' };
  const dataUrls = files.map((f) => {
    const buf = fs.readFileSync(f);
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  });
  for (const f of files) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
  const ats = files.map((_, i) => mmss(rng.from + step * (i + 0.5)));
  const prompt = `这是同一个视频 ${mmss(rng.from)} 到 ${mmss(rng.to)} 这段里按时间顺序抽出的 ${dataUrls.length} 个画面（时间点约 ${ats.join('、')}）。`
    + '请逐个描述看得清的内容（人物动作、场景、画面文字），重点找"和全片粗看不一样"的细节。看不清就写"看不清"，不许编造。';
  const r = await analyzeWithQwenVision({ dataUrls, prompt, timeoutMs: 90000, maxImages: 9 });
  return { ok: true, from: rng.from, to: rng.to, count: dataUrls.length, text: String(r?.text || '').trim() };
}

// ── 材料 → 文本 ────────────────────────────────────────────────────────

/**
 * 把抓到的材料压成一段给模型读的文本。
 * 顺序 = 信息密度：标题/UP主 → 章节 → 字幕 → 弹幕 → 热评 → 简介。
 * 每段有自己的上限，总长度再按 maxChars 硬裁 —— 长视频的弹幕能上万条，不裁就是爆 token。
 */
export function buildDigest(intel, { maxChars = 6000 } = {}) {
  const lines = [];
  const push = (s) => { if (s) lines.push(s); };

  push(`【视频】${intel.title || '（没拿到标题）'}`);
  const head = [];
  if (intel.author) head.push(`UP主/作者：${intel.author}`);
  if (intel.duration) head.push(`时长：${mmss(intel.duration)}`);
  if (intel.site) head.push(`站点：${intel.site}`);
  if (intel.publishedAt) head.push(`发布：${intel.publishedAt}`);
  if (intel.stats?.view) head.push(`播放：${intel.stats.view}`);
  if (head.length) push(head.join(' ｜ '));

  if (intel.chapters?.length) {
    push('\n【章节】');
    for (const c of intel.chapters.slice(0, 20)) {
      push(`  ${mmss(c.from)} ${c.title}${c.to ? `（到 ${mmss(c.to)}）` : ''}`);
    }
  }
  if (intel.pages?.length) {
    push('\n【分P】' + intel.pages.slice(0, 20).map((p) => `${p.no}. ${p.title}`).join('；'));
  }
  if (intel.tags?.length) push('\n【标签】' + intel.tags.join('、'));

  if (intel.subtitle?.text) {
    const cap = Math.max(400, Math.round(maxChars * 0.5));
    const t = intel.subtitle.text.replace(/\s+/g, ' ').trim();
    push(`\n【${intel.subtitle.lang || '字幕'}摘录】\n  ` + (t.length > cap ? t.slice(0, cap) + '…（字幕太长，已截断）' : t));
  }
  // 语音转写排在字幕之后、弹幕之前 —— 它比弹幕/热评都更接近"视频到底讲了什么"，
  // 但不如官方字幕准（ASR 会有同音字），所以让字幕先说话。
  // 给的是**带时间轴**的版本：总结里能说"第几分钟讲了什么"，对"要不要点开看"最有用。
  if (intel.transcript?.text) {
    const cap = Math.max(600, Math.round(maxChars * 0.6));
    const tl = (intel.transcript.timeline || intel.transcript.text).replace(/\s+/g, ' ').trim();
    const body = tl.length > cap ? tl.slice(0, cap) + '…（转写太长，已截断）' : tl;
    const how = intel.transcript.chunks > 1 ? `${intel.transcript.chunks} 段拼接` : '整条';
    push(`\n【语音转写（${how}，共 ${intel.transcript.text.length} 字）】\n  ` + body);
  } else if (intel.transcript && !intel.transcript.ok) {
    // 转写失败在这儿**不重复报** —— 已经在【没拿到的材料】里了。
    // 但如果是"语音太少"（纯音乐/无人声），得让模型知道这是条画面型视频，
    // 否则它会因为没有台词而说"内容不明"。
    const t = intel.transcript;
    if (/没人声|纯音乐/.test(String(t.error || ''))) push('\n【提示】这条视频几乎没有人说话，内容都在画面/音乐里。');
  }
  if (intel.danmaku) {
    if (intel.danmaku.timeline?.length) {
      push('\n【弹幕按时间】');
      for (const x of intel.danmaku.timeline) push(`  ${mmss(x.at)} ${x.text}`);
    }
    if (intel.danmaku.top?.length) {
      push('\n【弹幕高频】' + intel.danmaku.top.map((x) => `${x.text}（${x.n}）`).join('、'));
    }
  }
  if (intel.comments?.length) {
    push('\n【热评】');
    for (const c of intel.comments.slice(0, 10)) push(`  - ${c}`);
  }
  if (intel.frames?.text) {
    // 分镜图（或 zoom 重看）的描述比旧"4 张散帧"长得多 —— cap 随张数递增，
    // 别让画面把弹幕/热评的空间挤没（借 dsh-bili-eyes 的 textBudget 递增思路）。
    const sheets = Number(intel.frames.sheets) || (intel.frames.zoom ? 1 : 1);
    const cap = Math.max(400, 400 + 1000 * sheets);
    const t = intel.frames.text.replace(/\s+/g, ' ').trim();
    const label = intel.frames.zoom
      ? `画面放大（${mmss(intel.frames.zoom.from)}~${mmss(intel.frames.zoom.to)}）`
      : `画面（分镜图 ${sheets || 1} 张）`;
    push(`\n【${label}】\n  ` + (t.length > cap ? t.slice(0, cap) + '…（画面描述太长，已截断）' : t));
  }
  if (intel.desc) {
    const cap = 400;
    const t = intel.desc.replace(/\s+/g, ' ').trim();
    push('\n【简介】' + (t.length > cap ? t.slice(0, cap) + '…' : t));
  }
  if (intel.dynamic && intel.dynamic !== intel.desc) {
    push('\n【UP主置顶】' + intel.dynamic.slice(0, 200));
  }
  if (intel.missing?.length) {
    push(`\n【没拿到的材料】${intel.missing.join('、')} —— 这些部分不要猜。`);
  }

  let text = lines.join('\n').trim();
  if (text.length > maxChars) text = text.slice(0, maxChars) + '\n…（材料过长已截断）';
  return text;
}

// ── 总结 ───────────────────────────────────────────────────────────────

const SUMMARY_SYSTEM = [
  '你是群里的视频课代表：群友甩一个视频链接，你负责说清它大概讲了什么。',
  '四条规矩：',
  '1. 只依据给定材料。材料里没有的，不许脑补。',
  '   "只看得到标题和简介"这句话**只在**既没有【语音转写】也没有【字幕】也没有【画面】时才说；'
  + '有这几样里的任何一样，就直接讲内容，别再说这句。',
  '2. 说人话，3~5 句，像跟朋友转述，不要列小标题、不要写"综上所述"、不要复述链接。',
  '3. 有【语音转写】/章节/时间点时，顺手提一句"大概几分几秒那里在讲什么"——这对"要不要点开看"最有用。',
  '4. 弹幕/热评只用来判断氛围和笑点，不要当成视频内容。',
  '补充：【语音转写】是机器听写的，同音字会错（人名/术语尤其），只当内容依据，别把错字当原文引用；'
  + '转写和官方字幕冲突时以字幕为准。【画面】是分镜图逐格描述（每格约一分钟，格号=时间），只说看到了什么，不代表整条视频都是这样。'
].join('\n');

export async function summarizeIntel(intel, { personaName = '', focus = '', maxChars = 6000, summaryMaxChars = 400, log = null, timeoutMs = 60000 } = {}) {
  const digest = buildDigest(intel, { maxChars });
  const sys = personaName
    ? `${SUMMARY_SYSTEM}\n\n你是${personaName}，用你自己平时说话的语气讲，但信息必须准。`
    : SUMMARY_SYSTEM;

  // ⚠️ max_tokens 要留够：推理模型的**思考过程也占这个额度**（实测 DeepSeek 一条
  // 6000 字的材料，光思考就用掉几百 token，只给 400 就会"思考完就没额度了" →
  // 返回 content 为空。看起来像"模型拒答"，其实是自己把输出掐了）。
  // 如果配了轻量旁路模型（api.utilityModel），优先用它总结（更快更省）。
  const summaryModel = String(getConfig()?.api?.utilityModel || '').trim() || null;
  const ask = async (body, tokens) => {
    const r = await chatCompletion({
      messages: [{ role: 'system', content: sys }, { role: 'user', content: body }],
      model: summaryModel,
      temperature: 0.4,
      maxTokens: tokens,
      signal: AbortSignal.timeout(timeoutMs)
    });
    return String(r?.message?.content || '').trim();
  };

  const tail = focus ? `\n\n另外：${focus}` : '';
  const tokens = Math.max(800, Math.round(summaryMaxChars * 1.5) + 400);
  let text = '';
  let firstErr = null;
  try {
    text = await ask(digest + tail, tokens);
  } catch (e) {
    firstErr = e;
    if (log) log(`[视频] 总结第一次没成：${e?.message || e}`);
  }
  if (!text) {
    // 已经明确超时时不再重复等一整轮（否则白卡双倍时间）；仅在返回空或非超时错时缩材料重试
    if (firstErr && /timeout|aborted|超时/i.test(String(firstErr?.message || firstErr))) {
      throw new Error(String(firstErr?.message || firstErr));
    }
    // 退一步：材料砍掉一半再问一次。材料少一点，总比"我看不了"强。
    try {
      text = await ask(digest.slice(0, Math.round(maxChars / 3)) + tail, Math.max(600, tokens));
    } catch (e) {
      throw new Error(String(e?.message || e));
    }
  }
  if (!text) throw new Error('模型没给出总结（可能额度被思考用完了）');
  return { text, digest };
}

// ── 缓存 ───────────────────────────────────────────────────────────────

export function readVideoCache() {
  const j = readJsonSafe(CACHE_FILE, {});
  return j && typeof j === 'object' ? j : {};
}

function writeCache(data) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    writeJsonAtomic(CACHE_FILE, data);
  } catch (e) {
    // 缓存写失败不能让"看视频"整体失败 —— 最多是下次重新抓一遍
    console.warn(`[视频] 缓存写入失败：${e?.message ?? e}`);
  }
}

function cacheGet(url, cfg, suffix = '') {
  if (!cfg.cacheHours) return null;
  const key = normalizeVideoUrl(url) + suffix;
  const hit = readVideoCache()[key];
  if (!hit?.summary) return null;
  if (Date.now() - Number(hit.at || 0) > cfg.cacheHours * 3600000) return null;
  return hit;
}

/**
 * 写缓存。传数组可以同时挂在多个键上 —— 短链和它还原后的长链是同一个视频，
 * 只存一个的话，下次从短链进来会永远 miss（每次都重新抓一遍）。
 */
function cachePut(urls, payload) {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
  if (!list.length) return;
  const data = readVideoCache();
  const keys = Object.keys(data);
  if (keys.length > 200) {
    // 按时间淘汰最老的一半：缓存是"别重复抓"，不是存档
    for (const k of keys.sort((a, b) => (data[a]?.at || 0) - (data[b]?.at || 0)).slice(0, Math.floor(keys.length / 2))) {
      delete data[k];
    }
  }
  for (const u of list) data[normalizeVideoUrl(u)] = { at: Date.now(), ...payload };
  writeCache(data);
}

// ── 抓材料（总入口的下半段，单独导出便于自检/控制台只看材料不总结）──────

/**
 * 抓一个视频的全部材料（不调模型）。
 * 站点顺序：B站官方 API → yt-dlp → 页面 og 兜底，每步失败都记进 intel.missing。
 */
export async function fetchIntel(url, { log = null, cfg = null, keyframes = null, timeoutMs = null } = {}) {
  const conf = cfg || videoConfig();
  const startedAt = Date.now();
  // 整体截止时刻：抓不到就抓不到，群里一句话等两分钟比"没看懂"更糟。
  const deadlineAt = timeoutMs ? startedAt + Math.max(3000, timeoutMs) : 0;
  const outOfTime = () => deadlineAt && Date.now() > deadlineAt;
  const left = () => (deadlineAt ? Math.max(3000, deadlineAt - Date.now()) : 0);
  let target = String(url || '').trim();
  if (!target) throw new Error('没给链接');

  // 短链先还原（b23.tv / youtu.be / v.douyin.com…），否则后面认不出站点
  try {
    if (SHORT_HOSTS.test(new URL(target).hostname)) {
      const { safeFetch } = await import('./safe-fetch.js');
      const r = await safeFetch(target, { maxChars: 2000 });
      if (r?.url) target = r.url;
    }
  } catch { /* 认不出就当普通链接继续 */ }

  const errors = [];
  const host = (() => {
    try { return new URL(target).hostname.toLowerCase(); } catch { return ''; }
  })();
  const isBili = /bilibili\.com|b23\.tv|bili2233\.cn/.test(host);

  // QQ 小程序卡中转链（封面图）漏到这里：fetch 层抓不到任何视频材料，
  // 与其让 yt-dlp 返回乱码假总结，不如直接报错把问题暴露给上层（watchVideo 已在
  // 入口处理了反查；漏网的都是没带标题的，抓了也是白抓）。
  if (isQqUgcimgUrl(target)) {
    throw new Error('这是QQ小程序卡片的中转链接（内容是封面图，不是视频页），需要用视频标题反查B站（见 watchVideo）');
  }

  let intel = null;
  if (isBili) {
    try {
      intel = await intelBilibili(target, { log, cfg: conf, timeoutMs: left() || undefined });
    } catch (e) {
      errors.push(`B站接口：${e?.message || e}`);
    }
  }
  if (!intel && !outOfTime()) {
    try {
      const cookie = isBili ? await biliCookie().catch(() => '') : '';
      intel = await intelYtdlp(target, { log, cookie, timeoutMs: left() || undefined });
    } catch (e) {
      errors.push(`yt-dlp：${e?.message || e}`);
    }
  }
  if (!intel && !outOfTime()) {
    try {
      intel = await intelFromPage(target, { log, timeoutMs: left() || undefined });
    } catch (e) {
      errors.push(`页面：${e?.message || e}`);
    }
  }
  if (!intel) {
    const why = outOfTime() ? `超过 ${Math.round((Date.now() - startedAt) / 1000)} 秒还没抓到` : errors.join('；');
    throw new Error(`这个视频看不了：${why.slice(0, 240)}`);
  }

  // 语音转写：内容 90% 在嘴里，所以这一步排在关键帧**前面** ——
  // 它的产出（语音密度）正好用来判断"还要不要看画面"。
  // 转写是增强材料：失败只记 missing，不影响已经拿到的标题/弹幕。
  let transcript = null;
  // 官方字幕优先（2026-10-31）：字幕命中且语音密度够 → 直接当"全文"用，跳过 ASR。
  // 省一次下载 + N 次转写调用 —— 字幕是免费的，ASR 不是。
  const subtitleDensity = intel.subtitle?.text
    ? speechCharsPerMinute(intel.subtitle.text, intel.duration) : 0;
  const subtitleCovers = subtitleDensity >= transcriptConfig(conf).minSpeechCharsPerMin;
  if (subtitleCovers) {
    if (log) log(`[视频] 官方字幕已覆盖（${subtitleDensity.toFixed(0)} 字每分），跳过 ASR`);
    transcript = {
      ok: false, text: '', timeline: '', segments: [], duration: intel.duration,
      chunks: 0, dropped: [], missing: [], density: subtitleDensity,
      error: '转写（官方字幕已覆盖，省了 ASR）'
    };
  }
  if (!transcript && !outOfTime()) {
    try {
      transcript = await transcribeVideo(target, {
        duration: intel.duration,
        log,
        cfg: conf,
        ytdlpFormat: '',
        // 转写很花时间（下音轨 + 模型），给它一个明确的截止点：
        // 剩下的时间里留三成给后面的总结，烧完就停 —— 否则群里要等两分钟。
        deadlineAt: deadlineAt ? deadlineAt - Math.round((deadlineAt - Date.now()) * 0.3) : 0
      });
      if (transcript.ok) {
        intel.transcript = transcript;
        intel.materials.push('语音转写');
        if (transcript.missing?.length) intel.missing.push(...transcript.missing);
      } else {
        intel.missing.push(transcript.missing?.[0] || `语音转写（${transcript.error || '没成'}）`);
      }
    } catch (e) {
      intel.missing.push(`语音转写（${String(e?.message || e).slice(0, 60)}）`);
    }
  }

  // 关键帧：三档决定 ——
  //   显式要求（工具传 keyframes:true / 配置 keyframes:true）→ 一定看；
  //   显式关闭（keyframes:false）→ 一定不看；
  //   没指定（null）→ **看转写结果说话**：
  //     · 转写成功但语音密度低（MV/手工/游戏/纯音乐）→ 内容在画面里，补；
  //     · 转写失败（无人声/纯音乐/下不下来）→ **更要补**，因为这时一条材料都没了；
  //     · 转写成功且口播密集 → 跳过，省一次下载+抽帧。
  // 之前的写法要求 transcript.ok 为真才判断，结果最该补画面的"纯音乐失败"反而被漏掉。
  let wantFrames = keyframes === true || (keyframes === null && conf.keyframes);
  let autoReason = '';
  // 转写压根没跑（关着 / 没配 Key / 超时长 / 字幕已覆盖）时不算"没声音"，
  // 别因为这条就把抽帧打开 —— 用户关掉转写不等于同意每次都下视频。
  // "官方字幕已覆盖"≠没人声：字幕给了全文，内容并不缺，不需要画面兜底。
  const SUBTITLE_COVERED = '转写（官方字幕已覆盖，省了 ASR）';
  const triedTranscript = transcript
    && transcript.error !== '转写（已关闭）'
    && transcript.error !== '转写（没配 ASR Key）'
    && transcript.error !== SUBTITLE_COVERED;
  const skippedForTime = /时间不够|超时/.test(String(transcript?.error || ''));
  if (keyframes === null && !conf.keyframes && triedTranscript && !skippedForTime) {
    const judge = needsFramesFor({ text: transcript.text || '', duration: transcript.duration || intel.duration, cfg: conf });
    if (judge.need) {
      wantFrames = true;
      autoReason = transcript.ok ? judge.reason : `没转出语音（${transcript.error || '原因不明'}），只能看画面`;
      if (log) log(`[视频] 自动补画面：${autoReason}`);
    }
  }
  if (wantFrames) {
    if (intel.duration && intel.duration > conf.maxFrameDurationSec) {
      intel.missing.push(`画面（视频 ${mmss(intel.duration)} 超过上限 ${mmss(conf.maxFrameDurationSec)}，没抽帧）`);
    } else {
      try {
        intel.frames = await extractFrames(target, {
          duration: intel.duration,
          count: conf.frameCount,
          log,
          cookie: isBili ? await biliCookie().catch(() => '') : '',
          cells: conf.storyboardCells,
          maxSheets: conf.maxSheets
        });
        intel.materials.push('画面');
        if (autoReason) intel.frames.autoReason = autoReason;
      } catch (e) {
        intel.missing.push(`画面（${String(e?.message || e).slice(0, 60)}）`);
      }
    }
  }
  if (timeoutMs && Date.now() - startedAt > timeoutMs) {
    // 超时不抛：材料已经抓到了，后面总结那步自己会更快（或退回材料摘要）
    intel.missing.push('部分材料（整体超时）');
  }
  return intel;
}

// ── 总入口 ─────────────────────────────────────────────────────────────

/**
 * 看一个视频：抓材料 → 让模型说人话。
 * 传 from/to（秒）时走 zoom 二段式：材料照抓（标题/弹幕等便宜材料 + 缓存），
 * 画面换成"这段几秒的高清重看"，不重复下全片粗看。
 *
 * @returns {Promise<{ok:boolean, text:string, title:string, site:string, duration:number,
 *                    materials:string[], missing:string[], fromCache:boolean, error?:string}>}
 * 失败**不抛**，返回 ok:false + 人话原因 —— 调用方（入站自动看 / 工具）都要能直接把 error 说出去。
 */
export async function watchVideo(url, { log = null, personaName = '', focus = '', keyframes = null, timeoutMs = null, cfg = null, from = null, to = null, title = '' } = {}) {
  const conf = cfg || videoConfig();
  const startedAt = Date.now();
  const deadline = timeoutMs || conf.timeoutMs;
  let target = String(url || '').trim();
  if (!target) return { ok: false, text: '', error: '没给链接' };

  // QQ 小程序卡的中转链（qq.ugcimg.cn）：本体是封面图，抓它只会得到乱码假总结。
  // 用卡片标题去 B站搜索反查 BV 号 —— 搜到就换成真链接接着走，搜不到就说人话。
  if (isQqUgcimgUrl(target)) {
    const t = String(title || '').trim();
    if (!t) {
      return { ok: false, text: '', error: '这是QQ小程序卡片的中转链接（里面是封面图，不是视频页）。'
        + '把卡片消息里的视频标题发我，或者直接发 BV 号 —— 有标题我能去B站搜出来。' };
    }
    log?.('[视频] ugcimg 中转链 → 用标题反查 B站…');
    const bvid = await biliSearchBvid(t, { log });
    if (!bvid) {
      return { ok: false, text: '', error: `拿卡片标题「${t.slice(0, 50)}」在B站没搜到对应的视频。`
        + '让群友直接发 BV 号或 b23.tv 链接最稳。' };
    }
    log?.(`[视频] 反查命中 ${bvid}，换真链接重新看`);
    target = `https://www.bilibili.com/video/${bvid}`;
  }

  // zoom 请求：秒段合法才走（非法值当普通看全片处理，别让一个坏参数把"看视频"整死）
  const zoomRange = (from !== null && to !== null) ? normalizeZoomRange(from, to) : { ok: false };
  const cacheKeySuffix = zoomRange.ok ? `#${zoomRange.from}-${zoomRange.to}` : '';

  const cached = cacheGet(target, conf, cacheKeySuffix);
  if (cached) {
    return {
      ok: true,
      text: cached.summary,
      title: cached.title || '',
      site: cached.site || '',
      duration: Number(cached.duration) || 0,
      materials: cached.materials || [],
      missing: cached.missing || [],
      fromCache: true
    };
  }

  let intel = null;
  try {
    // 抓取最多占六成预算（至少 24s，足够 B站接口 + 转写 + 必要时补画面）；
    // zoom 时 keyframes 强制关闭 —— 全片粗看和区间重看只做一个，别两张都下。
    intel = await fetchIntel(target, {
      log, cfg: conf,
      keyframes: zoomRange.ok ? false : keyframes,
      timeoutMs: Math.max(24000, Math.round(deadline * 0.6))
    });
  } catch (e) {
    return { ok: false, text: '', error: String(e?.message || e).slice(0, 240) };
  }

  // zoom 二段式：全片材料已到手（走缓存/便宜接口），把画面换成区间高清重看
  if (zoomRange.ok) {
    let zoomIsBili = false;
    try { zoomIsBili = /bilibili\.com|b23\.tv|bili2233\.cn/.test(new URL(target).hostname); } catch { /* 不认就当外站 */ }
    try {
      const z = await zoomVideo(target, {
        from: zoomRange.from, to: zoomRange.to,
        log,
        cookie: zoomIsBili ? await biliCookie().catch(() => '') : ''
      });
      if (z.ok) {
        intel.frames = { text: z.text, count: z.count, zoom: { from: z.from, to: z.to } };
        if (!intel.materials.includes('画面')) intel.materials.push('画面');
        intel.materials.push(`画面放大（${mmss(z.from)}~${mmss(z.to)}）`);
      } else {
        intel.missing.push(`画面放大（${z.error}）`);
      }
    } catch (e) {
      intel.missing.push(`画面放大（${String(e?.message || e).slice(0, 60)}）`);
    }
  }

  let summary = '';
  let digest = '';
  let summaryError = '';
  let summaryFailed = false;
  try {
    const r = await summarizeIntel(intel, {
      personaName, focus,
      maxChars: conf.maxChars,
      summaryMaxChars: conf.summaryMaxChars,
      log,
      // 总结阶段单独保底 45s：本机 CLI 桥（agy）或慢推理模型单次普遍 16~35s，
      // 以前只保底 15s 会被 AbortSignal 一刀切死。
      timeoutMs: Math.max(45000, deadline - (Date.now() - startedAt))
    });
    summary = r.text;
    digest = r.digest;
  } catch (e) {
    summaryError = String(e?.message || e);
  }
  if (!summary) {
    // 模型这一步挂了，材料还在 —— 退回"材料摘要"供 watch_video 工具给外层模型读。
    // 同时标记 summaryFailed: true：autoWatchVideo 不会把内部报错与材料模板直接刷进 QQ 群。
    summaryFailed = true;
    digest = digest || buildDigest(intel, { maxChars: conf.maxChars });
    summary = `（没能让模型总结：${summaryError.slice(0, 80)}）\n${digest.slice(0, 1200)}`;
  } else {
    cachePut([target, intel.url].map((u) => u ? u + cacheKeySuffix : u), {
      summary,
      title: intel.title,
      site: intel.site,
      duration: intel.duration,
      materials: intel.materials,
      missing: intel.missing
    });
  }

  return {
    ok: true,
    text: summary,
    title: intel.title,
    site: intel.site,
    duration: intel.duration,
    materials: intel.materials,
    missing: intel.missing,
    fromCache: false,
    ...(summaryFailed ? { summaryFailed: true, summaryError } : {})
  };
}

/** 给工具/提示词用的一句话说明（能看哪些站、看到什么程度）。 */
export function videoSupportSummary() {
  return 'B站链接能拿到标题/简介/章节/弹幕/热评；YouTube/抖音等靠 yt-dlp 取标题简介和字幕；'
    + '还会把整条语音转成带时间轴的文字（讲解类视频主要靠这个，官方字幕命中时直接用字幕、省 ASR）；'
    + '语音太少时自动拼分镜图看全片，也能指定秒段放大重看';
}
