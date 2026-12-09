// 点歌路由器：先看「手上有什么素材」，再决定这首歌该怎么唱。
//
// 为什么需要这一层
// ----------------
// 之前的工具是并列的：sing_lyrics（歌词→算法旋律）和 sing_cover（原曲→RVC）。
// 模型靠 description 自己猜该用哪个，结果很糟：
//   * 群友说「唱反方向的钟」，明明 songs/raw/ 里就有原曲，却走了 sing_lyrics，
//     用算法编一个完全不像的调 —— 听众第一反应是「这根本不是这首歌」；
//   * 反过来，只有歌词的时候模型偶尔会去调 cover，找不到文件再失败。
//
// 判据其实非常确定，不该交给模型猜：
//   有原曲音频  → 翻唱（RVC 跟原唱的音准/节奏/颤音，天然完美）
//   只有歌词    → DiffSinger；旋律库里有这首就按原曲旋律，没有才算法生成
//
// 这个模块只做决策，不执行。执行分别落在 song-jobs.js（队列）里。
//
// 匹配规则为什么这么写
// --------------------
// 群友不会精确报文件名：「唱个反方向的钟」「来首《反方向的钟》dj版」。
// 所以要剥掉书名号/标点/常见后缀，再做「完全相等 → 包含 → 二元组重合度」三级匹配。
// 二元组（bigram）重合度对中文短名字够用，且比 Levenshtein 更不容易被单字差异骗到。

import fs from 'node:fs';
import path from 'node:path';
import { ENGINE_ROOT } from './config.js';
import { PLAYLIST_DIR, searchTracks } from './playlist.js';

const AUDIO_EXT = new Set(['.wav', '.mp3', '.flac', '.m4a', '.ogg', '.aac', '.ape']);

// 扫描顺序即优先级：songs/raw 是「正式曲库」，songs/ 根目录是随手放的，
// background_music 里是历史分离产物（只剩伴奏，翻唱价值低，放最后兜底）。
const SONG_DIRS = [
  { dir: path.join(ENGINE_ROOT, 'songs', 'raw'), priority: 3 },
  { dir: path.join(ENGINE_ROOT, 'songs'), priority: 2 },
  { dir: path.join(ENGINE_ROOT, 'background_music'), priority: 1 },
];

// 这些是链路中间产物，不是「一首歌」。拿它们去翻唱只会得到一段破碎音频。
const ARTIFACT_RE = /(-vocal\d*|-vocals?\b|-seg\d*|-hp\b|-chorus|-rvc\b|-f0\b|_st\d+|_路线A_|\binst\b|^test-|\.norm\b|-16k\b|^queue-)/i;

const MELODY_DIR = path.join(ENGINE_ROOT, 'songs', 'melodies');

/**
 * 旋律库里已有的曲名。
 *
 * ★ 目录才是权威，index.json 只当补充。
 *   以前的实现是「有 index.json 就只读它」，结果 index.json 从 2026-10-18 起就没人维护
 *   （只剩反方向的钟/我的悲伤是水做的两条），后来扒出来的 侧脸/牵丝戏 全被漏掉 ——
 *   `sing_lyrics` 的 melody 枚举只有 2 首，`findMelody()` 也匹配不到，白扒了谱。
 *   所以现在反过来：列目录拿实际存在的谱，再并上 index.json 里确实有文件的条目。
 */
export function listMelodyNames() {
  const names = [];
  const seen = new Set();
  const add = (n) => {
    const s = String(n || '').trim();
    if (!s || seen.has(s)) return;
    if (!fs.existsSync(path.join(MELODY_DIR, s + '.json'))) return; // 有名字没文件 = 加了也没用
    seen.add(s);
    names.push(s);
  };
  try {
    if (fs.existsSync(MELODY_DIR)) {
      for (const f of fs.readdirSync(MELODY_DIR)) {
        if (f.endsWith('.json') && f !== 'index.json') add(f.replace(/\.json$/, ''));
      }
    }
    const idx = path.join(MELODY_DIR, 'index.json');
    if (fs.existsSync(idx)) {
      for (const k of Object.keys(JSON.parse(fs.readFileSync(idx, 'utf8')))) add(k);
    }
  } catch {
    /* 读不动就当空库，上层会回退算法旋律 */
  }
  return names;
}

