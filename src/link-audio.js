// 链接 → 本地音频：群友甩过来一个 B站视频 / 网易云 / QQ音乐 链接，直接拿去翻唱。
//
// 为什么需要这一层：这些链接打开的都是一张 HTML 页面（实测 B站 50KB、网易云 22KB），
// 以前的 url 参数只认「音频直链」，于是网页被当成 mp3 存进曲库，
// 翻唱在 5% 报「ffmpeg 解码失败：Output file #0 does not contain any stream」——
// 和当初酷狗加密文件一模一样的症状，排查时极容易误判成「下载失败」。
//
// 分流规则（全部实测过，见 docs/链接翻唱-2026-10-21.md）：
//   · 音频直链            → 直接下来
//   · B站 / YouTube / 抖音 → yt-dlp 取音轨（B站 1080P 要会员，但音轨 192k 匿名就能下）
//   · 网易云 / QQ音乐 …   → 页面只给歌名+歌手，音频要登录；退一步「提歌名 → B站找原曲」
//
// 两个必须知道的坑：
//   1. B站搜索接口不带 cookie 一律 412。先访问一次首页拿 buvid3 + b_nut 再搜，就能出结果。
//   2. yt-dlp 默认会调 ffmpeg 做 -x 转码，本机 ffmpeg 不在 PATH 里，所以这里**不转码**：
//      只下原始音轨（m4a/webm），要转交给后面统一的那条 ffmpeg 链路。

import path from 'node:path';
import fs from 'node:fs';
import { getConfig, ENGINE_ROOT, ROOT } from './config.js';
import { runProc, resolveFfmpeg } from './media-tools.js';
import { safeFetch, safeFetchBinary } from './safe-fetch.js';
import { findLocalSong, findCachedPlaylistAudio, libraryWordRole } from './song-router.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 能直接丢给翻唱引擎的扩展名（跟 tools.js 的 SONG_EXTS 保持一致）。 */
const AUDIO_EXTS = ['wav', 'mp3', 'flac', 'm4a', 'ogg', 'aac', 'ape'];

/** 要过一道 ffmpeg 的容器（yt-dlp 下 B站常见 opus/webm）。 */
const NEEDS_CONVERT = ['webm', 'mkv', 'opus', 'mp4', 'ts', 'flv'];

const MUSIC_HOSTS = [
  /(^|\.)music\.163\.com$/, /(^|\.)163cn\.tv$/, /(^|\.)music\.126\.net$/,
  /(^|\.)y\.qq\.com$/, /(^|\.)c\.y\.qq\.com$/, /(^|\.)i\.y\.qq\.com$/,
  /(^|\.)kugou\.com$/, /(^|\.)kuwo\.cn$/, /(^|\.)music\.migu\.cn$/,
  /(^|\.)music\.apple\.com$/, /(^|\.)open\.spotify\.com$/,
];

const VIDEO_HOSTS = [
  /(^|\.)bilibili\.com$/, /(^|\.)b23\.tv$/, /(^|\.)acfun\.cn$/,
  /(^|\.)youtube\.com$/, /(^|\.)youtu\.be$/, /(^|\.)music\.youtube\.com$/,
  /(^|\.)douyin\.com$/, /(^|\.)iesdouyin\.com$/, /(^|\.)kuaishou\.com$/,
  /(^|\.)ixigua\.com$/, /(^|\.)v\.qq\.com$/, /(^|\.)weibo\.com$/, /(^|\.)weibo\.cn$/,
  /(^|\.)xiaohongshu\.com$/, /(^|\.)xhslink\.com$/, /(^|\.)dailymotion\.com$/,
];

