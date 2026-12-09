// 全网找歌：给一个歌名，自己把「原曲音频+ 歌词」从网上扒回来，不用群友给链接」//
// 为什么要有这一层（2026-11-16）// ------------------------------
// 以前只报歌名时，链路是「曲库→点歌台缓存→B站搜原曲（yt-dlp 下轨）→ 都没有就要素材」。// 两个硬伤）//   1) **只有原曲、没有歌词*。翻唱（cover）确实不需要歌词，但DiffSinger 真唱需要；
//      群友说「唱个青花瓷」时，如果只能走翻唱，音色链就永远锁在「拿原唱音色换声」，
//      而且一旦原曲下不到就彻底哑了。//   2) **只有 B站一条源**。B站搜不到原创/冷门/外文歌就没了，而B站音轨还要yt-dlp
//      多跑十几秒（取流 →下载 →ffmpeg 转码）。//
// 现在补两条更短的源：
//   · **网易云外链*：`music.163.com/song/media/outer/url?id=<id>.mp3` 直接回302→真实mp3）//     不用登录、不用vkey（实测「青花瓷」.3MB / 269s / 128kbps，ID3 头正常）。//     这是全网最省事的一份「能直接喂给 ffmpeg 的原曲」。//   · **歌词接口**：网易云 `/api/song/lyric` 不QQ音乐 `fcg_query_lyric_new` 都给 LRC）//     不登录、不要cookie（实测两个字都通）。有了歌词，DiffSinger 就能「按原曲的调真唱」，
//     而不是退回算法现编。//
// 三条不写成代码就会踩的坑
// ------------------------
// 1) 网易云搜索接口在不同 UA 下会返回不同形状（`result.songs` vs `result.song`），
//    而且**搜不到时不报错，回一个空数组**。所以命中率必须自己算，不能把第一条当答案。// 2) 外链会先 302 分`m7.music.126.net` 的CDN。必须follow redirect）//    并且校验回来的字节是不是音频魔数 ——版权受限的歌会回一段HTML/JSON 说明页，
//    HTTP 照样 200。不校验就会把网页存成mp3，翻唱在 5% 报「Output file does not contain any stream」。// 3) QQ音乐 vkey 接口对无版权/付费歌返回`purl: ''`（实测「青花瓷」就是空）。//    所以QQ音乐只用来*取歌词*，取流一律走网易云外链——别再写一遍试vkey"的死路。//
// 不link-audio.js 的分工// -----------------------
// link-audio 管「有一条链接一段文本，把它变成音频」；这里管「只有一个歌名，
// 去哪个源、按什么顺序试、拿到音频和歌词之后怎么落库」。两边共用落到songs/raw 的约定。
import fs from 'node:fs';
import path from 'node:path';
import { ENGINE_ROOT, ROOT } from './config.js';
import { nameScore, findLocalSong, findCachedPlaylistAudio } from './song-router.js';
import { fetchSongByName, splitSongName, cleanBiliTitle } from './link-audio.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 20_000;
/** 单曲上限：超过这个就当下错了（演唱会合集、一小时循环）。*/
const MAX_AUDIO_BYTES = 40 * 1024 * 1024;
/** 短于这个的音频不可用（多半是试听片段或被截断）。*/
// 时长下限 60s（0 秒上下基本是片段/铃声/试听（实测酷我给「Bohemian Rhapsody」回过41s 的剪辑版），
// 拿它当原曲翻唱，成品只有半句，比找不到还糟。
const MIN_AUDIO_SEC = 60;
// 这些版本词一出现就不是原唱，直接排除（伴奏最坑：翻开是纯伴奏，人声是模型硬唱上去的）。// `翻奏`/`In the Style of` 是酷我的常见花样：`Bohemian Rhapsody (翻奏: Queen) - 失控的蒙太奇`
// 名字里带 Queen 但根本不是Queen 弹的 ——实测就是这样抛B站的原唱挤掉的。
const KILL_VERSION_RE = /(伴奏|伴唱|卡拉\s*ok|karaoke|instrumental|off\s*vocal|纯音乐|钢琴版|吉他版|八音盒|口琴|翻唱|翻奏|cover\b|in the style of|tribute|铃声|片段|试听|remix|dj\s*[^)）\]】]{0,8}版|dj\s*版|加速版|慢速版|降调版|升调版|slowed|reverb|nightcore|sped\s*up|8d\s*audio|串烧|组曲|medley|mashup|连播|合集|歌单|车载|网友改编|网友版|改编版|恶搞|翻自|扒带|同人版|重置版)/i;
// 现场版能听，但录音室优先（现场有欢呼、观众合唱，翻出来很脏）。
const WEAK_VERSION_RE = /(live|现场|演唱会|unplugged|acoustic|不插电)/i;
/**
 * 「找到了，但不像原唱」的分数线。 *
 * 实测「不为谁而作的歌」（没点歌手）：网易云版权受限、酷我只回 * `不为谁而作的歌 (Live)-声生不息宝岛存- 马嘉神艾薇`（匹配0.67）—— * 直接入库就是拿综艺现场当原曲。这种先押后，让 B站先试一把原唱。 *
 * ⚠️ 只有「点名了歌手、且平台那条歌手对得上」才够格直接算原唱。 * 群友只报歌名时，**平台的满分也不算数* ——实测） *   · `hype boy`（没点歌手）→网易云回 `Hype Boy - 泪痕、霓虹灯`，名字满分1.00） *     实际是别人的翻唱版；
 *   · `夜空中最亮的星` →酷我回`戴羽彤` 版（不是逃跑计划）。 * 名字一样、时长正常、版本词也没有，光看数据分不出原唱与翻唱 —— * 所以没点歌手时一律押后，让B站先按「歌名歌手」找一把，找不到再退回押着这条。 */
const WEAK_HIT_SCORE = 0.85;

// ── 通用 ────────────────────────────────────────────────────────────────

async function req(url, { headers = {}, follow = true, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, ...headers },
      redirect: follow ? 'follow' : 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return r;
  } catch {
    return null;
  }
}

async function getJson(url, { headers = {} } = {}) {
  const r = await req(url, { headers });
  if (!r || !r.ok) return null;
  try { return await r.json(); } catch { return null; }
}

/** 音频魔数判定：ID3 / mp3 frame / fLaC / ftyp(m4a)。版权页是HTML，这里必须挡住。*/
export function looksLikeAudio(buf) {
  const b = buf;
  if (!b || b.length < 12) return false;
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return true;              // "ID3"
  if (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0) return true;                       // mp3 frame sync
  if (b.slice(0, 4).toString('ascii') === 'fLaC') return true;
  if (b.slice(4, 8).toString('ascii') === 'ftyp') return true;
  if (b.slice(0, 4).toString('ascii') === 'OggS') return true;
  return false;
}

/** LRC →纯歌词文本（去时间轴/元信息标签空行）。给 DiffSinger 用。*/
export function lrcToPlain(lrc) {
  const lines = String(lrc || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\[[^\]]*\]/g, '').trim())     // 原[00:12.34] / [ti:] [ar:] 等    .filter((line) => line && !/^(作词|作曲|编曲|制作|混音|母带|监制|出品|发行|统筹|录音|和声|吉他|贝斯|鼓|弦乐|词|更\s*[:：]/.test(line))
    .filter((line) => !/^(lyrics?|composer|arranger|producer)\b/i.test(line));
  // 去掉重复的空转行和「xxx - 歌手」这种标题行（LRC 第一行常带）
  const out = [];
  for (const line of lines) {
    if (out.length && out[out.length - 1] === line) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}