/**
 * 读 flac 头里 STREAMINFO 的时长（秒）。非 flac / 读失败返回 0。
 *
 * 为什么要它：曲库现在会收无损 flac（酷狗解密出来的原文件就是 flac），
 * 而下面「<25 秒的明显是片段，别进曲库」这条过滤只对 wav 生效过 ——
 * 不补的话，一段 10 秒的 flac 试听也会被当成一首歌参与匹配。
 * 只读文件头 64 字节，扫描曲库时不会变慢。
 */
function flacSeconds(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(64);
    fs.readSync(fd, head, 0, 64, 0);
    fs.closeSync(fd);
    if (head.toString('ascii', 0, 4) !== 'fLaC') return 0;
    // head[4] = 首个 metadata block 头（1 bit last + 7 bit type），STREAMINFO 必须是 type 0；
    // 紧接 3 字节长度（固定 34）—— 所以 STREAMINFO 数据从 **head[8]** 开始，
    // 别再按「1 字节 header」去数，会整体错 3 字节，算出来的时长能差到几千万秒。
    if ((head[4] & 0x7f) !== 0) return 0;
    // min/max blocksize(2+2) + min/max framesize(3+3) 共 10 字节，采样信息在第 18 字节
    const b = head.subarray(18, 26);
    const sr = (b[0] << 12) | (b[1] << 4) | (b[2] >> 4);
    // 36 bit 总采样数：高 4 位在 b[3] 低半字节，必须用乘法（<<32 会溢出成 32 位）
    const total = (b[3] & 0x0f) * 0x100000000 + b.readUInt32BE(4);
    if (!sr || !total) return 0;
    return total / sr;
  } catch {
    return 0;
  }
}

/** 读 wav 头里的时长（秒）。非 wav / 读失败返回 0。 */
function wavSeconds(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(64);
    fs.readSync(fd, head, 0, 64, 0);
    fs.closeSync(fd);
    if (head.toString('ascii', 0, 4) !== 'RIFF') return 0;
    let off = 12;
    let byteRate = 0;
    let dataLen = 0;
    // 只扫前 64 字节不够（fmt 块可能更靠后），退化为按文件大小估算
    if (head.toString('ascii', 12, 16) === 'fmt ') byteRate = head.readUInt32LE(28);
    const size = fs.statSync(file).size;
    if (byteRate > 0) {
      dataLen = size - 44;
      return dataLen / byteRate;
    }
    return 0;
  } catch {
    return 0;
  }
}

/** 扫描本地可翻唱曲目。结果按优先级 + 时长降序，短于 25 秒的中间产物会被过滤。 */
let _songsCache = { at: 0, list: [] };

export function listLocalSongs({ ttlMs = 10000, fresh = false } = {}) {
  if (!fresh && Date.now() - _songsCache.at < ttlMs) return _songsCache.list;
  const out = [];
  const seen = new Set();
  for (const { dir, priority } of SONG_DIRS) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile()) continue;
      const ext = path.extname(e.name).toLowerCase();
      if (!AUDIO_EXT.has(ext)) continue;
      if (ARTIFACT_RE.test(e.name)) continue;
      const full = path.join(dir, e.name);
      const key = path.resolve(full);
      if (seen.has(key)) continue;
      const base = e.name.slice(0, -ext.length);
      // 同名的 raw 优先，不重复收录
      const nameKey = `${base}`.toLowerCase();
      if (seen.has('name:' + nameKey)) continue;
      const durSec = ext === '.wav' ? Math.round(wavSeconds(full) * 10) / 10
        : ext === '.flac' ? Math.round(flacSeconds(full) * 10) / 10
          : 0;
      if (durSec > 0 && durSec < 25) continue; // 明显是片段
      seen.add(key);
      seen.add('name:' + nameKey);
      out.push({ path: full, base, nameKey, ext, durSec, priority });
    }
  }
  const sorted = out.sort((a, b) => (b.priority - a.priority) || (b.durSec - a.durSec));
  _songsCache = { at: Date.now(), list: sorted };
  return sorted;
}