const AUDIO_URL_RE = /\.(mp3|m4a|aac|flac|wav|ogg|opus|wma|ape|amr)(?:[?#]|$)/i;

/**
 * QQ 小程序卡的中转域。
 *
 * 2026-11 群里实测：B站视频卡/音乐卡的 jumpUrl 不再是 b23.tv，而是
 * qq.ugcimg.cn/v1/… —— 内容是腾讯 CDN 上的一张封面 JPEG，既不是视频页也不是音频。
 * 直接当直链下回来存成 mp3，翻唱会在 5% 报「Output file #0 does not contain any stream」；
 * 当 unknown 丢掉又太浪费：群友甩过来的唯一线索就是这条链接 + 卡片里的标题。
 * 所以单独归一类，交给「标题 → B站搜索」去还原。
 */
const QQCARD_HOST_RE = /(^|\.)qq\.ugcimg\.cn$/i;

/** 是不是 QQ 小程序卡的中转链（防伪装域：只认 qq.ugcimg.cn 本身或其子域）。 */
export function isQqCardUrl(raw) {
  try { return QQCARD_HOST_RE.test(new URL(String(raw || '').trim()).hostname); }
  catch { return false; }
}

/**
 * 判断一个链接该怎么处理。
 * @returns {{kind:'direct'|'video'|'music'|'qqcard'|'unknown'|'invalid', site:string, url:string, reason?:string}}
 */
export function classifyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return { kind: 'invalid', site: '', url: '', reason: '空链接' };
  if (!/^https?:\/\//i.test(s)) return { kind: 'invalid', site: '', url: s, reason: '不是 http/https 开头的链接' };
  let u;
  try { u = new URL(s); } catch { return { kind: 'invalid', site: '', url: s, reason: '链接格式不对' }; }
  const host = u.hostname.toLowerCase();
  // 小程序中转链先认出来：它既不是直链也不是视频页，得靠标题反查才能变成可用素材
  if (QQCARD_HOST_RE.test(host)) return { kind: 'qqcard', site: host, url: s };
  if (AUDIO_URL_RE.test(u.pathname)) return { kind: 'direct', site: host, url: s };
  const isVideo = VIDEO_HOSTS.some((r) => r.test(host));
  const isMusic = MUSIC_HOSTS.some((r) => r.test(host));
  if (isVideo) return { kind: 'video', site: host, url: s };
  if (isMusic) return { kind: 'music', site: host, url: s };
  return { kind: 'unknown', site: host, url: s };
}

/** 文本里第一个能认出来的链接（模型常把链接塞进 title/lyrics）。 */
export function pickUrlFromText(text) {
  const m = String(text || '').match(/https?:\/\/[^\s，。、）)】"'<>]+/i);
  // 卡片消息渲染成「… 链接=URL]」（onebot.js），尾巴上那个 ] 必须切掉：
  // 带着它去 yt-dlp / fetch 就是 404，群里看起来又是「链接打不开」。
  return m ? m[0].replace(/[，。、）)】"'<>\]]+$/, '') : '';
}

// ── yt-dlp ──────────────────────────────────────────────────────────────

// 项目自带的 venv 优先（装进去不影响系统环境），其次才轮到系统 python / PATH 上的 yt-dlp。
// 只写死项目路径的后果很硬：换台机器、或 venv 重建一次，`rvc/py310` 这种老路径就没了，
// 于是 linkDowloaderReady() 永远是 false —— 群友发什么链接都只会得到「本机没有 yt-dlp」。
const PROJECT_PYS = [
  path.join(ENGINE_ROOT, 'diffsinger-env', 'Scripts', 'python.exe'),
  path.join(ENGINE_ROOT, 'rvc', 'py310', 'python.exe'),
];

/** 系统 python（PATH 上），只读探测，不往里装东西。 */
const SYSTEM_PYS = ['python3', 'python', 'py'];

let _ytdlp = null; // { cmd, pre } | { cmd:null, pre:[] }

async function probeYtdlp(cmd, pre = []) {
  const r = await runProc(cmd, [...pre, '--version'], { timeoutMs: 30000 });
  return r.code === 0 && /\d{4}\.\d{2}\.\d{2}/.test(String(r.stdout || ''));
}

/**
 * yt-dlp 装进项目 venv（一次约 3MB，之后永久可用）。
 *
 * 为什么要在运行时装：安装包里不带 venv（模型/依赖都是用户机器上现成的），
 * 而「发链接就能唱」全靠 yt-dlp。不装就只有一条死路：她永远说"本机没有 yt-dlp"。
 * 只在项目 venv 里装，绝不碰系统 python。
 */
async function installYtdlp(py, log) {
  if (log) log('[链接] 项目环境里没有 yt-dlp，先装一次（约 3MB）…');
  const r = await runProc(py, [
    '-m', 'pip', 'install', '-U', 'yt-dlp', '--no-deps', '--disable-pip-version-check',
    '-i', 'https://mirrors.aliyun.com/pypi/simple/',
  ], { timeoutMs: 300000 });
  const ok = r.code === 0 && await probeYtdlp(py, ['-m', 'yt_dlp']);
  if (log) log(ok ? '[链接] yt-dlp 装好了' : `[链接] yt-dlp 安装失败：${String(r.stderr || '').slice(-160)}`);
  return ok;
}

/**
 * 谁来跑 yt-dlp：{ cmd, pre }。pre 是 `['-m','yt_dlp']`（走 python 模块）或 `[]`（直接是可执行文件）。
 * 结果缓存在模块级，别每次下载都重探一遍。
 */
async function ytdlpTool({ log = null } = {}) {
  if (_ytdlp) return _ytdlp;
  for (const py of PROJECT_PYS) {
    if (!fs.existsSync(py)) continue;
    if (await probeYtdlp(py, ['-m', 'yt_dlp'])) {
      _ytdlp = { cmd: py, pre: ['-m', 'yt_dlp'] };
      return _ytdlp;
    }
    // 项目自己的 venv：缺了就装一次，装完还不行才往下走
    if (await installYtdlp(py, log) && await probeYtdlp(py, ['-m', 'yt_dlp'])) {
      _ytdlp = { cmd: py, pre: ['-m', 'yt_dlp'] };
      return _ytdlp;
    }
  }
  // 系统 python 里可能已经有（dev 机常见），只探不装
  for (const py of SYSTEM_PYS) {
    const pre = py === 'py' ? ['-3', '-m', 'yt_dlp'] : ['-m', 'yt_dlp'];
    if (await probeYtdlp(py, pre)) {
      _ytdlp = { cmd: py, pre };
      return _ytdlp;
    }
  }
  // PATH 上直接有 yt-dlp.exe（pipx / winget 装的）
  if (await probeYtdlp('yt-dlp')) {
    _ytdlp = { cmd: 'yt-dlp', pre: [] };
    return _ytdlp;
  }
  _ytdlp = { cmd: null, pre: [] };
  return _ytdlp;
}

/** yt-dlp 是否可用（设置页/提示词里要用这个说人话）。 */
export async function linkDowloaderReady() {
  return !!(await ytdlpTool()).cmd;
}

// ── B站 cookie（搜索接口不带就 412）────────────────────────────────────

let _biliCookie = { value: '', at: 0 };
const BILI_COOKIE_TTL = 30 * 60 * 1000;

export async function biliCookie({ force = false } = {}) {
  // 配置里的登录 Cookie 优先（bilibili.cookie，至少含 SESSDATA）——
  // 有登录态才能拿 AI 字幕/AI 总结，匿名 buvid3 没这待遇。配置非空就不再访问首页。
  try {
    const configured = String(getConfig()?.bilibili?.cookie || '').trim();
    if (configured) return configured;
  } catch { /* 配置读不到就走匿名流程 */ }
  if (!force && _biliCookie.value && Date.now() - _biliCookie.at < BILI_COOKIE_TTL) {
    return _biliCookie.value;
  }
  try {
    // 目标域名是写死的 bilibili.com（不是用户输入），所以这里直接用 fetch 读 Set-Cookie，
    // 不走 safe-fetch —— 那层只回身体，拿不到响应头。
    const r = await fetch('https://www.bilibili.com/', {
      headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' },
      redirect: 'manual',
      signal: AbortSignal.timeout(15000)
    });
    const list = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    const kv = list.map((x) => x.split(';')[0]).filter((x) => /^(buvid3|b_nut)=/.test(x));
    if (kv.length) {
      _biliCookie = { value: kv.join('; '), at: Date.now() };
      return _biliCookie.value;
    }
  } catch { /* 拿不到就用空 cookie 试一次，412 了再说 */ }
  return _biliCookie.value;
}

// ── 搜索（按歌名找 B站 原曲）──────────────────────────────────────────

/**
 * B站站内搜索（HTTP 接口，不是 yt-dlp）。
 *
 * 为什么要有这条：yt-dlp 的 `bilisearch` 要真的把搜索结果页解析一遍，
 * 实测一次 10~12 秒，而且第一次几乎必被 412；HTTP 接口实测 0.5 秒回结果。
 * 「群友报个歌名就要等半分钟」有一大半时间花在这里，所以 HTTP 优先、yt-dlp 兜底。
 *
 * 返回的字段刻意对齐 yt-dlp 的 entries（id/title/duration(秒)/view_count/webpage_url），
 * 这样 pickBestTrack 不用改一行。
 *
 * @returns {Promise<{ok:boolean, entries:object[], error?:string}>} ok=false 才值得退到 yt-dlp
 */
async function biliHttpSearch(keyword, { limit = 6, log = null } = {}) {
  const kw = String(keyword || '').trim();
  if (!kw) return { ok: true, entries: [] };
  const n = Math.max(1, Math.min(8, Number(limit) || 6));
  const url = 'https://api.bilibili.com/x/web-interface/search/type'
    + `?search_type=video&keyword=${encodeURIComponent(kw)}&page=1`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const gap = Date.now() - _lastBiliSearchAt;
    if (gap < BILI_HTTP_MIN_GAP) await new Promise((r) => setTimeout(r, BILI_HTTP_MIN_GAP - gap));
    _lastBiliSearchAt = Date.now();
    let cookie = '';
    try { cookie = await biliCookie({ force: attempt > 0 }); } catch { cookie = ''; }
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': UA,
          'accept-language': 'zh-CN,zh;q=0.9',
          referer: 'https://search.bilibili.com/',
          ...(cookie ? { cookie } : {}),
        },
        signal: AbortSignal.timeout(9000),
      });
      if (res.status === 412) {
        if (log) log('[扒歌] B站接口风控（412），换 cookie 再试…');
        _biliCookie = { value: '', at: 0 };
        continue;
      }
      if (!res.ok) return { ok: false, entries: [], error: `HTTP ${res.status}` };
      const json = await res.json().catch(() => null);
      if (!json) return { ok: false, entries: [], error: '返回内容解析不了' };
      if (json.code === -412) {
        if (log) log('[扒歌] B站接口风控（-412），换 cookie 再试…');
        _biliCookie = { value: '', at: 0 };
        continue;
      }
      if (json.code !== 0 || !json.data) return { ok: true, entries: [], error: json.message || `code=${json.code}` };
      const list = Array.isArray(json.data.result) ? json.data.result : [];
      const entries = list.slice(0, n).map((v) => ({
        id: String(v.bvid || ''),
        title: String(v.title || '').replace(/<[^>]+>/g, ''),
        duration: clockToSec(v.duration),
        view_count: Number(v.play) || 0,
        webpage_url: v.bvid ? `https://www.bilibili.com/video/${v.bvid}` : '',
      })).filter((e) => e.id && e.title);
      if (log) log(`[扒歌] B站接口搜「${kw}」→ ${entries.length} 条`);
      return { ok: true, entries };
    } catch (e) {
      return { ok: false, entries: [], error: String(e?.message || e) };
    }
  }
  return { ok: false, entries: [], error: 'B站接口风控（412）' };
}