// ── 网易云：搜索 + 外链取流 + 歌词 ──────────────────────────────────────

/**
 * 搜网易云。返回`[{id, name, artists, album, durationSec, score}]`，按 score 降序。 *
 * 坑：这个接口对某人UA 返回 `result.song`（单数）而不是`result.songs`） * 搜不到时 `result` 里干脆没有songs 键。两种形状都接住。 */
export async function neteaseSearch(keyword, { limit = 8 } = {}) {
  const q = String(keyword || '').trim();
  if (!q) return [];
  const j = await getJson(
    `https://music.163.com/api/search/get/web?s=${encodeURIComponent(q)}&type=1&limit=${limit}&offset=0`,
    { headers: { Referer: 'https://music.163.com/' } },
  );
  const raw = j?.result?.songs || j?.result?.song || [];
  const list = Array.isArray(raw) ? raw : [];
  return list.map((s) => ({
    id: s.id,
    name: String(s.name || ''),
    artists: (s.artists || s.ar || []).map((a) => String(a?.name || '')).filter(Boolean),
    album: String(s.album?.name || s.al?.name || ''),
    durationSec: Math.round(Number(s.duration || s.dt || 0) / 1000),
    score: nameScore(String(s.name || ''), q),
  })).sort((a, b) => b.score - a.score);
}

/**
 * 更严的歌手判定：拒绝「拼盘」和「带尾巴的假名」。 *
 * 实测 `稻香 / 周杰伦` 在换后端时命中的是`稻香(治愈版 - 周杰伦、街道办GDC/欧阳耀获`
 * ——单条 artist 字段里塞了三个人、名字还带句号，`includes('周杰伦)` 就骗过去了。 * 那种版本的音色根本不是周杰伦，宁可判不中、往下走仓库这条路拿真无损」 */
function artistStrict(have, want) {
  const a = String(have || '').trim();
  const b = String(want || '').trim();
  if (!a || !b) return false;
  // 候选是拼盘（一条里塞了多个人），而群友只点了一个人 →不是原唱
  if (/[。/&·]/.test(a) && !/[。/&·]/.test(b)) return false;
  const norm = (s) => s.replace(/[.。\s]+$/g, '').toLowerCase();
  return artistMatch(norm(a), norm(b));
}

/** 两个歌手名算不算同一个（"周杰伦 vs "周杰伦Jay Chou" 要算）。*/
function artistMatch(have, want) {
  const a = String(have || '').toLowerCase().trim();
  const b = String(want || '').toLowerCase().trim();
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  // "Jay Chou" vs "周杰伦：拿空格/斜杠切碎后任一片相等也算
  const split = (s) => s.split(/[\s\/,、·\-–—]+/).filter((x) => x.length >= 2);
  const pa = split(a);
  const pb = split(b);
  return pa.some((x) => pb.includes(x));
}

/**
 * 从候选里挑最像「群友点的那首」的一条。 *
 * ★关键：*歌手必须能区分原唱与翻唱**。 * 实测「青花瓷」搜网易云，头部结果里有「刘芳」的翻唱（同名、时长也正常），
 * 只按歌名打分就会挑中它——歌词、音色全是另一个人的版本。 * 所以给了歌手时，对不上的候选要**扣分**而不是仅件不加到） * 且歌名完全相同（score 接近 1）时优先看歌手。 */
/**
 * 版本判定：拿来做「原曲」的东西必须是原唱母带。 *
 * 实测踩过的两个坑） *  - 酷我给「晴天」头部回的是 `晴天 (KTV版伴奏`，字面同名、时长269s 正常） *    按名字打分排第一 ——翻出来是纯伴奏，人声全靠模型硬唱。 *  - 酷我给「Bohemian Rhapsody」回 41s 的剪辑版，翻出来只有半句。 *
 * 返回 `{ kill, factor }`：kill 表示彻底不要，factor 是给分数的乘数。 */
function versionJudge(name) {
  const s = String(name || '');
  if (KILL_VERSION_RE.test(s)) return { kill: true, factor: 0 };
  if (WEAK_VERSION_RE.test(s)) return { kill: false, factor: 0.8 };
  // 「某某版」但不是上面那些（如「稻香完整版」）——能接受，轻微压一个
  if (/[：\[【][^)）\]】]*版[^)）\]】]*[)）\]】]/.test(s)) return { kill: false, factor: 0.9 };
  return { kill: false, factor: 1 };
}

function pickNetease(cands, { song = '', artist = '' } = {}) {
  const want = String(song || '').trim();
  const who = String(artist || '').trim();
  let best = null;
  for (const c of cands) {
    if (!c.id || !c.name) continue;
    // 时长过滤：太短是片段/铃声，太长是合集
    if (c.durationSec && (c.durationSec < MIN_AUDIO_SEC || c.durationSec > 600)) continue;
    const ver = versionJudge(c.name);
    if (ver.kill) continue;
    // ★名字本身必须先像。
    //   光看「歌手对得上就给 +0.35」会漏掉一种情况：整个结果集里只有一条是这个人唱的，
    //   但那条根本不是这首歌（实测酷我「Bohemian Rhapsody Queen」回了
    //   `Tavaszi Szel Vizet Araszt - Queen`，名字完全不搭，却因为歌手对得上被选中）
    //   最后当成原曲存进曲库）。名字不像就直接跳过，宁可换源。
    const nameHit = want ? nameScore(c.name, want) : 1;
    if (want && nameHit < 0.55) continue;
    let score = (want ? nameHit : 0.5) * ver.factor;
    let artistOk = true;
    if (who) {
      artistOk = c.artists.some((a) => artistMatch(a, who));
      // 对不上就压下去：翻唱版本通常是同名不同人，扣分才压得住
      score = artistOk ? score + 0.35 : score * 0.6;
    }
    if (!best || score > best.score) best = { ...c, score, artistOk };
  }
  // ★点名了歌手，但整个结果集里没有一个对得上 →判「这个源没有原唱」。
  //   实测「稻香/ 周杰伦」：网易云因为版权只回翻唱（Lie、余不不、纸飞机…）：
  //   勉强用就是拿别人的声线当原曲，翻出来的东西完全不是那首歌。
  //   交给下一个源（酷我常常有原唱）比将就正确。
  if (best && who && !best.artistOk) return null;
  return best;
}

/**
 * 网易云外链取流。 *
 * 返回 `{buffer, ext, contentType}` 我`null`。 * 版权受限时接口会 302 到一段HTML 错误页（HTTP 200），所以必须验魔数。 */
export async function neteaseAudio(id, { log = null } = {}) {
  if (!id) return null;
  const url = `https://music.163.com/song/media/outer/url?id=${id}.mp3`;
  const r = await req(url, { headers: { Referer: 'https://music.163.com/' } });
  if (!r || !r.ok) {
    if (log) log(`[找歌] 网易云外链失败：HTTP ${r?.status ?? '无响应'}`);
    return null;
  }
  const ab = await r.arrayBuffer().catch(() => null);
  if (!ab) return null;
  const buf = Buffer.from(ab);
  if (buf.length > MAX_AUDIO_BYTES) {
    if (log) log(`[找歌] 网易云外链文件过大（${Math.round(buf.length / 1048576)}MB），跳过`);
    return null;
  }
  if (!looksLikeAudio(buf)) {
    if (log) log('[找歌] 网易云外链回的不是音频（多半是版权受限的说明页），换源');
    return null;
  }
  return { buffer: buf, ext: 'mp3', contentType: r.headers.get('content-type') || 'audio/mpeg' };
}

