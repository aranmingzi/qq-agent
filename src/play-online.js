// 「点歌台里没有 → 自己上网找」的统一入口。
//
// 为什么要有这一层
// --------------
// 点歌台（playlist.js）只认「本机 B站 缓存里已经躺着的原曲」，它是离线扫描产物，
// 不联外网。于是群友点一首没缓存过的歌，play_song 只能回「歌单里没有」——
// 而唱歌那条链路（sing_lyrics / sing_cover）早就会自己上网扒了。
// 两条链路对群友来说是同一句话「放首XX」，行为却不一样，这就是 bug。
//
// 这里把「上网找原曲 → 落成可播放的 track → 交给 playback 发货」收成一处，
// 让 play_song（自然语言）和 #点歌（确定性指令）共用同一套兜底。
//
// 注意：找回来的音源是 songs/raw 里的音频文件（B站 音轨 / 平台外链），
// 不是点歌台的 m4s 缓存，所以这里现造一个「伪 track」给 playback 用 ——
// playback 只依赖 {id, title, artist, duration, audio.path}，转码/发语音条/串行发送
// 全都能照旧复用，统计也会记上。

import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';
import { findSongOnline } from './song-online.js';
import { resolveLinkAudio } from './link-audio.js';
import { probeMedia } from './media-tools.js';
import { playTrack } from './playback.js';

function webId(keyword, file) {
  // 同一首歌落到同一个 id 上：转码产物（data/playlist/audio/<id>.mp3）才能命中缓存，
  // 第二次点同一首就不用再转一遍。
  const base = path.basename(String(file || '')).replace(/[^\w.-]+/g, '_').slice(0, 50);
  const slug = String(keyword || '').replace(/[^\w\u3400-\u9fff]+/g, '_').slice(0, 20);
  return `web-${slug || 'song'}-${base || 'audio'}`;
}

async function durationOf(file) {
  try {
    const p = await probeMedia(file).catch(() => null);
    return p?.ok ? Math.round(p.duration || 0) : 0;
  } catch {
    return 0;
  }
}

/**
 * 把一份已经下到本地的音频包装成 playback 能吃的 track。
 * @param {{file:string, title:string, artist?:string, via?:string}} hit
 */
export async function trackFromFile(hit, { keyword = '' } = {}) {
  const file = String(hit?.file || '');
  if (!file || !fs.existsSync(file)) return null;
  const title = String(hit?.title || '').trim() || String(keyword || '').trim() || path.basename(file);
  const artist = String(hit?.artist || '').trim();
  const duration = await durationOf(file);
  // size 必须是真的：isAudioCached 靠 sig.src.size 判断「这份 mp3 是不是这个源转出来的」，
  // 写死 0 会让换了同名的另一个文件也命中旧缓存。
  let size = 0;
  try { size = fs.statSync(file).size; } catch { size = 0; }
  return {
    id: webId(keyword || title, file),
    no: 0,
    title,
    artist,
    album: '',
    kind: 'song',
    duration,
    status: 'ok',
    plays: 0,
    audio: { path: file, name: path.basename(file), size, ext: path.extname(file) },
    source: { platform: 'online', via: hit?.via || 'online' },
    fromWeb: true,
    via: hit?.via || 'online',
  };
}

/**
 * 只找不播：点歌台没有时上网捞原曲。
 * @returns {Promise<{track:object, hit:object}|null>}
 */
export async function findOnlineTrack(keyword, { log = null, save = true } = {}) {
  const kw = String(keyword || '').trim();
  if (!kw) return null;
  if (log) log(`[点歌] 点歌台里没有《${kw}》，自己上网找…`);
  const hit = await findSongOnline(kw, { dir: path.join(ROOT, 'cache', 'fetch'), log, save });
  if (!hit?.file) return null;
  const track = await trackFromFile(hit, { keyword: kw });
  if (!track) return null;
  if (log) log(`[点歌] 上网找到：${track.title}${track.artist ? ' - ' + track.artist : ''}（来源 ${hit.via}）`);
  return { track, hit };
}

/** 群友直接给了缓存里没有的 BV 号：把那条视频的音轨下下来当场播。 */
export async function trackFromBvid(bvid, { log = null } = {}) {
  const b = String(bvid || '').trim();
  if (!/^BV[0-9A-Za-z]{10}$/.test(b)) return null;
  if (log) log(`[点歌] BV ${b} 不在缓存里，直接去下音轨…`);
  const got = await resolveLinkAudio(`https://www.bilibili.com/video/${b}`, {
    dir: path.join(ROOT, 'cache', 'fetch'), stem: `bili-${b}`, log,
  });
  if (!got?.file) return null;
  const track = await trackFromFile({ ...got, via: got.via || 'bilibili-direct' }, { keyword: b });
  if (!track) return null;
  return { track, hit: got };
}

/**
 * 找 + 播，一条龙。找不到返回 null，调用方按「确实没有」处理。
 * @returns {Promise<{track, hit, mode, seconds, totalMs}|null>}
 */
export async function playOnlineSong(sender, chatKey, keyword, {
  requester = '', replyToMessageId = null, log = null, mode = null,
} = {}) {
  const found = await findOnlineTrack(keyword, { log });
  if (!found) return null;
  const out = await playTrack(sender, chatKey, found.track, {
    requester, replyToMessageId, mode,
  });
  return { ...out, hit: found.hit, track: found.track };
}

/** 同上，但按 BV 号。 */
export async function playOnlineBvid(sender, chatKey, bvid, {
  requester = '', replyToMessageId = null, log = null, mode = null,
} = {}) {
  const found = await trackFromBvid(bvid, { log });
  if (!found) return null;
  const out = await playTrack(sender, chatKey, found.track, {
    requester, replyToMessageId, mode,
  });
  return { ...out, hit: found.hit, track: found.track };
}
