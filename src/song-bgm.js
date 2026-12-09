// 唱歌的「配乐」层：给一段干声配上伴奏（BGM），再交给交付层发出去。
//
// 为什么单独一层
// --------------
// 唱歌现在有三条路：
//   ① DiffSinger 真唱（sing_engine.py 自己会渲染伴奏，--no-acc 才是清唱）；
//   ② 原曲翻唱（route_a.py 用原曲分离出来的伴奏混音）；
//   ③ TTS→SVC 降级（只有人声，**没有伴奏**）。
// 用户说「唱歌要带背景音乐」，指的正是 ③ 这种情形听起来像干念。
// 前两条已有伴奏，这里只负责 ③：从伴奏库挑一首，或者从原曲里抠出来，混到人声上。
//
// 伴奏来源与优先级（与用户确认过）
// --------------------------------
//   1. background_music/ 里的伴奏文件（用户自己放的，或历史分离产物）；
//   2. 没有就用 songs/raw 里同名原曲**现场分离**一份伴奏，分离结果回写 background_music/ 复用。
// 两样都没有就诚实地说「没找到伴奏，先清唱」，不要拿一段不相关的音乐糊上去。

import fs from 'node:fs';
import path from 'node:path';
import { ENGINE_ROOT } from './config.js';
import { resolveFfmpeg, runProc, runProcToFile } from './media-tools.js';
import { wavDurationSec } from './util.js';

export const BGM_DIR = path.join(ENGINE_ROOT, 'background_music');
const SONG_DIR = path.join(ENGINE_ROOT, 'songs', 'raw');
const AUDIO_EXT = new Set(['.wav', '.mp3', '.flac', '.m4a', '.ogg', '.aac', '.ape', '.wma']);

// 链路中间产物不是「伴奏」：拿它们混音只会得到半截噪声。
const ARTIFACT_RE = /(-vocal\d*|-vocals?\b|-seg\d*|-hp\b|-chorus|_st\d+|_路线A_|\binst\b|^test-|\.norm\b|-16k\b|^queue-|-rvc\b|-f0\b)/i;