/** 网易云歌词（不登录可用）。返回纯文本歌词，取不到返回 ''。*/
export async function neteaseLyric(id, { log = null } = {}) {
  if (!id) return '';
  const j = await getJson(`https://music.163.com/api/song/lyric?id=${id}&lv=1&kv=1&tv=-1`, {
    headers: { Referer: 'https://music.163.com/' },
  });
  const lrc = j?.lrc?.lyric || '';
  if (lrc) return lrcToPlain(lrc);
  // 有些歌只有翻译罗马音，没有原文
  const tlyric = j?.tlyric?.lyric || '';
  return tlyric ? lrcToPlain(tlyric) : '';
}

// ── QQ音乐：只用来取歌词（取流要会员，别浪费时间）──────────────────────

/** 搜QQ音乐，拿 songmid。返回`{mid, id, title, artists, album, durationSec}` 或null。*/
export async function qqSearchOne(keyword, { log = null } = {}) {
  const q = String(keyword || '').trim();
  if (!q) return null;
  const j = await getJson(
    `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(q)}&format=json&n=5&cr=1&new_json=1`,
    { headers: { Referer: 'https://y.qq.com/' } },
  );
  const list = j?.data?.song?.list || [];
  if (!list.length) return null;
  const want = nameScore(list[0].title || '', q);
  let best = null;
  for (const s of list) {
    const sc = nameScore(String(s.title || ''), q);
    if (!best || sc > best.score) best = { score: sc, s };
  }
  if (!best || (want > 0 && best.score < 0.5)) return null;
  const s = best.s;
  return {
    mid: s.mid || s.songmid || '',
    id: s.id || s.songid || '',
    title: String(s.title || ''),
    artists: (s.singer || []).map((x) => String(x?.name || '')).filter(Boolean),
    album: String(s.album?.name || ''),
    durationSec: Number(s.interval) || 0,
  };
}

/** QQ音乐歌词（不登录可用，`nobase64=1` 直接回文本）。*/
export async function qqLyric(mid, { log = null } = {}) {
  if (!mid) return '';
  const r = await req(
    `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(mid)}&format=json&nobase64=1&g_tk=5381`,
    { headers: { Referer: 'https://y.qq.com/portal/player.html' } },
  );
  if (!r || !r.ok) return '';
  let txt = '';
  try { txt = await r.text(); } catch { return ''; }
  let lyric = '';
  try { lyric = JSON.parse(txt)?.lyric || ''; } catch { return ''; }
  const plain = lrcToPlain(lyric);
  // 没拿到真歌词时接口会回「此歌曲为没有填词的纯音乐」之类，别当歌词用
  if (!plain || plain.length < 12) return '';
  if (/纯音乐|暂无歌词|没有填词|instrumental/i.test(plain)) return '';
  return plain;
}

// ── 酷我：搜索+ 直链 + 歌词（第二条能真下到音频的源）──────────────────
//
// 为什么值得写：酷我的`antiserver` 接口回一个*纯文本mp3 直链**：// 不需要vkey、不需要签名、不需要cookie（实测「青花瓷」回 200 / audio/mpeg / 1.1MB）。// 酷狗同期是废的（见下），QQ音乐要会员，所以能下音频的就剩网易云+ 酷我两条。
const KUWO_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * 搜酷我。返回`[{rid, name, artist, durationSec, formats, score}]` 按score 降序。 *
 * ★坑：接口回的不是合法 JSON ——键和字符串都用*单引号*，还有`\u0026` 这种转义。 * 直接 `JSON.parse` 必炸。做法：把单引号换成双引号再解析（够用，因为值里没有裸单引号）。 * ★坏2：`SONGNAME` 里带 `&nbsp;` HTML 实体，不清掉会让歌名匹配全失败。 */