/** B站接口回的时长是 `4:30` / `1:02:03`，换算成秒（pickBestTrack 认秒）。 */
export function clockToSec(v) {
  const s = String(v ?? '').trim();
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const parts = s.split(':').map((x) => Number(x) || 0);
  return parts.reduce((acc, x) => acc * 60 + x, 0);
}

function stripNoise(title) {
  return String(title || '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')   // emoji
    .replace(/[【\[（(][^】\]）)]{0,24}[】\]）)]/g, '')           // 各种前缀/后缀标签
    .replace(/[《》「」『』“”"']/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** 明显不能拿来唱的结果：直播、翻唱（不是原唱）、伴奏、教学、reaction… */
function looksUnusable(title) {
  return /直播|回放|切片|翻唱|翻自|covered by|cover\s*by|伴奏|纯音乐|钢琴|吉他|教学|教程|tutorial|reaction|reacc?|混剪|鬼畜|合集|歌单|playlist|radio|电台|采访|花絮|字幕组招募/i
    .test(String(title || ''));
}

/** 标题里带这些的优先（音质好、是正经原曲搬运）。 */
function qualityBonus(title) {
  const t = String(title || '');
  let s = 0;
  if (/无损|Hi-?Res|高音质|无损音质|SQ|母带/i.test(t)) s += 0.12;
  if (/官方|MV|完整版|原唱|专辑/i.test(t)) s += 0.06;
  if (/4K|1080P|2160P/i.test(t)) s += 0.02;
  if (/现场|live/i.test(t)) s -= 0.06;
  if (/片段|短版|串烧|remix|dj/i.test(t)) s -= 0.2;
  return s;
}

/**
 * 给搜索结果打分，挑一条最像「原曲」的。
 * 判据都跟「能不能拿来翻唱」有关：时长够不够、是不是原唱、标题里有没有歌名。
 */
export function pickBestTrack(entries, { song = '', artist = '', minDur = 45, maxDur = 600 } = {}) {
  const wantSong = stripNoise(song);
  const wantArtist = stripNoise(artist);
  let best = null;
  for (const e of entries || []) {
    if (!e || !e.id) continue;
    const dur = Number(e.duration) || 0;
    if (dur && (dur < minDur || dur > maxDur)) continue;
    if (looksUnusable(e.title)) continue;

    let score = 0;
    const t = stripNoise(e.title);
    if (wantSong && t.includes(wantSong)) {
      score += 0.5;
    } else if (wantSong) {
      // 歌名被拆开/带英文译名时给部分分，但**命中率不够就直接丢掉**：
      // 只靠歌手名对得上（搜「晴天 周杰伦」跳出来「七里香 周杰伦」）会给到 0.43 分，
      // 足够把真正的原曲挤下去 —— 结果就是「唱错歌」，比唱不出来更糟。
      const chars = [...new Set(wantSong.replace(/\s/g, ''))];
      const ratio = chars.filter((c) => t.includes(c)).length / Math.max(1, chars.length);
      if (ratio < 0.6) continue;
      score += 0.25 * ratio;
    }
    if (wantArtist && t.includes(wantArtist)) score += 0.25;
    score += qualityBonus(e.title);
    // 播放量对数权重：几百万的通常是对的那条
    const vc = Number(e.view_count) || 0;
    if (vc > 0) score += Math.min(0.15, Math.log10(vc) / 60);
    // 时长贴近 3~5 分钟更可能是完整原曲
    if (dur >= 150 && dur <= 360) score += 0.05;

    if (!best || score > best.score) {
      best = { ...e, score: Math.round(score * 1000) / 1000, url: e.webpage_url || `https://www.bilibili.com/video/${e.id}` };
    }
  }
  return best;
}

/**
 * B站站内搜索。
 * 注意 `bilisearchN:` 里的 N 只是「取前 N 条」，yt-dlp 会逐条解析，所以别开太大（3~6 最合适）。
 *
 * ★ 这个接口有**频率风控**：连着搜两三次就回 412（Precondition Failed）。
 *   所以这里做了两道缓冲：全局最小间隔 + 412 时换新 cookie 并退避重试。
 *   实测「网易云链接 + QQ音乐链接」连着测会触发，隔几秒就好。
 */
let _lastBiliSearchAt = 0;
const BILI_SEARCH_MIN_GAP = 2500;
// HTTP 接口比 yt-dlp 便宜得多，间隔可以更短（实测 1.2s 够用，biliSearch 那边也是这个值）
const BILI_HTTP_MIN_GAP = 1200;

export async function searchBilibili(keyword, { limit = 6, log = null } = {}) {
  const n = Math.max(1, Math.min(8, Number(limit) || 6));

  // ★ 先走 HTTP 接口（实测 0.5s）；只有它明确不可用（网络/格式变了）才退 yt-dlp（实测 10~12s，还常吃 412）。
  //   「搜不到」不算不可用 —— 那说明确实没这首歌，再拿 yt-dlp 搜一遍也是白等 10 秒。
  const http = await biliHttpSearch(keyword, { limit: n, log }).catch((e) => ({ ok: false, entries: [], error: String(e?.message || e) }));
  if (http.ok) {
    if (http.error && log) log(`[链接] B站接口搜「${keyword}」没结果：${http.error}`);
    return http.entries;
  }
  if (log) log(`[链接] B站接口不可用（${http.error || '未知'}），改用 yt-dlp 搜…`);

  const yt = await ytdlpTool({ log });
  if (!yt.cmd) throw new Error('本机没有 yt-dlp，处理不了视频/音乐链接');

  // 解析 stdout：yt-dlp 会把 warning/ERROR 混在 JSON 前面，别直接 JSON.parse 整串
  const parseOut = (stdout) => {
    const clean = String(stdout || '')
      .split('\n')
      .filter((l) => !/^(ERROR|WARNING|Deprecated|\[)/.test(l.trim()))
      .join('\n');
    const a = clean.indexOf('{');
    const b = clean.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try { return JSON.parse(clean.slice(a, b + 1)); } catch { return null; }
  };

  const attempt = async () => {
    // 全局最小间隔：同一进程里连着搜时，先让风控窗口过去
    const gap = Date.now() - _lastBiliSearchAt;
    if (gap < BILI_SEARCH_MIN_GAP) {
      await new Promise((r) => setTimeout(r, BILI_SEARCH_MIN_GAP - gap));
    }
    _lastBiliSearchAt = Date.now();
    const cookie = await biliCookie();
    const args = ['--no-warnings', '-J', '--socket-timeout', '20', '--retries', '1'];
    // ★ 不能用 `--add-header Cookie:`。yt-dlp 2025 版把它归成 Deprecated Feature，
    //   退出码非 0 且 stderr 是「Passing cookies as a header is a potential security risk」，
    //   于是每次搜索都被判失败 —— 表现为「B站搜索失败」但实际网络是通的。
    //   改成写临时 cookie 文件 + `--cookies`（Netscape 格式是 yt-dlp 唯一认的格式）。
    let cookieFile = '';
    if (cookie) {
      try {
        const dir = path.join(ROOT, 'cache');
        fs.mkdirSync(dir, { recursive: true });
        cookieFile = path.join(dir, '_bili_cookies.txt');
        const lines = ['# Netscape HTTP Cookie File'];
        for (const kv of cookie.split(';')) {
          const t = kv.trim();
          if (!t) continue;
          const eq = t.indexOf('=');
          if (eq <= 0) continue;
          const name = t.slice(0, eq).trim();
          const value = t.slice(eq + 1).trim();
          // domain  flag  path  secure  expiry  name  value
          lines.push(`.bilibili.com\tTRUE\t/\tFALSE\t${Math.floor(Date.now() / 1000) + 3600}\t${name}\t${value}`);
        }
        fs.writeFileSync(cookieFile, lines.join('\n') + '\n', 'utf8');
        args.push('--cookies', cookieFile);
      } catch { cookieFile = ''; }
    }
    args.push(`bilisearch${n}:${keyword}`);
    const r = await runProc(yt.cmd, [...yt.pre, ...args], { timeoutMs: 120000 });
    return { r, data: parseOut(r.stdout) };
  };

  let { r, data } = await attempt();
  // 412 = 风控。换一个新身份 + 等一下再试，实测多数情况就过了。
  for (let i = 0; i < 2 && (r.code !== 0 || !data) && /412|Precondition/i.test(r.stderr); i++) {
    if (log) log(`[链接] B站搜索被风控（412），换 cookie 重试（${i + 1}/2）…`);
    _biliCookie = { value: '', at: 0 };
    await new Promise((res) => setTimeout(res, 3000 + i * 3000));
    ({ r, data } = await attempt());
  }

  if (!data) {
    const brief = String(r.stderr || '').split('\n').filter(Boolean).slice(-2).join(' / ');
    if (/412|Precondition/i.test(r.stderr)) throw new Error('B站搜索被风控了（412），过几秒再试');
    throw new Error('B站搜索失败：' + (brief || '返回内容解析不了').replace(/\s+/g, ' ').slice(0, 200));
  }
  const entries = (data?.entries || []).filter(Boolean);
  if (log) log(`[链接] B站搜「${keyword}」→ ${entries.length} 条`);
  return entries;
}

/**
 * yt-dlp 取视频元数据（-J，不下载）：标题/简介/UP主/时长/章节/字幕轨…
 *
 * 单独抽出来是因为「看视频」（video-intel.js）也要同一份元数据 —— 各写一遍
 * 就会出现两套解析规则、两套报错文案，改一处漏一处。
 *
 * @returns {Promise<object>} 解析后的元数据对象；解析不出来就抛错（带 yt-dlp 的最后两行）
 */
export async function ytdlpJson(url, { log = null, headers = [], timeoutMs = 120000 } = {}) {
  const yt = await ytdlpTool({ log });
  if (!yt.cmd) throw new Error('本机没有 yt-dlp，处理不了这个链接');
  const args = ['--no-warnings', '-J', '--socket-timeout', '20', '--retries', '1'];
  for (const h of headers) if (h) args.push('--add-header', String(h));
  args.push(url);
  const r = await runProc(yt.cmd, [...yt.pre, ...args], { timeoutMs });
  // yt-dlp 会把 warning/ERROR 混在 JSON 前面，别直接 JSON.parse 整串
  const clean = String(r.stdout || '')
    .split('\n')
    .filter((l) => !/^(ERROR|WARNING|Deprecated|\[)/.test(l.trim()))
    .join('\n');
  const a = clean.indexOf('{');
  const b = clean.lastIndexOf('}');
  let data = null;
  if (a >= 0 && b > a) {
    try { data = JSON.parse(clean.slice(a, b + 1)); } catch { data = null; }
  }
  if (!data) {
    const brief = String(r.stderr || '').split('\n').filter(Boolean).slice(-2).join(' / ');
    if (/412|Precondition/i.test(r.stderr)) throw new Error('被站点风控了（412），过几秒再试');
    throw new Error('视频信息解析失败：' + (brief || '返回内容解析不了').replace(/\s+/g, ' ').slice(0, 200));
  }
  if (log) log(`[yt-dlp] 元数据：${data?.title || '?'}`);
  return data;
}

// ── 从音乐平台页面提歌名 ───────────────────────────────────────────────

const SITE_NOISE = /网易云音乐|QQ音乐|酷狗音乐|酷我音乐|咪咕音乐|Apple Music|Spotify|单曲|专辑|歌单|MV|在线试听|下载|音乐平台|千万正版|海量/i;

/**
 * 页面标题 → { song, artist }。
 * 网易云：`晴天（Sunny Day） - 周杰伦 - 单曲 - 网易云音乐`
 * QQ音乐：`晴天 - 周杰伦 - QQ音乐-千万正版音乐…`
 */
export function parseMusicTitle(title, { ogTitle = '' } = {}) {
  const parts = String(title || '')
    .split(/\s+[-|–—]\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !SITE_NOISE.test(s));
  let song = parts[0] || '';
  let artist = parts[1] || '';
  // og:title 在网易云是干净歌名（"晴天"），在 QQ音乐是整串
  const og = String(ogTitle || '').trim();
  if (og && !SITE_NOISE.test(og)) {
    const ogParts = og.split(/\s+-\s+/).map((s) => s.trim()).filter(Boolean);
    if (ogParts[0]) song = ogParts[0];
    if (ogParts[1] && !SITE_NOISE.test(ogParts[1])) artist = ogParts[1];
  }
  // "晴天（Sunny Day）" → "晴天"，但保留纯英文歌名的括号（如 "Hello (Live)" 就砍掉）
  const bare = song.replace(/[（(][^）)]*[）)]/g, '').trim();
  if (bare) song = bare;
  return { song: song.trim(), artist: artist.trim() };
}

export async function songInfoFromMusicPage(url, { log = null } = {}) {
  const r = await safeFetch(url, { maxChars: 8000 });
  const og = (r.rawBody.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i)
    || r.rawBody.match(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:title["']/i)
    || [])[1] || '';
  const info = parseMusicTitle(r.title, { ogTitle: og });
  if (log) log(`[链接] 平台页面解析：歌名「${info.song}」 歌手「${info.artist || '?'}」`);
  return { ...info, pageTitle: r.title, finalUrl: r.url };
}

// ── 下载 / 转码 ─────────────────────────────────────────────────────────

/**
 * 用 yt-dlp 下载。默认只取音轨（翻唱用）；视频理解要画面，自己传 format。
 *
 * ⚠️ format 留空 = 音轨。要画面必须显式传（如 'worst[height<=480]/worst'），
 *    别让"默认"悄悄变成下载整个视频 —— 群里一个链接就能拖进来几百 MB。
 */
/**
 * 调用方要的是画面还是音轨？只看 yt-dlp 的 -f 表达式里有没有 video。
 *
 * 存在的理由：B站 那条「playurl 直取」近路只产出音轨，凡是 format 要画面
 * （分镜图链路传 `worstvideo[height<=480]/…`）都必须绕开它 —— 见 ytdlpDownload。
 */
export function formatWantsVideo(format) {
  // `video` 覆盖 worstvideo/bestvideo；`bv` 覆盖 `bv*[height<=480]+ba` 这种写法
  // （bv* 是"视频轨"，但也带了 +ba，同样不能用只出音轨的近路）。`b`/`ba` 不算。
  return /video|\bbv\b/i.test(String(format || ''));
}

export async function ytdlpDownload(url, { dir, stem, log = null, cookie = '', format = '' } = {}) {
  // ★ B站 先走 playurl 直取（实测 0.8s vs yt-dlp 43s）。失败才继续往下走 yt-dlp，
  //   所以这里不是「换了实现」，是「加了一条更快的近路」。
  //
  // ⚠️ 2026-11-19 踩到的坑：这条近路以前只会取 **音轨**，却不管调用方要的是什么。
  //   分镜图那条链路传的是 `worstvideo[height<=480]/…`（要画面），照样被截走，
  //   拿回一个纯 m4a —— 后面 ffmpeg 每格都抽不出帧，最后报「一张分镜图都没拼出来」，
  //   看着特别像权限/编码问题，其实是「要画面却给了音轨」。近路必须按 format 分岔。
  // ⚠️ 别写 /\bvideo\b/：`worstvideo[height<=480]` 里 worst 和 video 之间没有词边界，
  //   边界版匹配不上，会静默退回音轨（2026-11-19 实测踩过）。
  const wantsVideo = formatWantsVideo(format);
  if (bvidOf(url) || /(^|\.)b23\.tv\//i.test(String(url || ''))) {
    const fast = wantsVideo
      ? await biliDirectVideo(url, { dir, stem, log, cookie })
      : await biliDirectAudio(url, { dir, stem, log, cookie });
    if (fast?.file) return fast;
  }
  const yt = await ytdlpTool({ log });
  if (!yt.cmd) throw new Error('本机没有 yt-dlp，处理不了这个链接');
  fs.mkdirSync(dir, { recursive: true });
  const args = [
    '--no-warnings', '--no-playlist',
    '--socket-timeout', '25', '--retries', '2', '--fragment-retries', '3',
    // 只下音轨，不转码：本机 ffmpeg 不在 PATH，-x 会直接失败（实测）
    '-f', format || 'ba[ext=m4a]/ba[ext=mp4]/ba/b',
    '-o', path.join(dir, `${stem}.%(ext)s`),
    // 一个分隔符里同时带出处标题和落盘路径：B站链接没给歌名时，
    // 拿视频标题当歌名比拿 link-17925… 当歌名有用得多。
    '--print', 'after_move:%(title)s|||%(filepath)s',
  ];
  if (cookie) args.push('--add-header', 'Cookie:' + cookie);
  args.push(url);

  if (log) log('[链接] yt-dlp 下载…');
  const r = await runProc(yt.cmd, [...yt.pre, ...args], { timeoutMs: 300000 });
  let title = '';
  let file = '';
  for (const raw of String(r.stdout || '').split('\n')) {
    const line = raw.trim();
    if (!line.includes('|||')) continue;
    const idx = line.lastIndexOf('|||');
    const t = line.slice(0, idx).trim();
    const p = line.slice(idx + 3).trim();
    if (p && fs.existsSync(p)) { file = p; title = t; }
  }
  if (!file) {
    // ★ Windows 编码坑：yt-dlp 的 stdout 走控制台代码页（GBK），--print 打回来的
    //   路径里中文会变乱码，existsSync 找不到 —— 文件其实已经下好了。
    //   所以按「stem + 任意扩展名」扫一遍目录兜底（取体积最大的那个）。
    try {
      const want = path.basename(stem);
      const hit = fs.readdirSync(dir)
        .filter((f) => f.startsWith(want + '.'))
        .map((f) => path.join(dir, f))
        .filter((f) => fs.existsSync(f))
        .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
      if (hit) file = hit;
    } catch { /* 目录读不了就按失败处理 */ }
  }
  if (!file) {
    const brief = String(r.stderr || '').split('\n')
      .filter((l) => /ERROR|error|Unsupported|404|403|Private|copyright/i.test(l))
      .slice(-2).join(' / ');
    throw new Error('下载音轨失败：' + (brief || '没有产出文件').replace(/\s+/g, ' ').slice(0, 240));
  }
  return { file, title: title.slice(0, 40) };
}

// ── B站音轨直取（比 yt-dlp 快一个数量级）───────────────────────────────
//
// 实测（2026-11-16，BV1ux411Q7dx，5 分 12 秒、129k 的 m4a）：
//   yt-dlp 全流程 43 秒，其中大头是「先拉一遍网页 + 解析 player 配置 + 调 ffmpeg」
//   自己走 playurl 接口 799ms 下完同一个文件，ffmpeg 只是 -f null 验一下都能读。
// 群友报个歌名要等 45 秒，等的就是这个 —— 所以 B站 音轨优先自己取，取不到再退 yt-dlp。

/** 从 B站 各种形态的链接里抠出 BV 号（`/video/BVxxx`、`b23.tv` 短链要先跳一次）。 */
export function bvidOf(url) {
  const m = String(url || '').match(/\b(BV[0-9A-Za-z]{10})\b/);
  return m ? m[1] : '';
}

/** `b23.tv` 短链跳一次拿真地址（跳不过就算了，交给 yt-dlp）。 */
async function resolveBvid(url) {
  const direct = bvidOf(url);
  if (direct) return direct;
  try {
    const u = new URL(String(url || ''));
    if (!/(^|\.)b23\.tv$/i.test(u.hostname)) return '';
    const r = await fetch(u.toString(), {
      headers: { 'user-agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(8000),
    });
    return bvidOf(r.headers.get('location') || '');
  } catch { return ''; }
}

/** 视频标题（`b23.tv` 短链、分 P 没标题时用得上）。失败回空串，不影响下载。 */
async function biliVideoTitle(bvid, hdr) {
  try {
    const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
      headers: hdr, signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return '';
    const j = await r.json();
    return j?.code === 0 ? String(j?.data?.title || '') : '';
  } catch { return ''; }
}

/**
 * 直接从 B站 取最高码率音轨（DASH 的 audio 流本身就是 m4a，不用转码）。
 *
 * @returns {Promise<{file,title}|null>} 失败返回 null（调用方退 yt-dlp）
 */
/** B站 接口要的请求头（referer 必须带 BV，否则 403）。 */
function biliHeaders(bvid, cookie) {
  return {
    'user-agent': UA,
    'accept-language': 'zh-CN,zh;q=0.9',
    referer: `https://www.bilibili.com/video/${bvid}`,
    ...(cookie ? { cookie } : {}),
  };
}

/** playurl → dash。fnval=16 才会回 dash（durl 是老接口，码率低且要拼流）。 */
async function biliDash(bvid, hdr) {
  const api = async (u) => {
    const r = await fetch(u, { headers: hdr, signal: AbortSignal.timeout(9000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  };
  // ① cid：一个 BV 下可能有多 P，取第一 P（点歌场景基本都对得上）
  const pg = await api(`https://api.bilibili.com/x/player/pagelist?bvid=${bvid}`);
  const cid = pg?.data?.[0]?.cid;
  if (pg?.code !== 0 || !cid) throw new Error(pg?.message || '拿不到 cid');
  // ② playurl：fnval=4048 拿完整 DASH（含 Hi-Res FLAC 与高码率 AAC，无权限时 B站自动回普通 DASH）
  const pu = await api(`https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&fnval=4048&fourk=1`);
  if (pu?.code !== 0) throw new Error(pu?.message || `code=${pu?.code}`);
  return { dash: pu?.data?.dash || {}, part: String(pg?.data?.[0]?.part || '') };
}

// ★ 同一个流 B站 会回 1 个主地址 + 2 个备用地址（baseUrl / backupUrl）。
//   实测主地址常是 mcdn（P2P CDN）节点：8MB 的音轨要 94 秒，甚至 60 秒直接超时；
//   备用 upos-sz-mirror* 下同一个文件只要 0.9 秒 —— 差 100 倍。
//   所以按「非 mcdn 优先」排序，再逐个带超时试，别一头撞死在主地址上。
function dashSources(stream) {
  return [stream.baseUrl || stream.base_url, ...(stream.backupUrl || stream.backup_url || [])]
    .filter(Boolean)
    .map((u, i) => ({ u, mcdn: /mcdn\.bilivideo/.test(u), i }))
    .sort((a, b) => (a.mcdn === b.mcdn ? a.i - b.i : a.mcdn ? 1 : -1))
    .map((x) => x.u);
}

/** 按 dashSources 的顺序整条拉下来，全挂才抛（带最后一次错误）。 */
async function fetchDashStream(stream, { bvid, label = '音轨' }) {
  let lastErr = '';
  for (const src of dashSources(stream)) {
    try {
      const r = await fetch(src, {
        headers: { 'user-agent': UA, referer: `https://www.bilibili.com/video/${bvid}` },
        signal: AbortSignal.timeout(/mcdn\.bilivideo/.test(src) ? 120000 : 20000),
      });
      if (!r.ok) throw new Error(`${label} HTTP ${r.status}`);
      const b = Buffer.from(await r.arrayBuffer());
      if (b.length < 100 * 1024) throw new Error(`${label}太小（${b.length} 字节）`);
      return b;
    } catch (e) {
      lastErr = String(e?.message || e);
    }
  }
  throw new Error(lastErr || `${label}下载失败`);
}

/**
 * 直接从 B站 取最高码率音轨（DASH 的 audio 流本身就是 m4a，不用转码）。
 *
 * @returns {Promise<{file,title}|null>} 失败返回 null（调用方退 yt-dlp）
 */
async function biliDirectAudio(url, { dir, stem, log = null, cookie = '' } = {}) {
  const bvid = await resolveBvid(url);
  if (!bvid) return null;
  const hdr = biliHeaders(bvid, cookie);
  try {
    const { dash, part } = await biliDash(bvid, hdr);
    const flacAudio = dash.flac?.audio ? [dash.flac.audio] : [];
    const audios = [...flacAudio, ...(dash.audio || [])].filter(Boolean);
    if (!audios.length) throw new Error('没有 dash 音轨');
    const best = audios.sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0];
    const buf = await fetchDashStream(best, { bvid, label: '音轨' });
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${stem}.m4a`);
    fs.writeFileSync(file, buf);
    const title = part || await biliVideoTitle(bvid, hdr);
    if (log) log(`[扒歌] B站音轨直取成功（${Math.round(buf.length / 1024)}KB，${Math.round(Number(best.bandwidth) / 1000)}k）`);
    return { file, title, via: 'bilibili-direct' };
  } catch (e) {
    if (log) log(`[扒歌] B站音轨直取没成（${e?.message || e}），退 yt-dlp`);
    return null;
  }
}

/**
 * 要画面时走这条（分镜图用）：DASH 的 video 流本身就是独立 mp4，挑 480P 以内
 * 最高的一路就够抽帧认内容了 —— 别为一帧画面去下 1080P（1080P 还要登录）。
 *
 * @returns {Promise<{file,title}|null>} 失败返回 null（调用方退 yt-dlp）
 */
async function biliDirectVideo(url, { dir, stem, log = null, cookie = '' } = {}) {
  const bvid = await resolveBvid(url);
  if (!bvid) return null;
  const hdr = biliHeaders(bvid, cookie);
  try {
    const { dash, part } = await biliDash(bvid, hdr);
    const videos = (dash.video || []).slice();
    if (!videos.length) throw new Error('没有 dash 视频流');
    const cap = videos.filter((v) => Number(v.height) > 0 && Number(v.height) <= 480);
    const pick = (cap.length ? cap : videos)
      .sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0)
        || (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0];
    const buf = await fetchDashStream(pick, { bvid, label: '画面' });
    fs.mkdirSync(dir, { recursive: true });
    const mime = String(pick?.mimeType || pick?.mime_type || '');
    const ext = /webm/i.test(mime) ? 'webm' : 'mp4';
    const file = path.join(dir, `${stem}.${ext}`);
    fs.writeFileSync(file, buf);
    const title = part || await biliVideoTitle(bvid, hdr);
    if (log) log(`[画面] B站画面直取成功（${Math.round(buf.length / 1024)}KB，${Number(pick?.height) || '?'}P）`);
    return { file, title, via: 'bilibili-direct-video' };
  } catch (e) {
    if (log) log(`[画面] B站画面直取没成（${e?.message || e}），退 yt-dlp`);
    return null;
  }
}

/** webm/opus 之类先用 ffmpeg 转成 m4a，否则进不了曲库（曲库只扫 wav/mp3/flac/m4a…）。 */
async function ensurePlayable(file, { log = null } = {}) {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (AUDIO_EXTS.includes(ext)) return file;
  if (!NEEDS_CONVERT.includes(ext)) return file;
  const ff = resolveFfmpeg();
  if (!ff) throw new Error('这个音轨要先转码才能唱，但本机没找到 ffmpeg');
  const out = file.replace(/\.[^.]+$/, '') + '.m4a';
  if (log) log(`[链接] ${ext} → m4a 转码…`);
  const r = await runProc(ff, [
    '-y', '-hide_banner', '-v', 'error', '-i', file, '-vn',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2', out
  ], { timeoutMs: 300000 });
  if (r.code !== 0 || !fs.existsSync(out)) {
    throw new Error('音轨转码失败：' + String(r.stderr || '').slice(-160));
  }
  try { fs.unlinkSync(file); } catch { /* 临时件删不掉无所谓 */ }
  return out;
}

// ── 只报歌名（没有链接）：自己去网上扒 ─────────────────────────────────
//
// 「唱个晴天」这四个字里没有任何链接，以前只能翻本地曲库，曲库没有就退化成
// 算法编旋律（听起来完全不像那首歌）。这里补上「曲库没有再上网」这一步：
// 提歌名 → B站搜 → 按能不能拿来翻唱打分 → 下最高码率音轨 → 存进曲库。

const NAME_PREFIX_RE = new RegExp('^((?:帮我|给我|我想听|我想|我要听|我要|想听|想|要|来|点|唱|放|搞|整)\\s*(?:一下|下)?\\s*)?((?:找|搜|查|放|唱|点|来)\\s*(?:一下|下)?\\s*)?(?:一首|一个|首|个)?\\s*[:：]?\\s*');
// 尾巴上的纯指代词（「唱这首歌」「那首」）一定不是歌名的一部分，可以直接去。
const NAME_TAIL_RE = /(这首歌|那首歌|这首|那首)$/;
// ★「的歌」不能无条件去（2026-11 实测）：`不为谁而作的歌` 被切成 `不为谁而作`，
//   于是 B站/酷我/网易云全都拿半截歌名去搜 —— 一个结果都搜不到，翻唱直接失败。
//   真正要去的是「周杰伦的歌」这种「人名 + 的歌」（点了歌手没点歌）。
//   判据：去掉「的歌」后剩 2~4 个字（中文艺人名几乎都在这个长度内），
//   更长的（不为谁而作 / 那些你很冒险的梦）一定是歌名的定语，原样保留。
const ARTIST_SONGS_TAIL_RE = /^(.{2,4})的歌$/;

/** 「唱个《晴天》」/「晴天 周杰伦」/「晴天（周杰伦）」→ { song, artist } */
export function splitSongName(text) {
  let s = String(text || '')
    .replace(/[《》「」【】"'“”‘’]/g, ' ')
    .replace(/[，,。.！!？?~～、]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // ★「周杰伦《稻香》」这种书名号是唯一确定的信息：书名号里的一定是歌名，剩下的当歌手。
  //   上面的清洗把书名号抹成空格了，所以先单独从原文划出来。
  const book = String(text || '').match(/《([^》]{1,40})》/);
  if (book) {
    const songName = book[1].replace(/\s+/g, ' ').trim();
    const rest = String(text || '').replace(book[0], ' ')
      .replace(/[【\[][^】\]]{0,24}[】\]]/g, ' ')       // 【4K】【Hi-Res】这类前缀块整块丢掉
      .replace(/[《》「」【】"'“”‘’]/g, ' ')
      .replace(/[，,。.！!？?~～、:：]/g, ' ')
      .replace(/^\s*[-–—|]+\s*|\s*[-–—|]+\s*$/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      // ★ 书名号外面剩下的不一定是歌手：「唱个《晴天》」剩下的「唱个」是动词短语，
      //   照抄就会拿「唱个」当歌手去搜（实测 test-fetch-name ④ 挂在这里）。
      //   跟正文一样过一遍前缀/尾缀清洗，动词吃掉后为空就当没给歌手。
      .replace(NAME_PREFIX_RE, '')
      .replace(NAME_TAIL_RE, '')
      .trim();
    if (songName) return { song: songName, artist: rest };
  }
  s = s.replace(NAME_PREFIX_RE, '').replace(NAME_TAIL_RE, '').trim();
  // 「周杰伦的歌」→ 歌手=周杰伦；「不为谁而作的歌」是歌名本身，别动
  const artistSongs = s.match(ARTIST_SONGS_TAIL_RE);
  if (artistSongs && !/[^\u3400-\u9fff]/.test(artistSongs[1])) {
    return { song: '', artist: artistSongs[1] };
  }
  // 「《孤勇者》-陈奕迅」这种破折号两边没空格的也要拆开，但不能拆到歌名里的 -（如「A-Lin」）：
  // 只在破折号后面跟着中文/字母、且前面不是单字母时才当分隔符。
  const norm = s.replace(/(?<![A-Za-z0-9])\s*[-–—|]+\s*(?![A-Za-z0-9])/g, ' | ');
  const parts = norm.split(/\s*\|\s*|\s+/).filter(Boolean);
  const edge = (x) => String(x || '').replace(/^[\s\-–—|、:：]+|[\s\-–—|、:：]+$/g, '').trim();
  // ★ 纯拉丁字母的空格不能当分隔符。
  //   「Bohemian Rhapsody Queen」按空格切 head 会变成 song='Bohemian'、artist='Rhapsody Queen'，
  //   拿 'Bohemian' 去搜，命中一堆「Bohemian (Slowed)/(PHONK)」，真正的原唱反而排不上。
  //   中文名通常不用空格断词（「晴天 周杰伦」），拉丁名几乎一定用空格断词，所以只在
  //   ①含中文 ②有显式分隔符（破折号/竖线/顿号/冒号）时才切；纯英文整串当歌名。
  const hasCjk = /[\u3400-\u9fff]/.test(norm);
  const hasSep = /\s*\|\s*/.test(norm) || /[、：:]/.test(norm);
  if (!hasCjk && !hasSep) return { song: edge(norm), artist: '' };
  const songRaw = edge(String(parts[0] || '').replace(/[（(][^）)]*[）)]/g, ''));   // 「晴天（live）」→「晴天」
  const artistRaw = edge(parts.slice(1).join(' '));
  // ★ 中文名之间只靠空格分隔时，「周杰伦 七里香」这种歌手在前的语序会被切反：
  //   拿「周杰伦」当歌名去曲库找，命中《晴天》（歌手位分数 0.85）就唱错歌了（2026-11-16 实测）。
  //   曲库里落盘一律叫「歌名 - 歌手」，于是尾巴那一半永远是歌手 —— 用它反查语序。
  if (hasCjk && !hasSep && songRaw && artistRaw && !/\s/.test(artistRaw)) {
    const first = libraryWordRole(songRaw);
    const second = libraryWordRole(artistRaw);
    if (first === 'artist' || (second === 'song' && first !== 'song')) {
      return { song: artistRaw, artist: songRaw };
    }
  }
  return { song: songRaw, artist: artistRaw };
}

/**
 * B站视频标题 → 干净歌名。
 * 「【无损音质】周杰伦《晴天》4K画质动态歌词版」→「晴天」
 * 「【4K Hi-Res】孤勇者-陈奕迅」→「孤勇者」（尾巴上的歌手名去掉，否则存进曲库叫「孤勇者-陈奕迅 - 陈奕迅」）
 */
export function cleanBiliTitle(title, fallback = '', artistName = '') {
  const t = String(title || '')
    .replace(/[【\[][^】\]]{0,20}[】\]]/g, ' ')
    .replace(/[-_|]\s*(哔哩哔哩|bilibili).*$/i, ' ')
    .trim();
  const inBook = t.match(/《([^》]{1,40})》/);
  let pick = (inBook ? inBook[1] : t).replace(/\s+/g, ' ').trim();
  const who = String(artistName || '').trim();
  if (who && pick.includes(who)) {
    // 去掉尾巴上的「-歌手」「 歌手」「|歌手」，避免存成「孤勇者-陈奕迅 - 陈奕迅」
    const esc = who.replace(/[.*+?^${}()|[\]\\]/g, (m) => '\\' + m);
    pick = pick.replace(new RegExp('\\s*[-–—|·]?\\s*' + esc + '\\s*$'), '').trim();
  }
  return pick || fallback;
}

/** 两个名字是不是同一个（去空格/连字符/标签后比）。 */
function sameName(a, b) {
  const key = (x) => String(x || '').replace(/[【\[][^】\]]{0,20}[】\]]/g, '').replace(/[\s\-–—_|·、:：'"“”‘’]/g, '').toLowerCase();
  const x = key(a);
  const y = key(b);
  return Boolean(x) && x === y;
}

/** 存进正式曲库（songs/raw）：下次报歌名直接命中，不用再联网。 */
function saveToLibrary(file, name) {
  try {
    const dir = path.join(ENGINE_ROOT, 'songs', 'raw');
    fs.mkdirSync(dir, { recursive: true });
    const safe = String(name || '').replace(/[\/:*?"<>|]/g, '_').trim().slice(0, 60);
    if (!safe) return file;
    const ext = path.extname(file) || '.m4a';
    const dst = path.join(dir, safe + ext);
    if (dst === file) return file;
    if (fs.existsSync(dst)) return dst;
    fs.copyFileSync(file, dst);
    return dst;
  } catch {
    return file;
  }
}

/**
 * 只给歌名，自己上网找原曲。
 *
 * 顺序：本地曲库/点歌台缓存（0 网络）→ B站搜（歌名、歌名+歌手、原串逐级退让）→
 * 按 pickBestTrack 打分挑一条（时长/原唱/音质/播放量）→ 下最高码率音轨 → 存曲库。
 *
 * @returns {Promise<{file,title,artist,source,via,score}|null>} 找不到返回 null（不算错误）
 */
export async function fetchSongByName(name, { dir, log = null, save = true } = {}) {
  const raw = String(name || '').trim();
  if (!raw) return null;
  const { song, artist } = splitSongName(raw);
  const wanted = song || raw;

  // ① 本地有就用（不发一次网络请求）
  const local = findLocalSong(wanted) || findCachedPlaylistAudio(wanted);
  if (local?.path && fs.existsSync(local.path)) {
    if (log) log(`[扒歌] 曲库里已有「${local.base || local.title || wanted}」`);
    return { file: local.path, title: local.base || local.title || wanted, artist, source: '', via: 'library', score: local.score ?? null };
  }

  // ② B站搜：关键词从「最准」到「最宽」逐级退让
  const queries = [...new Set([
    [song, artist].filter(Boolean).join(' ').trim(),
    song,
    raw,
  ].filter((q) => q && q.length >= 1))];

  let best = null;
  let bestQ = '';
  for (const q of queries) {
    let entries = [];
    try {
      entries = await searchBilibili(q, { limit: 6, log });
    } catch (e) {
      if (log) log(`[扒歌] 搜「${q}」失败：${e?.message || e}`);
      continue;
    }
    best = pickBestTrack(entries, { song: song || q, artist });
    if (best) { bestQ = q; break; }
    if (log) log(`[扒歌] 「${q}」没有能用的原曲，换个关键词再试`);
  }
  if (!best) return null;
  if (log) log(`[扒歌] 选中：${best.title}（${Math.round(best.duration || 0)}s，匹配 ${best.score}）`);

  // ★ 语序兜底（2026-11-16 实测「林俊杰 修炼爱情」）：两个词在曲库里都查不到时，
  //   splitSongName 只能按「第一个词=歌名」猜，中文里歌手写在前面就拆反了，
  //   最终存成「林俊杰 - 修炼爱情」，下次报歌名又对不上。
  //   B站 标题里的书名号是硬证据：《修炼爱情》说明「修炼爱情」才是歌名 —— 拿它纠正。
  let songName = song || wanted;
  let artistName = artist;
  const book = String(best.title || '').match(/《([^》]{1,40})》/);
  if (book && artistName && sameName(book[1], artistName) && !sameName(songName, artistName)) {
    if (log) log(`[扒歌] 标题里《${book[1]}》才是歌名，「${songName}」是歌手，反过来`);
    [songName, artistName] = [artistName, songName];
  }

  // ③ 下音轨（默认 m4a 优先，不转码，保住原始码率）
  fs.mkdirSync(dir, { recursive: true });
  const base = String(songName).replace(/[\/:*?"<>|]/g, '_').slice(0, 40) || 'song';
  const dl = await ytdlpDownload(best.url, {
    dir, stem: `${base}-net-${Date.now().toString(36)}`, log, cookie: await biliCookie(),
  });
  let file = await ensurePlayable(dl.file, { log });

  const title = cleanBiliTitle(best.title, songName, artistName) || songName;
  if (save) {
    const saved = saveToLibrary(file, [title, artistName].filter(Boolean).join(' - '));
    if (saved !== file) {
      if (log) log(`[扒歌] 已存进曲库：${path.basename(saved)}`);
      file = saved;
    }
  }
  return { file, title, artist: artistName, source: best.url, via: 'bilibili-search', score: best.score ?? null, query: bestQ };
}

// ── 主入口 ─────────────────────────────────────────────────────────────

/**
 * 把一条链接变成「本地能翻唱的音频文件」。
 *
 * 顺序是刻意这么排的：先查本地（0 网络、0 风险），再查点歌台缓存，
 * 最后才上网找。音乐平台的歌如果曲库里就有，根本不用碰 B站。
 *
 * @returns {Promise<{file:string, title:string, artist:string, source:string, via:string}>}
 */
export async function resolveLinkAudio(url, { dir, stem = 'link', log = null, title = '' } = {}) {
  const c = classifyUrl(url);
  if (c.kind === 'invalid') throw new Error(c.reason || '链接无效');
  fs.mkdirSync(dir, { recursive: true });
  const base = String(stem || 'link').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);

  // ⓪ QQ 小程序卡的中转链：本体是封面图，只能拿标题回 B站还原
  if (c.kind === 'qqcard') {
    const t = String(title || '').trim();
    if (!t) {
      throw new Error('这是QQ小程序卡片的中转链接（里面是封面图，不是音频）。卡片上的标题我没拿到 —— 让群友把卡片标题（歌名/视频标题）补一句就行，我拿标题自己去B站找原曲，不用他发链接。');
    }
    if (log) log(`[链接] 小程序中转链 → 用标题「${t}」在 B站找原曲…`);
    // 卡片标题常被渲染成「标题 — 简介」（onebot 把 title 和 desc 拼在一起）。
    // 带着简介去搜，pickBestTrack 的「歌名包含」判据就永远不命中，
    // 所以整串搜不到时，再退一步只用破折号前那一段搜一次。
    const tries = [t];
    const head = t.split(/\s+[-—|]\s+/)[0].trim();
    if (head && head !== t && head.length >= 2) tries.push(head);
    let best = null;
    let usedTitle = t;
    for (const q of tries) {
      const entries = await searchBilibili(q, { limit: 6, log });
      best = pickBestTrack(entries, { song: q });
      if (best) { usedTitle = q; break; }
    }
    if (!best) {
      throw new Error(`拿标题「${t.slice(0, 40)}」在B站没找到能用的原曲 —— 多半是卡片标题跟歌名对不上。让群友把歌名单独说一句（不用发链接），我按歌名再找一遍。`);
    }
    if (log) log(`[链接] 命中：${best.title}（${Math.round(best.duration || 0)}s）`);
    const dl = await ytdlpDownload(best.url, { dir, stem: `${base}-bili`, log, cookie: await biliCookie() });
    const file = await ensurePlayable(dl.file, { log });
    const cleanTitle = String(best.title || usedTitle)
      .replace(/[【\[][^】\]]{0,16}[】\]]/g, '')
      .replace(/[-_|]\s*(哔哩哔哩|bilibili).*$/i, '')
      .trim();
    // B站标题爱写成「【无损音质】蒋雪儿《燕无歇》4K画质「…」动态歌词版」，
    // 整串当歌名存进曲库，下次按名字就再也找不到了 —— 有书名号就取《》里那段。
    const inBook = cleanTitle.match(/《([^》]{1,40})》/);
    return {
      file,
      title: (inBook ? inBook[1] : cleanTitle).trim() || usedTitle,
      artist: '',
      source: best.url,
      via: 'qqcard→bilibili',
    };
  }

  // ① 音频直链：直接下
  if (c.kind === 'direct') {
    if (log) log('[链接] 音频直链，直接下载…');
    const { buffer } = await safeFetchBinary(c.url, 100 * 1024 * 1024);
    const ext = (path.extname(new URL(c.url).pathname).slice(1) || 'mp3').toLowerCase();
    const file = path.join(dir, `${base}.${ext}`);
    fs.writeFileSync(file, buffer);
    return { file, title: '', artist: '', source: c.url, via: 'direct' };
  }

  // ② 音乐平台：先看本地/缓存，省一次外网折腾
  if (c.kind === 'music') {
    let info = { song: '', artist: '' };
    try {
      info = await songInfoFromMusicPage(c.url, { log });
    } catch (e) {
      if (log) log('[链接] 平台页面解析失败：' + (e?.message || e));
    }
    if (info.song) {
      const local = findLocalSong(info.song);
      if (local?.path && fs.existsSync(local.path)) {
        if (log) log(`[链接] 曲库已有「${info.song}」，直接用`);
        return { file: local.path, title: local.base || info.song, artist: info.artist, source: c.url, via: 'library' };
      }
      const cached = findCachedPlaylistAudio(info.song);
      if (cached?.path && fs.existsSync(cached.path)) {
        if (log) log(`[链接] 点歌台缓存已有「${info.song}」，直接用`);
        return { file: cached.path, title: cached.title || info.song, artist: info.artist, source: c.url, via: 'playlist' };
      }
    }
    // 平台音频要登录（网易云匿名接口已关、QQ音乐要 cookie），退一步去 B站找原曲搬运
    if (!info.song) {
      throw new Error('这个音乐平台链接解析不出歌名，换个链接或直接发音频文件');
    }
    const keyword = [info.song, info.artist].filter(Boolean).join(' ');
    if (log) log(`[链接] 平台音频要登录，改为在 B站找「${keyword}」的原曲…`);
    const entries = await searchBilibili(keyword, { limit: 6, log });
    const best = pickBestTrack(entries, { song: info.song, artist: info.artist });
    if (!best) throw new Error(`B站也没找到「${keyword}」能用的原曲`);
    if (log) log(`[链接] 选中：${best.title}（${Math.round(best.duration || 0)}s，匹配 ${best.score}）`);
    const dl = await ytdlpDownload(best.url, { dir, stem: `${base}-bili`, log, cookie: await biliCookie() });
    const file = await ensurePlayable(dl.file, { log });
    return { file, title: info.song, artist: info.artist, source: best.url, via: 'bilibili-search' };
  }

  // ③ 视频站：B站/YouTube/抖音… 直接取音轨
  if (c.kind === 'video') {
    const cookie = /bilibili|b23\.tv/.test(c.site) ? await biliCookie() : '';
    const dl = await ytdlpDownload(c.url, { dir, stem: base, log, cookie });
    const file = await ensurePlayable(dl.file, { log });
    // 视频页没给歌名时用视频标题（去掉【】前缀、平台后缀），比 "link-17925…" 有用
    const cleanTitle = String(dl.title || '')
      .replace(/[【\[][^】\]]{0,16}[】\]]/g, '')
      .replace(/[-_|]\s*(哔哩哔哩|bilibili).*$/i, '')
      .trim();
    return { file, title: cleanTitle || base, artist: '', source: c.url, via: dl.via || 'yt-dlp' };
  }

  throw new Error(`认不出这个站点的链接（${c.site}），把歌发成文件更快`);
}

/** 给提示词用的一句话说明（哪种链接能直接吃）。 */
export function linkSupportSummary() {
  return 'B站/YouTube/抖音视频链接、网易云/QQ音乐/酷狗/酷我歌曲页链接、音频直链都能直接翻唱';
}