/** 去掉书名号、标点、常见后缀，留下可比较的歌名。 */
function cleanName(s) {
  return String(s || '')
    .replace(/\.(wav|mp3|flac|m4a|ogg|aac|ape|wma)$/i, '')
    .replace(/[《》「」『』【】\[\]（）()<>"'“”‘’]/g, '')
    .replace(/[\s\-_.·,，、:：!！?？~～]+/g, '')
    .trim()
    .toLowerCase();
}

/** 二元组重合度：中文短歌名够用，比编辑距离更不容易被单字差异骗到。 */
function bigramScore(a, b) {
  const ga = new Set();
  const gb = new Set();
  for (let i = 0; i < a.length - 1; i += 1) ga.add(a.slice(i, i + 2));
  for (let i = 0; i < b.length - 1; i += 1) gb.add(b.slice(i, i + 2));
  if (!ga.size || !gb.size) return a === b ? 1 : 0;
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit += 1;
  return hit / Math.max(ga.size, gb.size);
}

/** 列目录里的音频文件（跳过中间产物）。 */
function audioFiles(dir) {
  try {
    return fs.readdirSync(dir)
      .filter((f) => AUDIO_EXT.has(path.extname(f).toLowerCase()))
      .filter((f) => !ARTIFACT_RE.test(f))
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/** 伴奏库里有什么（控制台/日志用）。 */
export function listBgmLibrary(dir = BGM_DIR) {
  return audioFiles(dir).map((p) => path.basename(p));
}

/**
 * 按歌名在伴奏库里找最像的一首。
 * @returns {{file:string,name:string,score:number}|null}
 */
export function findBgmByName(name, dir = BGM_DIR) {
  const want = cleanName(name);
  if (!want) return null;
  let best = null;
  for (const file of audioFiles(dir)) {
    const got = cleanName(path.basename(file));
    const score = got === want ? 1
      : (got.includes(want) || want.includes(got) ? 0.9 : bigramScore(got, want));
    if (score >= 0.6 && (!best || score > best.score)) {
      best = { file, name: path.basename(file, path.extname(file)), score };
    }
  }
  return best;
}

/** 随便挑一首伴奏（没有指定歌名时用）。 */
export function pickAnyBgm(dir = BGM_DIR, avoid = []) {
  const files = audioFiles(dir).filter((f) => !avoid.includes(path.basename(f)));
  if (!files.length) return null;
  const file = files[Math.floor(Math.random() * files.length)];
  return { file, name: path.basename(file, path.extname(file)), score: 0 };
}

/** 找同名原曲（用于「没有现成伴奏 → 现场分离」）。 */
export function findSourceSong(name, dir = SONG_DIR) {
  const want = cleanName(name);
  if (!want) return null;
  const files = audioFiles(dir);
  for (const file of files) {
    if (cleanName(path.basename(file)) === want) return file;
  }
  let best = null;
  for (const file of files) {
    const score = bigramScore(cleanName(path.basename(file)), want);
    if (score >= 0.7 && (!best || score > best.score)) best = { file, score };
  }
  return best ? best.file : null;
}

/** 音频时长（秒）：先按 wav 头算，非 wav 用 ffmpeg 兜底。接受 Buffer 或路径。 */
function audioSeconds(x) {
  if (Buffer.isBuffer(x)) {
    try { return wavDurationSec(x); } catch { return 0; }
  }
  try {
    const buf = fs.readFileSync(String(x || ''));
    const sec = wavDurationSec(buf);
    if (sec > 0) return sec;
  } catch { /* ignore */ }
  return 0;
}

/** 用 ffmpeg 读任意格式的时长（wav 之外格式的兜底；失败返回 0）。 */
async function ffSeconds(file) {
  const ff = resolveFfmpeg();
  if (!ff || !file || !fs.existsSync(file)) return 0;
  const r = await runProc(ff, ['-hide_banner', '-i', file], { timeoutMs: 20000 });
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(r.stderr || ''));
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/**
 * 把音频峰值补到 targetDb（默认 -1.5 dBFS），补不上去就原样返回。
 *
 * 为什么要两步：ffmpeg 4.3 没有 normalize=0，也没有 loudnorm 的双通道支持，
 * 直接算增益再用 volume 放大最稳。测峰值用 volumedetect（读 stderr 的 max_volume），
 * 再按差值 volume 一次；差值小于 1dB 就跳过，省一次转码。
 *
 * @returns {Promise<Buffer|null>} 归一后的 wav；测不出来/没变化返回 null（调用方用原音频）
 */
/**
 * 量一段音频的整合响度（EBU R128 LUFS）。测不出返回 null。
 *
 * 为什么要它：DiffSinger 干声只有 ≈-25 LUFS，而伴奏库里的曲子归一后≈-16 LUFS；
 * 固定 bgmGain=0.5 / voiceGain=1.6 时两者只差 1.4 LU，人声被压得住不住，
 * 听感就是「她在念背景音乐」。所以按实测响度算伴奏该压多少（见 duckBgm）。
 */
async function lufsOf(file) {
  const ff = resolveFfmpeg();
  if (!ff || !file || !fs.existsSync(file)) return null;
  try {
    const r = await runProc(ff, ['-hide_banner', '-nostats', '-i', file,
      '-af', 'ebur128', '-f', 'null', '-'], { timeoutMs: 60000 });
    const txt = String(r.stderr || '');
    const hits = [...txt.matchAll(/I:\s*(-?[\d.]+|-inf)\s*LUFS/g)]
      .map((m) => m[1]).filter((v) => v !== '-inf')
      .map(Number).filter((v) => Number.isFinite(v));
    if (!hits.length) return null;
    return hits[hits.length - 1];
  } catch { return null; }
}

async function peakDbOf(file) {
  const ff = resolveFfmpeg();
  if (!ff || !file || !fs.existsSync(file)) return null;
  try {
    const r = await runProc(ff, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'],
      { timeoutMs: 120000 });
    const m = /max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i.exec(String(r.stderr || ''));
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

async function normalizePeak(buf, { targetDb = -1.5, log = null } = {}) {
  const ff = resolveFfmpeg();
  if (!ff || !buf?.length) return null;
  const dir = path.join(ENGINE_ROOT, 'cache', 'bgm');
  fs.mkdirSync(dir, { recursive: true });
  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const inFile = path.join(dir, `norm-in-${tag}.wav`);
  const outFile = path.join(dir, `norm-out-${tag}.wav`);
  try {
    fs.writeFileSync(inFile, buf);
    const probe = await runProc(ff, [
      '-hide_banner', '-i', inFile, '-af', 'volumedetect', '-f', 'null', '-',
    ], { timeoutMs: 60000 });
    const m = /max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i.exec(String(probe.stderr || ''));
    if (!m) return null;
    const peak = Number(m[1]);
    const gain = targetDb - peak;
    // 已经够响（或已经削波）就别再动：正增益给削波的音频会更糟
    if (!Number.isFinite(gain) || gain < 1 || peak >= -0.5) return null;
    // ★ 同 mixWithBgm：ffmpeg 4.2.1 写不进 cache/，所以编码段走管道、Node 落盘。
    const r = await runProcToFile(ff, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', inFile,
      '-af', `volume=${gain.toFixed(2)}dB,alimiter=limit=0.98:level=0`,
      '-ar', '44100', '-ac', '2', '-f', 'wav', 'pipe:1',
    ], outFile, { timeoutMs: 120000 });
    if (r.code !== 0 || !fs.existsSync(outFile)) {
      if (log) log('[伴奏] 响度归一失败，用原始混音：' + String(r.stderr || '').slice(-160));
      return null;
    }
    if (log) log(`[伴奏] 响度归一：峰值 ${peak.toFixed(1)}dB → ${targetDb}dB（+${gain.toFixed(1)}dB）`);
    return fs.readFileSync(outFile);
  } catch (e) {
    if (log) log('[伴奏] 响度归一异常：' + (e?.message ?? e));
    return null;
  } finally {
    try { fs.unlinkSync(inFile); } catch { /* ignore */ }
    try { fs.unlinkSync(outFile); } catch { /* ignore */ }
  }
}

/**
 * 把声干（人声）和伴奏混一起。
 *
 * 混音口径：
 *   · 以人声时长为准（amix duration=first），伴奏不够长就循环补齐；
 *   · 伴奏整体压低到 bgmGain（默认 0.5，混音后 amix 再除 2 ≈ -12dB），
 *     并在开头/结尾各加 1.5s 淡入淡出，避免咔嚓声；
 *   · 输出 44.1kHz 立体声 wav —— 交付层（song-deliver）会按需再转 16k 语音条。
 *
 * @param {Buffer} vocalBuf 人声（wav/mp3 均可）
 * @param {object} opts
 * @param {string} opts.bgmFile  伴奏文件路径
 * @param {number} [opts.bgmGain] 伴奏增益（1 = 原音量）
 * @param {number} [opts.fadeSec] 淡入淡出秒数
 * @param {number} [opts.voiceGain] 人声增益（抵消 amix 的均分）
 * @param {function} [opts.log]
 * @returns {Promise<{buffer:Buffer,ext:string,mixed:boolean,seconds:number,bgm:string,reason?:string}>}
 */
export async function mixWithBgm(vocalBuf, { bgmFile, bgmGain = 0.5, fadeSec = 1.5, voiceGain = 1.6,
  autoDuck = true, duckDb = 3.5, log = null } = {}) {  const raw = Buffer.isBuffer(vocalBuf) ? vocalBuf : Buffer.from(vocalBuf || []);
  if (!raw.length) return { buffer: raw, ext: 'wav', mixed: false, seconds: 0, bgm: '', reason: '人声为空' };
  if (!bgmFile || !fs.existsSync(bgmFile)) {
    return { buffer: raw, ext: 'wav', mixed: false, seconds: audioSeconds(raw), bgm: '', reason: '没有伴奏文件' };
  }
  const ff = resolveFfmpeg();
  if (!ff) return { buffer: raw, ext: 'wav', mixed: false, seconds: audioSeconds(raw), bgm: '', reason: '找不到 ffmpeg' };

  const g = Math.max(0.02, Math.min(1, Number(bgmGain) || 0.5));
  const vg = Math.max(0.2, Math.min(3, Number(voiceGain) || 1.6));
  const fadeWanted = Number(fadeSec) || 1.5;

  const tmpDir = path.join(ENGINE_ROOT, 'cache', 'bgm');
  fs.mkdirSync(tmpDir, { recursive: true });
  const vocalFile = path.join(tmpDir, `vocal-${Date.now().toString(36)}.wav`);
  const outFile = path.join(tmpDir, `mix-${Date.now().toString(36)}.wav`);
  fs.writeFileSync(vocalFile, raw);

  // 人声时长：wav 直接读头；TTS 常给 mp3，得让 ffmpeg 说（否则算不出淡出位置）。
  let sec = audioSeconds(raw);
  if (!sec) sec = await ffSeconds(vocalFile);
  const fade = Math.max(0.2, Math.min(fadeWanted, sec > 0 ? sec / 3 : fadeWanted));

  // ── 人声/伴奏的相对电平 ──
  // 固定增益在两个声库之间能差出 6dB，混出来要么人声被盖（像在放背景音乐），
  // 要么伴奏太闷。按实测 LUFS 反推伴奏该压到多少：让「人声 - 伴奏 = duckDb」。
  let gUse = g;
  let gapInfo = null;
  if (autoDuck) {
    const vL = await lufsOf(vocalFile);
    const bL = await lufsOf(bgmFile);
    if (vL != null && bL != null) {
      const wantBgm = vL + 20 * Math.log10(vg) - Math.max(0, Math.min(12, Number(duckDb) || 3.5));
      const raw = Math.pow(10, (wantBgm - bL) / 20);
      gUse = Math.max(0.05, Math.min(1.2, raw));
      gapInfo = { vocalLufs: +vL.toFixed(1), bgmLufs: +bL.toFixed(1), bgmGain: +gUse.toFixed(2) };
      if (log) {
        log(`[伴奏] 人声 ${vL.toFixed(1)} LUFS / 伴奏 ${bL.toFixed(1)} LUFS`
          + ` → 伴奏增益 ${gUse.toFixed(2)}（目标人声高 ${(Number(duckDb) || 3.5).toFixed(1)}dB）`);
      }
    }
  }

  const fadeOutStart = sec > fade ? (sec - fade).toFixed(2) : '0';
  const filter = [
    // 干声（DiffSinger / TTS）普遍「厚而不亮」：400–800Hz 偏多、2–6k 偏少，
    // 混上伴奏后就糊成一团（用户形容「音色不够清亮」）。这里做一道轻量整形：
    // 压一点 420Hz 的浑、抬 4.2k 咬字 + 6.5k 半量、9.5k 空气感。数值都在 ±3dB 内，不会电。
    `[0:a]volume=${vg.toFixed(2)},highpass=f=80,`
      + 'equalizer=f=420:width_type=o:width=1.4:g=-2,'
      + 'equalizer=f=4200:width_type=o:width=1.2:g=+2.5,'
      + 'equalizer=f=6500:width_type=o:width=1.5:g=+1.2,'
      + 'treble=g=+1.5:f=9500:width_type=o:width=1.5[v]',
    `[1:a]volume=${gUse.toFixed(2)},afade=t=in:st=0:d=${fade.toFixed(2)}`
      + (sec > 0 ? `,afade=t=out:st=${fadeOutStart}:d=${fade.toFixed(2)}` : '') + '[b]',
    // 自带的 ffmpeg 是 4.3，amix 还没有 normalize=0（4.4 才加），它默认把两路
    // 各自砍一半，听感直接掉 6dB —— 所以这里先 amix 再 volume=2 把电平补回来，
    // 最后过一道 lookahead limiter 兜住偶发过载。
    '[v][b]amix=inputs=2:duration=first:dropout_transition=0[pre]',
    '[pre]volume=2[pre2]',
    // alimiter 的 level 默认是 true —— 它会把整段「自动补到 limit」，等于无条件再压一遍，
    // 人声的强弱起伏全被拍平（这就是「破音/发闷」的来源之一）。level=0 只做真峰值封顶：
    // 0.841 ≈ -1.5dBFS，正好是下面 normalizePeak 的目标值，过载时封顶、不欠载时不动。
    '[pre2]alimiter=limit=0.841:level=0[out]',
  ].join(';');

  try {
    // Windows 上偶尔会撞到 spawn UNKNOWN（进程刚起过 python 子进程、句柄紧张时），
    // 重试一次基本就过去了；真失败再报「混音失败」。
    //
    // ★ 2026-11-17：改用 runProcToFile（ffmpeg 吐 stdout、Node 落盘）。
    //   这台机器上引擎自带的 ffmpeg 4.2.1 **写不进** cache/out/songs/rvc/tools/data
    //   任何目录（Permission denied），只写得进 _probe/_scratch/background_music；
    //   同一目录 Node 自己 writeFileSync 一路通，系统 ffmpeg 9.0.2 也一路通 ——
    //   是宿主按 exe 拦写入，改路径治不了根。走管道就绕开整类问题
    //   （同一招 src/playback.js、src/media-tools.js 的注释里已记录过两次）。
    const argsFor = () => [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', vocalFile,
      // 伴奏循环补齐：-stream_loop -1 让短伴奏也能铺满整段人声
      '-stream_loop', '-1', '-i', bgmFile,
      '-filter_complex', filter,
      '-map', '[out]', '-ar', '44100', '-ac', '2', '-f', 'wav', 'pipe:1',
    ];
    const runOnce = () => runProcToFile(ff, argsFor(), outFile, { timeoutMs: 180000 });
    let r = await runOnce();
    if ((r.code === -1 || /spawn UNKNOWN/i.test(String(r.stderr || ''))) && !fs.existsSync(outFile)) {
      r = await runOnce();
    }
    if (r.code !== 0 || !fs.existsSync(outFile)) {
      if (log) log('[伴奏] 混音失败：' + String(r.stderr || '').slice(-200));
      return { buffer: raw, ext: 'wav', mixed: false, seconds: sec, bgm: '', reason: '混音失败' };
    }
    const mixed = fs.readFileSync(outFile);
    // ── 响度归一 ──
    // DiffSinger 干声本身就偏小（mean -24dB / peak -11dB），直接混出来在手机上要开到最大
    // 才听得见。这里补一道「测峰值 → 补增益 → 限幅」：目标峰值 -1.5dBFS，
    // 既不会削波，也让每条歌响度接近（不同角色声库电平差 5dB 以上）。
    const normalized = await normalizePeak(mixed, { targetDb: -1.5, log });
    return {
      buffer: normalized || mixed,
      ext: 'wav',
      mixed: true,
      seconds: audioSeconds(normalized || mixed) || sec,
      bgm: path.basename(bgmFile, path.extname(bgmFile)),
      gap: gapInfo,
    };
  } finally {
    try { fs.unlinkSync(vocalFile); } catch { /* ignore */ }
    try { fs.unlinkSync(outFile); } catch { /* ignore */ }
  }
}

/**
 * 为一次演唱挑伴奏：库里同名 → 原曲现场分离 → 清唱（allowRandom 时才随机铺底）。
 *
 * @param {object} opts
 * @param {string} [opts.songName] 想唱的歌名（可为空）
 * @param {function} [opts.separate] 现场分离函数（song-bgm 不直接依赖分离引擎，
 *        由调用方注入：拿原曲路径，返回伴奏路径或 null）
 * @param {boolean} [opts.allowRandom] 只在没点名时要不要随便挑一首（默认 false：
 *        宁可清唱也不串台——人声和伴奏不是一首歌时，听着就是「她在唱背景音乐」）
 * @param {function} [opts.log]
 */
export async function prepareBgm({ songName = '', separate = null, log = null, allowRandom = false } = {}) {
  const byName = songName ? findBgmByName(songName) : null;
  if (byName) return { ...byName, source: 'library' };

  const src = songName ? findSourceSong(songName) : null;
  if (src && separate) {
    if (log) log(`[伴奏] 库里没有《${songName}》，从原曲分离伴奏…`);
    try {
      const got = await separate(src, songName);
      if (got && fs.existsSync(got)) {
        return { file: got, name: songName || path.basename(got, path.extname(got)), score: 1, source: 'separated' };
      }
    } catch (e) {
      if (log) log('[伴奏] 分离失败：' + (e?.message ?? e));
    }
  }

  // 没有指定歌名（或指定了但找不到原曲）时，拿库里任意一首铺底。
  //
  // 2026-11-12 改：只有「完全没点名」才允许随机铺底，且必须显式 allowRandom。
  // 以前是只要查不到就随机挑一首 —— 群友点《雨爱》，库里没有、原曲也分离失败，
  // 结果她拿《反方向的钟》的伴奏唱《雨爱》的调，听感就是「她在唱背景音乐」：
  // 人声和伴奏根本不是一首歌。宁可如实清唱，也不要串台。
  if (!songName && allowRandom) {
    const any = pickAnyBgm();
    if (any) return { ...any, source: 'library-random' };
  }
  if (songName && log) log(`[伴奏] 找不到《${songName}》的伴奏（库内没有、原曲也没分离成功），这次清唱`);
  return null;
}

/** 能跑 demucs 的 python：优先 diffsinger-env（有就用它），否则 rvc 自带的 py310。 */
export function separatorPython() {
  const cands = [
    path.join(ENGINE_ROOT, 'diffsinger-env', 'Scripts', 'python.exe'),
    path.join(ENGINE_ROOT, 'rvc', 'py310', 'python.exe'),
  ];
  for (const p of cands) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return '';
}

/**
 * 从原曲现场分离出伴奏（Demucs --two-stems=vocals），结果回写 background_music 复用。
 *
 * 为什么回写：分离一首 3 分钟的歌要几十秒到几分钟，同一首反复分离没意义；
 * 写进伴奏库后，下次直接命中（顺带把「伴奏库」慢慢养起来）。
 *
 * @param {string} srcFile  原曲路径
 * @param {string} songName 歌名（用作输出文件名）
 * @param {function} [log]
 * @returns {Promise<string|null>} 伴奏文件路径
 */
export async function separateInstrumental(srcFile, songName, { python = '', log = null, shifts = 1 } = {}) {
  if (!srcFile || !fs.existsSync(srcFile)) return null;
  const py = python || separatorPython();
  if (!py) {
    if (log) log('[伴奏] 找不到能跑 demucs 的 python，跳过分离');
    return null;
  }
  const workDir = path.join(ENGINE_ROOT, 'cache', 'bgm-sep');
  fs.mkdirSync(workDir, { recursive: true });
  const tag = `sep-${Date.now().toString(36)}`;
  if (log) log('[伴奏] Demucs 分离中（首次会下载分离模型，几分钟）…');
  const cmd = ['-m', 'demucs', '--two-stems=vocals', '-o', path.join(workDir, tag)];
  // --shifts N：位移平均（SI-SDR +1.3dB / 耗时 ×2）。密集编曲想更干净就调 2。
  const sh = Math.max(1, Math.min(4, Number(shifts) || 1));
  if (sh > 1) cmd.push('--shifts', String(sh));
  cmd.push(srcFile);
  const r = await runProc(py, cmd, {
    timeoutMs: 900000,
    env: { ...process.env, HF_HUB_OFFLINE: '1' },
  });
  if (r.code !== 0) {
    if (log) log('[伴奏] 分离失败：' + String(r.stderr || r.stdout || '').slice(-200));
    return null;
  }
  // demucs 输出结构：<out>/<model>/<曲名>/no_vocals.wav
  let inst = '';
  const walk = (dir, depth = 0) => {
    if (inst || depth > 3) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (/no_vocals\.(wav|flac|mp3)$/i.test(e.name)) { inst = p; return; }
    }
  };
  walk(path.join(workDir, tag));
  if (!inst) {
    if (log) log('[伴奏] 分离完成但没找到 no_vocals 轨');
    return null;
  }
  // 空轨/死轨自检：demucs 偶尔会吐出静音或几乎静音的伴奏（模型没下全、输入是纯人声清唱）。
  // 这种文件一旦回写进伴奏库，以后每次唱这首都是「静音伴奏」，很难看出来，所以当场拦掉。
  const instPeak = await peakDbOf(inst);
  if (instPeak != null && instPeak < -50) {
    if (log) log(`[伴奏] 分离出来的伴奏几乎是静音（峰值 ${instPeak.toFixed(1)}dB），丢弃`);
    return null;
  }
  const safe = String(songName || path.basename(srcFile, path.extname(srcFile)))
    .replace(/[\\/:*?"<>|]/g, '_').trim() || 'bgm';
  const dest = path.join(BGM_DIR, `${safe}（伴奏）.wav`);
  try {
    fs.mkdirSync(BGM_DIR, { recursive: true });
    fs.copyFileSync(inst, dest);
  } catch (e) {
    if (log) log('[伴奏] 回写伴奏库失败：' + (e?.message ?? e));
    return inst;
  }
  if (log) log('[伴奏] 已分离并存入伴奏库：' + path.basename(dest));
  return dest;
}