export async function kuwoSearch(keyword, { limit = 8 } = {}) {
  const q = String(keyword || '').trim();
  if (!q) return [];
  const url = `http://search.kuwo.cn/r.s?all=${encodeURIComponent(q)}&ft=music&itemset=web_2013&client=kt&pn=0&rn=${limit}&rformat=json&encoding=utf8`;
  const r = await req(url, { headers: { Referer: 'https://www.kuwo.cn/' } });
  if (!r || !r.ok) return [];
  let txt = '';
  try { txt = await r.text(); } catch { return []; }
  let j = null;
  try { j = JSON.parse(txt); } catch {
    try { j = JSON.parse(txt.replace(/'/g, '"')); } catch { return []; }
  }
  const list = j?.abslist || [];
  const clean = (s) => String(s || '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\\u0026/g, '&').replace(/\s+/g, ' ').trim();
  return list.map((a) => {
    const name = clean(a.SONGNAME);
    return {
      rid: String(a.MUSICRID || a.DC_TARGETID || ''),
      name,
      artist: clean(a.ARTIST),
      durationSec: Number(a.DURATION) || 0,
      formats: String(a.MINFO || ''),
      score: nameScore(name, q),
    };
  }).filter((x) => x.rid).sort((a, b) => b.score - a.score);
}

/** 从酷我候选里挑一条（歌手优先，跟网易云同一套判据）。*/
function pickKuwo(cands, { song = '', artist = '' } = {}) {
  const want = String(song || '').trim();
  const who = String(artist || '').trim();
  let best = null;
  for (const c of cands) {
    if (!c.rid || !c.name) continue;
    if (c.durationSec && (c.durationSec < MIN_AUDIO_SEC || c.durationSec > 600)) continue;
    const ver = versionJudge(c.name);
    if (ver.kill) continue;
    const nameHit = want ? nameScore(c.name, want) : 1;
    if (want && nameHit < 0.55) continue;      // 同pickNetease：名字不像就不要
    let score = (want ? nameHit : 0.5) * ver.factor;
    let artistOk = true;
    if (who) {
      artistOk = artistMatch(c.artist, who);
      score = artistOk ? score + 0.35 : score * 0.6;
    }
    if (!best || score > best.score) best = { ...c, score, artistOk };
  }
  // 同pickNetease：点名了歌手却一个都对不上，说明这个源没原唱，别将就。
  if (best && who && !best.artistOk) return null;
  return best;
}

/** 酷我直链：`antiserver` 回纯文本 URL（不是JSON）。*/
export async function kuwoAudioUrl(rid, { log = null } = {}) {
  if (!rid) return '';
  const r = await req(`http://antiserver.kuwo.cn/anti.s?type=convert_url&format=mp3&response=url&rid=${encodeURIComponent(rid)}`, {
    headers: { Referer: 'https://www.kuwo.cn/' },
  });
  if (!r || !r.ok) return '';
  let txt = '';
  try { txt = (await r.text()).trim(); } catch { return ''; }
  // 失败时会回一段HTML/说明文字，只认http(s) 开头
  if (!/^https?:\/\//i.test(txt)) {
    if (log) log(`[找歌] 酷我没给直链（${txt.slice(0, 40)}），换源`);
    return '';
  }
  return txt;
}

/** 下酷我直链并验魔数。*/
export async function kuwoAudio(rid, { log = null } = {}) {
  const url = await kuwoAudioUrl(rid, { log });
  if (!url) return null;
  const r = await req(url, { headers: { Referer: 'https://www.kuwo.cn/' }, timeoutMs: 60_000 });
  if (!r || !r.ok) return null;
  const ab = await r.arrayBuffer().catch(() => null);
  if (!ab) return null;
  const buf = Buffer.from(ab);
  if (buf.length > MAX_AUDIO_BYTES) return null;
  if (!looksLikeAudio(buf)) {
    if (log) log('[找歌] 酷我回的不是音频，跳过');
    return null;
  }
  return { buffer: buf, ext: 'mp3' };
}

/** 酷我歌词（`newh5` 接口，lrclist 是结构化数组，不用自己解 LRC）。*/
export async function kuwoLyric(rid, { log = null } = {}) {
  const id = String(rid || '').replace(/^MUSIC_/, '');
  if (!id) return '';
  const j = await getJson(`http://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${id}`, {
    headers: { Referer: 'https://www.kuwo.cn/' },
  });
  const lines = j?.data?.lrclist || [];
  if (!Array.isArray(lines) || !lines.length) return '';
  const text = lines.map((x) => String(x?.lineLyric || '').trim())
    .filter((s) => s && !/^(作词|作曲|编曲|制作|混音|母带|监制|出品|发行)\s*[:：]/.test(s))
    .join('\n').trim();
  return text.length >= 20 ? text : '';
}

// ── 酷狗：只有搜索可用，取流一律无效（写下来免得下次重踩）──────────────
//
// 实测（026-11-16，「青花瓷」），//   · `songsearch.kugou.com/song_search_v2` 能搜到，返回 FileHash / AlbumID / 时长 ——可用。//   · 取流四个接口全部不灵，//       `wwwapi.kugou.com/play/songinfo`        →privilege 拦截，无 play_url
//       `wwwapi.kugou.com/yy/index.php`         →同上
//       `mobiles.kugou.com/api/v3/song/detail`  →`Access Deny ! No Actions !`
//       `m.kugou.com/app/i/getSongInfo.php`     →有authors/fileName，但 url 不backup_url 全空
//   即酷狗现在是「搜得到、下不到」。所以这里*只做搜索**，把结果交给调用方决定//   要不要拿去别的平台（或B站）换成音频 ——不写死循环重试。
export async function kugouSearch(keyword, { limit = 8 } = {}) {
  const q = String(keyword || '').trim();
  if (!q) return [];
  const j = await getJson(
    `https://songsearch.kugou.com/song_search_v2?keyword=${encodeURIComponent(q)}&page=1&pagesize=${limit}&platform=WebFilter&format=json`,
  );
  const list = j?.data?.lists || [];
  const strip = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
  return list.map((x) => {
    const name = strip(x.SongName);
    return {
      hash: String(x.FileHash || ''),
      albumId: String(x.AlbumID || ''),
      name,
      artist: strip(x.SingerName),
      durationSec: Number(x.Duration) || 0,
      score: nameScore(name, q),
    };
  }).filter((x) => x.name).sort((a, b) => b.score - a.score);
}

// ── 落库 ────────────────────────────────────────────────────────────────

function safeName(name, fallback = 'song') {
  const s = String(name || '').replace(/[\/:*?"<>|\\]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60);
  return s || fallback;
}

/** 存进正式曲库 songs/raw（下次报同一首歌 0 网络命中）。已存在同名就不覆盖。*/
export function saveSongToLibrary(file, title, artist = '') {
  try {
    const dir = path.join(ENGINE_ROOT, 'songs', 'raw');
    fs.mkdirSync(dir, { recursive: true });
    const base = safeName([title, artist].filter(Boolean).join(' - '), 'song');
    const ext = path.extname(file) || '.mp3';
    const dst = path.join(dir, base + ext);
    if (path.resolve(dst) === path.resolve(file)) return dst;
    if (fs.existsSync(dst)) return dst;
    fs.copyFileSync(file, dst);
    return dst;
  } catch {
    return file;
  }
}

function saveTempAudio(buffer, ext, stem) {
  const dir = path.join(ROOT, 'cache', 'fetch');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${safeName(stem, 'song')}-${Date.now().toString(36)}.${ext}`);
  fs.writeFileSync(file, buffer);
  return file;
}

// ── 第五级退让：音乐平台都没有时，去 GitHub 找出路─────────────────────
//
// 用户原话，026-11-16）：「音乐平台如果找不到就尝试在 github 上获取相关的架构」。// 这句话说了两件事，代码里就分成两条腿）//
//   A. **换后端（架构级）**：四个平台全挂，往往不是"没有这首歌，而是我们这几个//      免费直连接口被版权墙挡了。GitHub 上有一批开源音乐API（NeteaseCloudMusicApi
//      ★0k、Meting-API、GD 音乐台后端），它们自己维护签名与 cookie，能拿到直连
//      拿不到的东西。实测GD 的公开实例回「孤勇者/ 陈奕迅」原唱**320kbps 直链
//      10.2MB**，而我们直连网易云外链只有 128k、热门歌还常回版权说明页、//      实现：`musicApiBases()` 认环境变量`QQ_AGENT_MUSIC_API`（群友可以把自建的//      NeteaseCloudMusicApi 填进来，用逗号分隔多个），没填就用内置公开实例。//
//   B. **仓库音源（资源级：*：有发烧友把整张专辑的无损音轨直接放进GitHub
//      （实测huyongnd/JayMusicFiles 有158 首周杰伦 flac（5~35MB 一首）。//      这条路按「歌手」找仓库 →拼tree →精确匹配「歌手歌名.flac」→ 走镜像下 raw、//      命中率看有没有人做过这个歌手的合集：周杰伦、陈奕迅这种有，冷门/新歌基本没有
//      ——所以它排在最后，失败必须安静（不能让群友白等两次超时）。//
// 两条不写下来就会重踩的坑
// ------------------------
// 1) `raw.githubusercontent.com` 在国内*直连不通*（实测4ms 就fetch failed）。//    必须走镜像：`ghfast.top`（实测1.1MB/s，8MB 的flac 25 秒下完）→`gh-proxy.com`
//    →`ghproxy.net`。`cdn.jsdelivr.net` 对>20MB 的文件直接403（File size exceeded"），
//    flac 一律别走它。// 2) GitHub 仓库搜索**对歌名几乎没用*（`青花瓷flac` total=0、`稻香 mp3` total=0。//    `Taylor Swift flac` total=0），对「歌手」才有用。所以搜的是 artist，不是歌名。
/** 群友自建/第三方音乐API 实例。`QQ_AGENT_MUSIC_API=https://ncm.example.com` 即可接上。*/
const MUSIC_API_EXTRA = String(process.env.QQ_AGENT_MUSIC_API || '')
  .split(/[,;\s]+/)
  .map((s) => s.trim())
  .filter((s) => /^https?:\/\//i.test(s));

/** GD 音乐台后端（开源项目，公开实例）。支持source=netease / joox。*/
const GD_API = 'https://music-api.gdstudio.xyz/api.php';

/** GitHub raw 镜像，按实测速度排序。*/
const GH_MIRRORS = [
  (repo, br, p) => `https://ghfast.top/https://raw.githubusercontent.com/${repo}/${br}/${p}`,
  (repo, br, p) => `https://gh-proxy.com/https://raw.githubusercontent.com/${repo}/${br}/${p}`,
  (repo, br, p) => `https://ghproxy.net/https://raw.githubusercontent.com/${repo}/${br}/${p}`,
  (repo, br, p) => `https://raw.githubusercontent.com/${repo}/${br}/${p}`,
];

/** GitHub API 时token 只有 60 次小时，搜索结果必须缓存。*/
const ghCache = new Map();
const GH_CACHE_MS = 10 * 60 * 1000;

/**
 * 缓存包装。★ 空结果*不缓存*：GitHub 时token 时会被403 限流） * 那一轮必然回空；若把空结果缓存10 分钟，限流恢复后照样命中空缓存，
 * 表现为「明明有仓库却说没有」（实测踩过一次）。 */
async function ghCached(key, producer) {
  const now = Date.now();
  const hit = ghCache.get(key);
  if (hit && now - hit.at < GH_CACHE_MS) return hit.value;
  const value = await producer();
  const empty = Array.isArray(value) ? value.length === 0 : !value;
  if (!empty) ghCache.set(key, { at: now, value });
  return value;
}

async function ghJson(url, { timeoutMs = 15_000 } = {}) {
  const r = await req(url, { headers: { Accept: 'application/vnd.github+json' }, timeoutMs });
  if (!r || !r.ok) return null;
  try { return await r.json(); } catch { return null; }
}

/** 能用的音乐API 后端列表（自建的排前面）。*/
export function musicApiBases() {
  return [...MUSIC_API_EXTRA, GD_API];
}

/** GD 系接口的 GET。`types=search|url|lyric`。返回原始JSON 或null。*/
async function gdGet(params, { timeoutMs = 15_000 } = {}) {
  const qs = new URLSearchParams(params).toString();
  const r = await req(`${GD_API}?${qs}`, { timeoutMs });
  if (!r || !r.ok) return null;
  try { return await r.json(); } catch { return null; }
}

/**
 * 换后端搜歌。返回`[{id, name, artists, album, source}]`，按歌手/歌名筛过后：
 * 点名了歌手却一条都对不上→返回 `[]`（跟 pickNetease 同一个原则，不拿翻唱凑数）。 */
export async function gdSearch(keyword, { source = 'netease', limit = 6 } = {}) {
  const kw = String(keyword || '').trim();
  if (!kw) return [];
  const j = await gdGet({ types: 'search', source, name: kw, count: String(limit) });
  if (!Array.isArray(j)) return [];
  return j
    .filter((x) => x && x.id && x.name)
    .map((x) => ({
      id: String(x.id),
      name: String(x.name || ''),
      artists: (x.artist || []).map((a) => String(a || '')).filter(Boolean),
      album: String(x.album || ''),
      source,
    }));
}

/** 换后端取直链。`source=netease` 实测给 320k；`joox` 常有原唱但取流回空。*/
export async function gdAudioUrl(source, id, { br = 320, timeoutMs = 15_000 } = {}) {
  if (!source || !id) return '';
  const j = await gdGet({ types: 'url', source: String(source), id: String(id), br: String(br) }, { timeoutMs });
  const url = String(j?.url || '');
  return /^https?:\/\//i.test(url) ? url : '';
}

/** 换后端取流，验魔数。返回 `{buffer, ext}` 或 null。*/
export async function gdAudio(source, id, { br = 320, log = null, urlTimeoutMs = 15_000 } = {}) {
  const url = await gdAudioUrl(source, id, { br, timeoutMs: urlTimeoutMs });
  if (!url) {
    if (log) log(`[找歌] ${source} 没给直链（多半要会员）`);
    return null;
  }
  const r = await req(url, { timeoutMs: 60_000 });
  if (!r || !r.ok) return null;
  const ab = await r.arrayBuffer().catch(() => null);
  if (!ab) return null;
  const buf = Buffer.from(ab);
  if (buf.length > MAX_AUDIO_BYTES) return null;
  if (!looksLikeAudio(buf)) {
    if (log) log(`[找歌] ${source} 直链回的不是音频`);
    return null;
  }
  const ext = buf.slice(0, 4).toString('ascii') === 'fLaC' ? 'flac' : 'mp3';
  return { buffer: buf, ext };
}

/** 换后端取歌词（LRC →纯文本）。*/
export async function gdLyric(source, id) {
  if (!source || !id) return '';
  const j = await gdGet({ types: 'lyric', source: String(source), id: String(id) });
  const lrc = String(j?.lyric || '');
  return lrc ? lrcToPlain(lrc) : '';
}

/**
 * 按歌手找「把整张专辑放进 GitHub」的仓库。 *
 * 三个实测教训（026-11-16）：
 * 1) 关键词只用artist：把歌名拼进去total 直接归零（`青花瓷flac` →0 条）。 * 2) **不能只看 stars**。搜「周杰伦」按 stars 排，头部是`Some-Many-Books`（6k★，
 *    只是书单里提了一句）和`cirosantilli/x86-bare-metal-examples`（k★，完全无关）。 *    真正的音源仓库`huyongnd/JayMusicFiles`（58 首flac / 4.2GB）只有46★「 *    所以判据是 **体积**：一个装得下专辑的仓库至少几十MB，`size > 20MB` 才留下，
 *    排序也按体积降序 ——这条比stars 准得多。 * 3) 时token 只有 60 次小时，且**用完了会 403**。所以只搜两个词、结果强缓存） *    撞到 403 立刻收手（继续试只会更慢）。 */
export async function githubAudioRepos(artist, { limit = 6 } = {}) {
  const who = String(artist || '').trim();
  if (!who) return [];
  return ghCached(`repos:${who}:${limit}`, async () => {
    const seen = new Map();
    for (const q of [`${who} 合集`, who]) {
      const j = await ghJson(`https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&per_page=8`);
      if (!j) {
        // 403 限流：这一次注定白跑，别再发第二个搜索
        if (!seen.size) return [];
        break;
      }
      for (const it of j.items || []) {
        if (!it?.full_name || seen.has(it.full_name)) continue;
        const sizeMb = Number(it.size || 0) / 1024;
        // 装得下专辑的仓库才有音轨；几百KB 的都是脚本文档
        if (sizeMb < 20) continue;
        const blob = `${it.full_name} ${it.description || ''}`;
        if (!blob.includes(who)) continue;
        seen.set(it.full_name, {
          repo: it.full_name,
          branch: it.default_branch || 'main',
          stars: Number(it.stargazers_count || 0),
          sizeKb: Number(it.size || 0),
        });
      }
      if (seen.size >= limit) break;
    }
    // 体积降序（.2GB 的整张专辑合集排在25MB 的单曲前面
    return [...seen.values()].sort((a, b) => b.sizeKb - a.sizeKb).slice(0, limit);
  });
}

/** 拉仓库文件树里的音频（带缓存；tree 一次可能几百KB，别重复拉）。*/
async function githubAudioFiles(entry) {
  return ghCached(`tree:${entry.repo}@${entry.branch}`, async () => {
    const j = await ghJson(`https://api.github.com/repos/${entry.repo}/git/trees/${entry.branch}?recursive=1`, { timeoutMs: 20_000 });
    return (j?.tree || [])
      .filter((f) => f?.type === 'blob' && /\.(flac|mp3|m4a|wav|ape)$/i.test(f.path || ''))
      .map((f) => ({ path: f.path, size: Number(f.size || 0) }));
  });
}

/**
 * 在仓库树里挑「歌手歌名」那个文件。 *
 * 坑：flac 里常见`青花瓷(Live).flac`、`青花瓷- 钢琴版flac`） * 拿basename 去括号再打分，且路径必须带歌手名（合集里混着别人的歌）。 */
function pickGithubFile(files, { song = '', artist = '' } = {}) {
  const want = String(song || '').trim();
  const who = String(artist || '').trim();
  if (!want) return null;
  let best = null;
  for (const f of files) {
    const base = String(f.path).split('/').pop().replace(/\.[^.]+$/, '');
    if (who && !(f.path.includes(who) || base.includes(who))) continue;
    // 现场版伴奏/纯音乐先压下去
    const penal = /(live|伴奏|instrumental|karaoke|纯音乐|钢琴版|翻唱)/i.test(base) ? 0.5 : 0;
    const score = nameScore(base.replace(/[：\[【][^)）\]】]*[)）\]】]/g, '').trim(), want) - penal;
    if (score < 0.6) continue;
    if (!best || score > best.score) best = { ...f, score };
  }
  return best;
}

/** 从镜像下 raw 文件。ghfast 实测 1.1MB/s，8MB 的flac 纯25s。*/
async function githubRawDownload(entry, filePath, { log = null } = {}) {
  const enc = String(filePath).split('/').map(encodeURIComponent).join('/');
  for (const tpl of GH_MIRRORS) {
    const url = tpl(entry.repo, entry.branch, enc);
    const host = url.match(/^https?:\/\/([^/]+)/)?.[1] || '?';
    const t0 = Date.now();
    const r = await req(url, { timeoutMs: 180_000 });
    if (!r || !r.ok) {
      if (log) log(`[找歌] GitHub 镜像 ${host} 不通（${r?.status ?? 'ERR'}）`);
      continue;
    }
    const ab = await r.arrayBuffer().catch(() => null);
    if (!ab) continue;
    const buf = Buffer.from(ab);
    if (buf.length < 4096) continue;
    if (!looksLikeAudio(buf)) {
      if (log) log(`[找歌] GitHub 镜像 ${host} 回的不是音频`);
      continue;
    }
    if (log) log(`[找歌] GitHub ${entry.repo} 下载完成 ${(buf.length / 1048576).toFixed(1)}MB / ${((Date.now() - t0) / 1000).toFixed(1)}s（${host}）`);
    return buf;
  }
  return null;
}

/**
 * 第五级总入口：四个音乐平台 + B站都没拿到时，原GitHub 上找。 *
 * 先换后端（快，能拿320k 与原唱），再翻仓库（慢，但国内冷门歌有时真有人传）。 * 都失败返回null ——调用方据此决定要不要跟群友要素材。 */
export async function findSongOnGithub(rawName, { dir = null, log = null, save = true } = {}) {
  const raw = String(rawName || '').trim();
  if (!raw) return null;
  const { song, artist } = splitSongName(raw);
  const wanted = song || raw;
  const workDir = dir || path.join(ROOT, 'cache', 'fetch');
  const tried = [];

  // A. 换后端：哪些开源API 实例能拿到这首歌
  for (const [source, kw] of [
    ['netease', [wanted, artist].filter(Boolean).join(' ')],
    ['netease', wanted],
    ['joox', [wanted, artist].filter(Boolean).join(' ')],
  ]) {
    tried.push(`api:${source}`);
    try {
      const cands = await gdSearch(kw, { source, limit: 6 });
      if (!cands.length) continue;
      // 换后端这条源「同名不同版」特别多：GD 的netease 镜像会把「青花瓷（正式版）。
      // 挂在歌手「周杰伦.、街道办GDC/欧阳耀获」名不——那是山寨号，不是本尊。
      // 判据收紧到「歌名无版本后缀 + 歌手恰好一个人且就是她/他」，不满足宁可走仓库拿真无损」
      const pick = cands.find((c) => {
        const bare = !/[：\[【]/.test(String(c.name || ''));
        const okName = bare && nameScore(c.name, wanted) >= 0.9;
        const okWho = !artist || (c.artists.length === 1 && artistStrict(c.artists[0], artist));
        return okName && okWho;
      });
      if (!pick) {
        if (log) log(`[找歌] ${source} 后端有${cands.length} 条，但没有一条是「${wanted}。${artist ? ' / ' + artist : ''}`);
        continue;
      }
      if (log) log(`[找歌] GitHub 架构：${source} 后端命中 ${pick.name} - ${pick.artists.join('、') || '?'}`);
      const got = await gdAudio(source, pick.id, { br: 320, log });
      if (!got) continue;
      const file = saveTempAudio(got.buffer, got.ext, `${pick.name}-${pick.artists[0] || ''}`);
      const final = save ? saveSongToLibrary(file, pick.name || wanted, pick.artists[0] || artist) : file;
      if (save && final !== file && log) log(`[找歌] 已存进曲库：${path.basename(final)}`);
      const lyric = await gdLyric(source, pick.id);
      return {
        file: final,
        title: pick.name || wanted,
        artist: pick.artists.join('、') || artist,
        lyrics: lyric,
        source: `github-arch:${source}`,
        via: `api-${source}`,
        score: null,
        tried,
      };
    } catch (e) {
      if (log) log(`[找歌] ${source} 后端出错：${e?.message || e}`);
    }
  }

  // B. 翻仓库：有没有人把这个歌手的整张专辑传进 GitHub
  if (!artist) return null; // 没歌手就没法按仓库找，直接放弃
  tried.push('github-repo');
  const repos = await githubAudioRepos(artist, { limit: 6 });
  if (!repos.length) {
    if (log) log(`[找歌] GitHub 上没有「${artist}」的音源仓库`);
    return null;
  }
  for (const entry of repos) {
    try {
      const files = await githubAudioFiles(entry);
      if (!files.length) continue;
      const hit = pickGithubFile(files, { song: wanted, artist });
      if (!hit) continue;
      if (log) log(`[找歌] GitHub 仓库 ${entry.repo} 命中 ${hit.path}：${(hit.size / 1048576).toFixed(0)}MB）`);
      const buf = await githubRawDownload(entry, hit.path, { log });
      if (!buf) continue;
      const ext = hit.path.split('.').pop().toLowerCase();
      const file = saveTempAudio(buf, ext === 'flac' ? 'flac' : 'mp3', `${wanted}-${artist}`);
      const final = save ? saveSongToLibrary(file, wanted, artist) : file;
      if (save && final !== file && log) log(`[找歌] 已存进曲库：${path.basename(final)}`);
      const lyric = await lookupLyrics(wanted, artist, { log });
      return {
        file: final,
        title: wanted,
        artist,
        lyrics: lyric.text,
        source: `https://github.com/${entry.repo}/blob/${entry.branch}/${encodeURI(hit.path)}`,
        via: 'github-repo',
        score: hit.score,
        tried,
      };
    } catch (e) {
      if (log) log(`[找歌] GitHub ${entry.repo} 出错：${e?.message || e}`);
    }
  }
  return null;
}

/** 自检：GitHub 这条路通不通（搜索 API、镜像、换后端）。不抛错。*/
export async function githubArchReady() {
  const out = { api: false, repos: 0, mirror: false, gd: false, selfHost: MUSIC_API_EXTRA.length > 0 };
  try {
    const j = await ghJson('https://api.github.com/rate_limit', { timeoutMs: 8000 });
    out.api = !!j?.resources;
  } catch { /* 保持 false */ }
  try {
    out.repos = (await githubAudioRepos('周杰伦', { limit: 3 })).filter((r) => r.sizeKb > 10000).length;
  } catch { /* 保持 false */ }
  try {
    const probe = await req('https://ghfast.top/https://raw.githubusercontent.com/listen1/listen1_chrome_extension/master/manifest.json', { timeoutMs: 10_000 });
    out.mirror = !!probe?.ok;
  } catch { /* 保持 false */ }
  try {
    out.gd = (await gdSearch('孤勇者 陈奕迅', { limit: 3 })).length > 0;
  } catch { /* 保持 false */ }
  return out;
}

// ── 主入口──────────────────────────────────────────────────────────────

/**
 * 只给歌名，把「原曲音频+ 歌词」都弄回来。 *
 * 顺序（每一步都是「更慢更不可靠」的退让，能省一笔算一笔）： *   ①本地曲库 / 点歌台缓存——0 网络
 *   ①网易云外链——一次搜索+ 一次302，直接给 mp3（最快，且能同时拿歌词）
 *   ①酷我 ——网易云版权受限时常常有原唱 *   ①B站搜原曲（yt-dlp 下轨）——慢十几秒，但覆盖面最广（冷门/翻唱/原创） *   ①GitHub ——换开源API 后端（能拿320k 原唱） 翻发烧友传进仓库的无损音转 *      （用户要求：音乐平台找不到就去github 找架构）
 *
 * 歌词则并行去取：网易云→QQ音乐。两边都拿不到就返回空串（调用方据此决定要不要素材）。 *
 * @returns {Promise<{
 *   file: string, title: string, artist: string,
 *   lyrics: string, source: string, via: string, score: number|null,
 *   tried: string[]
 * } | null>}  彻底找不到返回null（不算错误）
 */
export async function findSongOnline(rawName, { dir = null, log = null, save = true } = {}) {
  const raw = String(rawName || '').trim();
  if (!raw) return null;
  const { song, artist } = splitSongName(raw);
  const wanted = song || raw;
  const workDir = dir || path.join(ROOT, 'cache', 'fetch');
  const tried = [];

  // ①本地已有
  const local = findLocalSong(wanted) || findCachedPlaylistAudio(wanted);
  if (local?.path && fs.existsSync(local.path)) {
    if (log) log(`[找歌] 曲库里已有「${local.base || local.title || wanted}」`);
    // 曲库文件名一律是「歌名 - 歌手」，直接把 base 当标题会让群友看到
    // 《晴天-周杰伦》这种标题（点播卡片上尤其难看）。拆开：前半是歌名，后半是歌手。
    const base = String(local.base || local.title || wanted);
    const cut = base.match(/^(.*?)\s*[-–—_|·]+\s*(\S.{0,40})$/);
    const title = (cut ? cut[1] : base).trim() || wanted;
    const who = String(artist || (cut ? cut[2] : '')).trim();
    const lyrics0 = await lookupLyrics(base, who, { log });
    return {
      file: local.path,
      title,
      artist: who,
      lyrics: lyrics0.text,
      source: '',
      via: 'library',
      score: local.score ?? null,
      tried,
    };
  }

  // ①网易云：搜索 →外链（音频）+ 歌词，一次两得
  tried.push('netease');
  let hit = null;
  // 找是找到了，但*不敢当原唱*的，先押着，让 B站先争一把真原唱。
  // 两种情况要押：① 点名了歌手、这条歌手对不上（综艺现在翻唱版）：
  // ①压根没点歌手 ——平台满分也分不出原唱和翻唱（实测 hype boy 回「泪痕、霓虹灯」版）。
  // 押着的同时*先不入库**，免得曲库里留下一个错的人，下次报同一首歌直接被它命中。
  let weak = null;
  const holdWeak = (cand) => {
    if (!weak || (cand.score ?? 0) > (weak.score ?? 0)) {
      if (weak?.file && weak.file !== cand.file) { try { fs.unlinkSync(weak.file); } catch { /* 临时文件，删不掉就算了*/ } }
      weak = cand;
    }
  };
  /**
   * 只有「点了歌手、平台这条就是这个人唱的、分数够、而且不是现场/XX版」才配直接当原唱。   * 最后那条是 2026-11-16 实测补的：`周杰伦七里香` 时酷我头部回
   * `七里香(2024嘉年华世界巡回演唱会福州立` ——歌手、歌名全对，分数 1.15）   * 但那是演唱会现场，观众声、掌声一起进翻唱，成品很脏。现场版一律押后让 B站找录音室」   */
  const isOriginal = (score, name) => Boolean(artist)
    && (score ?? 0) >= WEAK_HIT_SCORE
    && versionJudge(name).factor >= 1;
  let lyrics = { text: '', from: '' };
  try {
    const cands = await neteaseSearch(wanted, { limit: 8 });
    if (cands.length) {
      const pick = pickNetease(cands, { song: wanted, artist });
      if (!pick) {
        if (log) log(`[找歌] 网易云有 ${cands.length} 条结果，但没有一条像「${wanted}」`);
      } else {
        if (log) log(`[找歌] 网易云命中：${pick.name} - ${pick.artists.join('、') || '未知'}：${pick.durationSec}s，匹配${pick.score.toFixed(2)}）`);
        // 优先尝试 320k/无损源（5s 快速探测），拿不到再无感回退 128k 外链，减少 Demucs 分离高频损伤
        let got = await gdAudio('netease', String(pick.id), { br: 320, urlTimeoutMs: 5000, log: null }).catch(() => null);
        let viaTag = got ? 'netease-hq' : 'netease-outer';
        if (got && log) log(`[找歌] 网易云高码率直取成功（${got.ext.toUpperCase()}，${Math.round(got.buffer.length / 1024)}KB）`);
        if (!got) got = await neteaseAudio(pick.id, { log });
        if (got) {
          const file = saveTempAudio(got.buffer, got.ext, `${pick.name}-${pick.artists[0] || ''}`);
          const title = pick.name || wanted;
          const gotLyrics = await neteaseLyric(pick.id, { log });
          if (log && gotLyrics) log(`[找歌] 顺带拿到歌词 ${gotLyrics.length} 字`);
          const cand = {
            file, title, artist: pick.artists.join('、') || artist,
            source: `https://music.163.com/song?id=${pick.id}`,
            via: viaTag, score: pick.score,
            lyricsText: gotLyrics,
          };
          // 音频和歌词通常同一个id，直接一起拿，省一次搜索
          if (isOriginal(pick.score, pick.name)) {
            lyrics = { text: gotLyrics, from: 'netease' };
            hit = cand;
          } else {
            if (log) log(`[找歌] 网易云这条${pick.name} - ${cand.artist || '未知'}：${(pick.score ?? 0).toFixed(2)} 分）不敢当原唱，先去 B站找一把`);
            holdWeak(cand);
          }
        }
      }
    }
  } catch (e) {
    if (log) log(`[找歌] 网易云这条源出错：${e?.message || e}`);
  }

  // ①酷我：第二条能真下到音频的源。网易云版权受限（回说明页）时它常常有。
  //    也多给它一次机会：先用「歌名+ 歌手」精确搜，不行再退回纯歌名。
  if (!hit) {
    tried.push('kuwo');
    for (const kw of [[wanted, artist].filter(Boolean).join(' '), wanted]) {
      if (!kw) continue;
      try {
        const cands = await kuwoSearch(kw, { limit: 8 });
        const pick = pickKuwo(cands, { song: wanted, artist });
        if (!pick) {
          if (log) log(`[找歌] 酷我「${kw}」没有像样的结果`);
          continue;
        }
        if (log) log(`[找歌] 酷我命中（${pick.name} - ${pick.artist || '未知'}：${pick.durationSec}s，匹配${pick.score.toFixed(2)}）`);
        const got = await kuwoAudio(pick.rid, { log });
        if (!got) continue;
        const file = saveTempAudio(got.buffer, got.ext, `${pick.name}-${pick.artist}`);
        const title = pick.name || wanted;
        const gotLyrics = await kuwoLyric(pick.rid, { log });
        if (log && gotLyrics) log(`[找歌] 顺带拿到歌词 ${gotLyrics.length} 字`);
        const cand = {
          file, title, artist: pick.artist || artist,
          source: `https://www.kuwo.cn/play_detail/${pick.rid}`,
          via: 'kuwo', score: pick.score,
          lyricsText: gotLyrics,
        };
        if (isOriginal(pick.score, pick.name)) {
          lyrics = { text: gotLyrics, from: 'kuwo' };
          hit = cand;
          break;
        }
        if (log) log(`[找歌] 酷我这条 ${pick.name} - ${cand.artist || '未知'}：${(pick.score ?? 0).toFixed(2)} 分）不敢当原唱，先去 B站找一把`);
        holdWeak(cand);
      } catch (e) {
        if (log) log(`[找歌] 酷我这条源出错：${e?.message || e}`);
      }
    }
  }

  // ①B站：覆盖面最广的一条（冷门/原创/只有 B站有搬运）。
  //    ★现在不再只是「音乐平台全挂」才走这里——平台给的是烂版本（翻唱综艺现场）
  //    也走这里，因为B站上真原唱比平台全，用户要的是「唱对那首歌」，不是「有个文件就行」。
  if (!hit) {
    tried.push('bilibili');
    try {
      // 会raw（可能是「歌名歌手」）而不是wanted ——fetchSongByName 自己会拆）
      // 拆出歌手才能用「歌名歌手」这一档关键词，挑原唱准得多。
      const web = await fetchSongByName(raw, { dir: workDir, log, save });
      if (web?.file) {
        hit = {
          file: web.file, title: web.title || wanted, artist: web.artist || artist,
          source: web.source || '', via: web.via || 'bilibili-search', score: web.score ?? null,
          biliScore: web.score ?? null,
        };
        // B站那边自己存过库了；把平台那条烂版本的文件删掉
        if (weak?.file) { try { fs.unlinkSync(weak.file); } catch { /* 临时文件 */ } weak = null; }
      }
    } catch (e) {
      if (log) log(`[找歌] B站这条源出错：${e?.message || e}`);
    }
  }

  // ④·B站也没找到（没这首歌/ 搜不到）→退回刚才押着的那条平台版本。
  //    宁可唱「同名歌的翻唱现场版」，也不要反过来跟群友要素材 ——
  //    用户明确要求：没歌就自己去B站找，别让别人给链接。
  if (!hit && weak) {
    if (log) log(`[找歌] B站没有更合适的，退回${weak.via} 那条（${(weak.score ?? 0).toFixed(2)} 分）`);
    const final = save ? saveSongToLibrary(weak.file, weak.title, weak.artist) : weak.file;
    if (save && final !== weak.file && log) log(`[找歌] 已存进曲库：${path.basename(final)}`);
    hit = {
      file: final, title: weak.title, artist: weak.artist,
      source: weak.source, via: weak.via, score: weak.score,
    };
    lyrics = { text: weak.lyricsText || '', from: weak.via };
    weak = null;
  }

  // ①最后一条：GitHub（换开源API 后端 / 翻发烧友传的整张专辑）
  //    用户要求「音乐平台如果找不到就尝试在 github 上获取相关的架构」。
  //    这条路慢（API 搜索 + tree + 镜像下载，可能要二三十秒），所以必须最后试。
  if (!hit) {
    try {
      const gh = await findSongOnGithub(raw, { dir: workDir, log, save });
      if (gh?.file) {
        hit = gh;
        lyrics = { text: gh.lyrics || lyrics.text, from: gh.via };
        tried.push(...gh.tried);
      } else {
        tried.push('github');
      }
    } catch (e) {
      if (log) log(`[找歌] GitHub 这条源出错：${e?.message || e}`);
      tried.push('github');
    }
  }

  // 有音频但没歌词→单独去取（顺序：网易云已试过，这里试 QQ音乐）
  if (hit && !lyrics.text) {
    lyrics = await lookupLyrics(hit.title || wanted, hit.artist || artist, { log, skipNetease: true });
  }

  // 押着的备用版本如果最后没用上，把它的临时文件清掉（cache/fetch 别越堆越大）
  if (weak?.file) { try { fs.unlinkSync(weak.file); } catch { /* 临时文件，删不掉就算了*/ } }

  if (!hit) return null;
  return { ...hit, lyrics: lyrics.text || '', tried };
}

/**
 * 只找歌词（歌名[+歌手]）。 *
 * 两处坑：
 *   · 网易云搜出来的第一条常是翻唱，歌词也跟着错。所以歌手对得上才加分。 *   · QQ音乐对纯音乐/没填词的歌不报错，回一句「此歌曲为没有填词的纯音乐」—— *     那种要被 qqLyric 里的正则挡掉，否则会把说明文字当歌词唱出来。 */
export async function lookupLyrics(name, artist = '', { log = null, skipNetease = false } = {}) {
  const raw = String(name || '').trim();
  if (!raw) return { text: '', from: '' };
  const { song, artist: extra } = splitSongName(raw);
  const wanted = song || raw;
  const who = String(artist || extra || '').trim();

  if (!skipNetease) {
    try {
      const cands = await neteaseSearch(wanted, { limit: 8 });
      const pick = pickNetease(cands, { song: wanted, artist: who });
      if (pick) {
        const text = await neteaseLyric(pick.id, { log });
        if (text && text.length >= 20) {
          if (log) log(`[歌词] 网易云：${pick.name} - ${pick.artists.join('、') || '?'}：${text.length} 字）`);
          return { text, from: 'netease' };
        }
      }
    } catch (e) {
      if (log) log(`[歌词] 网易云取词出错：${e?.message || e}`);
    }
  }

  // 酷我（`lrclist` 结构化，最省事的一条）
  try {
    const cands = await kuwoSearch(wanted, { limit: 8 });
    const pick = pickKuwo(cands, { song: wanted, artist: who });
    if (pick) {
      const text = await kuwoLyric(pick.rid, { log });
      if (text.length >= 20) {
        if (log) log(`[歌词] 酷我：${pick.name} - ${pick.artist || '?'}：${text.length} 字）`);
        return { text, from: 'kuwo' };
      }
    }
  } catch (e) {
    if (log) log(`[歌词] 酷我取词出错：${e?.message || e}`);
  }

  try {
    const q = await qqSearchOne([wanted, who].filter(Boolean).join(' '), { log });
    if (q?.mid) {
      const text = await qqLyric(q.mid, { log });
      if (text && text.length >= 20) {
        if (log) log(`[歌词] QQ音乐：${q.title} - ${q.artists.join('、') || '?'}：${text.length} 字）`);
        return { text, from: 'qq' };
      }
    }
  } catch (e) {
    if (log) log(`[歌词] QQ音乐取词出错：${e?.message || e}`);
  }

  return { text: '', from: '' };
}

/** 自检：各源都通不通（设置页/ 测试用）。不抛错。*/
export async function onlineMusicReady() {
  const probe = '青花瓷';
  const out = { netease: false, kuwo: false, qq: false, kugou: false, bili: null };
  try { out.netease = (await neteaseSearch(probe, { limit: 3 })).length > 0; } catch { /* 保持 false */ }
  try { out.kuwo = (await kuwoSearch(probe, { limit: 3 })).length > 0; } catch { /* 保持 false */ }
  try { out.qq = !!((await qqSearchOne(probe))?.mid); } catch { /* 保持 false */ }
  try { out.kugou = (await kugouSearch(probe, { limit: 3 })).length > 0; } catch { /* 保持 false */ }
  try {
    const { linkDowloaderReady } = await import('./link-audio.js');
    out.bili = await linkDowloaderReady();
  } catch { out.bili = false; }
  return out;
}