/** 归一化：去书名号/引号/标点/空白，小写，去掉「dj版」这类尾巴。 */
function normalize(s) {
  return String(s || '')
    .replace(/[《》「」【】《》"'“”‘’]/g, '')
    .replace(/\.(wav|mp3|flac|m4a|ogg|aac)$/i, '')
    .replace(/[_\-—]+/g, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/(dj|live|伴奏|翻唱|完整版|高音质|原唱|铃声)版?$/i, '')
    .replace(/[\s，。！？、；：,.!?;:~·…]/g, '')
    .toLowerCase()
    .trim();
}

function bigrams(s) {
  const out = new Set();
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  if (s.length === 1) out.add(s);
  return out;
}

/** 两个名字的相似度 0~1。1=完全相等。 */
export function nameScore(a, b) {
  const x = normalize(a);
  const y = normalize(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) {
    // ★ 包含关系只在「差出来的那截是歌手名/修饰词」时才算数。
    //   原实现无条件给 0.78 起，于是「完全不存在的一首测试歌XYZ」把「X Y Z（完）」整个含住，
    //   拿 0.81 分当命中 —— 一首亲宝文化的儿歌被当成群友点的那首唱了出来（2026-11-16 实测）。
    //   真歌手名很短（晴天 / 晴天周杰伦 差 3 字），假重合差得很长（差 11 字），
    //   所以按「差出来的字数」卡：不超过 6 字、也不超过短名本身长度，才算同一个名字。
    const min = Math.min(x.length, y.length);
    const extra = Math.max(x.length, y.length) - min;
    if (extra <= Math.max(6, min)) {
      return 0.78 + 0.12 * (min / Math.max(x.length, y.length));
    }
  }
  const bx = bigrams(x);
  const by = bigrams(y);
  if (!bx.size || !by.size) return 0;
  let inter = 0;
  for (const g of bx) if (by.has(g)) inter += 1;
  const dice = (2 * inter) / (bx.size + by.size);
  return dice >= 0.45 ? dice * 0.8 : 0;
}

/**
 * 文件名「歌名 - 歌手」拆成两半。
 * 曲库落盘一律按「歌名 - 歌手」命名（自己扒的、群友传的、B站 下的都是），
 * 所以尾巴那一半永远是歌手位 —— 这是判断「一个词到底是歌名还是歌手」的唯一硬证据。
 */
function splitBase(base) {
  const s = String(base || '')
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/[《》「」【】]/g, ' ')
    .trim();
  const m = s.match(/^(.*?)\s*[-–—_|·]+\s*(\S.{0,40})$/);
  if (!m) return { head: s, tail: '' };
  return { head: m[1].trim(), tail: m[2].trim() };
}

/** 只留文字本身（去空格/连字符/标点，小写），用来判等。 */
function looseKey(s) {
  return String(s || '').replace(/[\s\-–—_|·、:：'"“”‘’]/g, '').toLowerCase();
}

/**
 * 这个词在曲库里出现的位置：'song'（歌名位）/ 'artist'（歌手位）/ ''（曲库里没有）。
 * 用途：「周杰伦 七里香」要判断哪个是歌名，靠的就是这个 —— 见 link-audio 的 splitSongName。
 */
export function libraryWordRole(word) {
  const w = looseKey(word);
  if (!w || w.length < 2) return '';
  let song = false;
  let artist = false;
  for (const s of listLocalSongs()) {
    const { head, tail } = splitBase(s.base);
    if (looseKey(head) === w) song = true;
    if (tail && looseKey(tail) === w) artist = true;
    if (song && artist) break;
  }
  return song ? 'song' : artist ? 'artist' : '';
}

/**
 * 在本地曲库里找这首歌。
 * @returns {{path, base, score, durSec}|null} 相似度 ≥ 阈值才返回。
 */
export function findLocalSong(title, { minScore = 0.55 } = {}) {
  if (!title) return null;
  const q = looseKey(title);
  // ★ 只在歌手位对上（「周杰伦」对上「晴天-周杰伦」的尾巴）不算这首歌。
  //   以前这里给 0.85 分，于是「周杰伦 七里香」拿「周杰伦」去匹配，把《晴天》
  //   当成七里香唱了出来（2026-11-16 实测）。查的词只当过歌手，就把分数打下来，
  //   让它落回「曲库里没有这首」→ 走网上找。
  const artistOnlyQuery = libraryWordRole(title) === 'artist';
  let best = null;
  for (const s of listLocalSongs()) {
    const { head } = splitBase(s.base);
    let score = nameScore(title, s.base);
    // 正好是曲库里的歌名（「晴天」对「晴天-周杰伦」）→ 直接给高分，不让后续模糊分压过去
    if (q && looseKey(head) === q) score = Math.max(score, 0.96);
    if (artistOnlyQuery) score *= 0.45;
    if (score >= minScore && (!best || score > best.score)) best = { ...s, score: Math.round(score * 100) / 100 };
  }
  return best;
}

/**
 * 点歌台（B站缓存）也是曲库 —— 这是「群友报的歌名能唱成」的关键补强。
 *
 * 没有它时曲库只有 songs/raw 里那一两首，群友随便报个歌名 99% 命中不了，
 * 于是要么算法现编（=乱唱），要么让群友发文件（而群文件还常常取不到）。
 * 点歌台里躺着 20+ 首缓存好的原曲，本来就能直接当翻唱素材。
 *
 * 注意 ensureMp3 可能会当场转码（几秒到半分钟），所以这是异步的。
 * @returns {Promise<{path, base, title, artist, fromPlaylist:true, score}|null>}
 */
export async function findSongInPlaylist(title) {
  const q = String(title || '').trim();
  if (!q) return null;
  try {
    const { resolvePlayQuery } = await import('./playlist.js');
    const { ensureMp3 } = await import('./playback.js');
    const r = resolvePlayQuery(q, { includeCollections: false });
    // 只要「确认命中」的结果：宁可放过，也别把《A》翻成《B》
    if (!r?.track || (r.reason !== 'exact' && r.reason !== 'bvid' && r.reason !== 'index')) return null;
    const file = await ensureMp3(r.track);
    if (!file || !fs.existsSync(file)) return null;
    return {
      path: file,
      base: r.track.title,
      title: r.track.title,
      artist: r.track.artist || '',
      fromPlaylist: true,
      score: 1,
    };
  } catch {
    return null;   // 点歌台没起来/没缓存/转码失败 → 当作没有，不影响主流程
  }
}

/** 本地曲库优先，没有再退到点歌台缓存。 */
export async function resolveSongSource(title) {
  return findLocalSong(title) || await findSongInPlaylist(title);
}

/**
 * 同步版点歌台查找：只认「已经转好码躺在 data/playlist/audio 里」的，不触发转码。
 * 队列里（submitSing）要用它 —— 那里不能 await，否则工具就不是秒回了。
 * 转码由调用方（tools 层）先做完，队列这边只要能找到文件就行，
 * 否则会出现「工具说按原曲唱、队列里其实在现编」的不一致。
 */
export function findCachedPlaylistAudio(title) {
  const q = String(title || '').trim();
  if (!q) return null;
  try {
    const hits = searchTracks(q, { limit: 3, includeCollections: false });
    const top = hits[0];
    if (!top || top.score < 0.9) return null;
    const file = path.join(PLAYLIST_DIR, 'audio', `${top.track.id}.mp3`);
    if (!fs.existsSync(file)) return null;
    return { path: file, base: top.track.title, title: top.track.title, fromPlaylist: true, score: top.score };
  } catch {
    return null;
  }
}

/** 在旋律库里找这首歌。 */
export function findMelody(title, { minScore = 0.55 } = {}) {
  if (!title) return null;
  let best = null;
  for (const name of listMelodyNames()) {
    const score = nameScore(title, name);
    if (score >= minScore && (!best || score > best.score)) best = { name, score: Math.round(score * 100) / 100 };
  }
  return best;
}

// 半音 → 音名（60 → 'C4'）。sing_engine.py 的 --key 吃这种写法（librosa.note_to_midi）。
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
function midiToName(m) {
  const v = Math.round(Number(m));
  if (!Number.isFinite(v)) return '';
  return NOTE_NAMES[((v % 12) + 12) % 12] + (Math.floor(v / 12) - 1);
}

// 大调/小调的「该出现哪些音级」。用来从上谱面的音高分布反推调式。
const SCALE_PCS = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  pentatonic: [0, 2, 4, 7, 9],
};

/**
 * 读一张谱面的元数据：bpm / 主音 / 调式 / 音域。
 *
 * ★ 为什么要它（P3 的第二件事）
 *   `sing-song.js` 以前把 `key='B3' / bpm=92 / scale='major'` 写死在函数签名里，
 *   跟点的是哪首歌完全无关 —— B3 主音对女声偏低，92BPM 对快歌慢半拍。
 *   有谱面时 bpm 本来就由 json 决定（`sing_engine.load_melody` 读 `data['bpm']`），
 *   但 `--key/--scale` 只在「谱面加载失败 → 回落 gen_melody()」时才生效 ——
 *   那正是最容易听着不对的场景，所以这时更该用对这首曲子的调。
 *
 * @param {string} spec 旋律名（不带 .json）或 json 路径
 * @returns {{name:string,bpm:number,keyName:string,rootPc:number,scale:string,
 *            medianMidi:number,minMidi:number,maxMidi:number,noteCount:number,seconds:number}|null}
 */
export function melodyMeta(spec) {
  const raw = String(spec || '').trim();
  if (!raw) return null;
  const cands = [raw];
  if (!/\.json$/i.test(raw)) cands.push(path.join(MELODY_DIR, raw + '.json'));
  let data = null;
  for (const c of cands) {
    try {
      if (!fs.existsSync(c)) continue;
      data = JSON.parse(fs.readFileSync(c, 'utf8'));
      break;
    } catch { /* 坏 json 当没有 */ }
  }
  if (!data) return null;
  const bpm = Number(data.bpm) || 0;
  const notes = Array.isArray(data.notes) ? data.notes : [];
  const midis = [];
  let seconds = 0;
  const beatSec = bpm > 0 ? 60 / bpm : 0;
  for (const it of notes) {
    if (Array.isArray(it)) {
      const m = Number(it[0]);
      const dur = Number(it[1]) || 0;
      if (Number.isFinite(m) && m > 0) midis.push(m);
      seconds += dur;
      continue;
    }
    if (!it || typeof it !== 'object') continue;
    const m = Number(it.midi);
    const db = Number(it.dur_beat) || 0;
    if (it.rest || !Number.isFinite(m) || m <= 0) { seconds += db * beatSec; continue; }
    midis.push(m);
    seconds += db * beatSec;
  }
  if (!midis.length) return { name: data.name || raw, bpm, keyName: '', rootPc: -1, scale: '', medianMidi: 0, minMidi: 0, maxMidi: 0, noteCount: 0, seconds: Math.round(seconds * 10) / 10 };

  const sorted = [...midis].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  // 音级直方图 → 哪个调式模板覆盖的音级最多
  const hist = new Array(12).fill(0);
  for (const m of midis) hist[((Math.round(m) % 12) + 12) % 12] += 1;
  let best = { scale: 'major', rootPc: 0, score: -1 };
  for (const scale of ['major', 'minor', 'pentatonic']) {
    const pcs = SCALE_PCS[scale];
    for (let root = 0; root < 12; root += 1) {
      let inside = 0;
      let outside = 0;
      for (let pc = 0; pc < 12; pc += 1) {
        const rel = ((pc - root) % 12 + 12) % 12;
        if (!hist[pc]) continue;
        if (pcs.includes(rel)) inside += hist[pc]; else outside += hist[pc];
      }
      // 主音本身落在重拍上（出现多）加分：谱面第一音通常就是主音
      const tonicBonus = hist[root] ? 0.15 * (hist[root] / midis.length) : 0;
      const score = (inside - outside * 1.5) / midis.length + tonicBonus;
      if (score > best.score) best = { scale, rootPc: root, score };
    }
  }
  return {
    name: data.name || raw,
    bpm,
    // 主音落到「中位音高附近」那个八度里，别把整首歌的 key 写在 C2/C6 那种位置
    keyName: midiToName(best.rootPc + 12 * Math.round((median - best.rootPc) / 12)),
    rootPc: best.rootPc,
    scale: best.scale,
    medianMidi: Math.round(median),
    minMidi: Math.min(...midis),
    maxMidi: Math.max(...midis),
    noteCount: midis.length,
    seconds: Math.round(seconds * 10) / 10,
  };
}

/**
 * 决定这次点歌该怎么唱。
 *
 * @param {object} req
 * @param {string} [req.title]   群友报的歌名（可能很随意）
 * @param {string} [req.src]     已明确的音频路径/直链
 * @param {string} [req.lyrics]  已提供的歌词
 * @param {boolean}[req.forceLyrics] 明确要求「只唱这段词」（跳过原曲路由）
 * @returns {{route:'cover'|'sing', src?:string, title?:string, melody?:string,
 *            melodyTrans?:number, reason:string, confidence:number, local?:object}}
 */
export function planSongRequest({ title = '', src = '', lyrics = '', forceLyrics = false } = {}) {
  const wanted = String(title || '').trim();

  // 1) 明确指出音频 → 翻唱，不犹豫
  if (src) {
    return {
      route: 'cover',
      src,
      title: wanted || path.basename(String(src)).replace(/\.[^.]+$/, ''),
      reason: '已指定音频，走原曲翻唱（RVC 跟原唱的音准与节奏）',
      confidence: 1,
    };
  }

  // 2) 报了歌名 → 先看本地有没有原曲
  if (wanted) {
    const local = findLocalSong(wanted);
    if (local && !forceLyrics) {
      return {
        route: 'cover',
        src: local.path,
        title: local.base,
        local,
        reason: `本地曲库里有《${local.base}》（匹配度 ${local.score}），走原曲翻唱比算法旋律准得多`,
        confidence: local.score,
      };
    }
    const mel = findMelody(wanted);
    if (mel) {
      return {
        route: 'sing',
        title: wanted,
        melody: mel.name,
        reason: `旋律库里有《${mel.name}》（匹配度 ${mel.score}），按原曲旋律唱，但没有原曲音频所以是「照谱唱」而不是「翻唱原曲」`,
        confidence: mel.score,
      };
    }
    if (local) {
      return {
        route: 'sing',
        title: wanted,
        melody: '',
        local,
        reason: `本地有原曲但这次要求按歌词唱，用算法旋律`,
        confidence: 0.6,
      };
    }
  }

  // 3) 什么都没有 → 算法旋律（并且必须如实告知听起来不像原曲）
  return {
    route: 'sing',
    title: wanted,
    melody: '',
    reason: wanted
      ? `本地曲库和旋律库都没有《${wanted}》，只能用算法生成旋律（如实告知不是原曲）`
      : '只有歌词没有歌名，用算法生成旋律',
    confidence: 0.2,
  };
}

/** 给日志/控制台用的一句话摘要。 */
export function describePlan(plan) {
  if (!plan) return '(无)';
  const t = plan.title ? `《${plan.title}》` : '这段';
  if (plan.route === 'cover') return `翻唱 ${t} ← ${path.basename(plan.src || '')}`;
  return `${t} 演唱${plan.melody ? `（旋律《${plan.melody}》）` : '（算法旋律）'}`;
}
