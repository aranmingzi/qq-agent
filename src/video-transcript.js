// 视频转写：把一条视频的**声音**变成带时间戳的文字。
//
// 为什么这一层最值钱
// ----------------
// "这个视频讲了什么"——答案 90% 在嘴里，不在画面里。一个 10 分钟的讲解视频，
// 关键帧抽 4 张只能看出"有个男的坐在桌前"，而语音能拿到 3000 字完整论述。
// 且 ASR 比视觉便宜一个量级：实测 2 分钟视频转写 5 秒、几百 token。
//
// 但直接喂整条音轨有三个硬坑（都是实测踩出来的，不是猜的）：
//   1. **长度**：API 单请求 8MB 上限；32kbps 单声道 mp3 约 34 分钟封顶，
//      而 qwen3-omni-flash 是 chat 模型，整条长音频塞进去后半段会开始编。
//   2. **尾巴幻觉**：整条喂完，模型收尾会吐一长串"？？？？？"或复述上一句
//      （实测 136 秒视频，末尾 200 个问号）。不洗就是脏材料。
//   3. **没时间戳**：不知道"第几分钟讲什么"，总结就只能泛泛而谈。
//
// 解法 = 切片：按固定时长切，逐片转写，片号换算成时间戳。
//   一片一次请求 → 每片都在模型"注意力清醒"的范围内 → 不丢内容；
//   幻觉被关在单片里 → 按片清洗，坏一片不污染全局；
//   片起点天然是时间戳 → 顺手就有 [mm:ss] 时间轴。
//
// 三条规矩（跟 video-intel 一致）：
//   1. 不清洗的转写不许上交 —— 幻觉比空白更坏，它看起来像真的。
//   2. 单片失败不影响其他片，失败的片进 missing 说清楚。
//   3. 转写文本 + 时间戳都要留，下游才能"定位到几分几秒"。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { resolveFfmpeg, runProc } from './media-tools.js';
import { transcribeSpeechWithFallback, qwenAsrInfo, qwenAsrConfig } from './qwen-audio.js';
import { ytdlpDownload } from './link-audio.js';

const WORK_DIR = path.join(DATA_DIR, 'video', 'asr');

// ── 参数 ───────────────────────────────────────────────────────────────

export function transcriptConfig(cfg = null) {
  // 允许三种传法，都得能用 —— 否则一处漏改就是"转写悄悄永远关着"：
  //   1) 整份 config（从 config.video.transcript 取）—— 工具层传的 getConfig()
  //   2) 直接给 video 段 —— video-intel 传的 videoConfig()
  //   3) 已经归一化过的结果 —— 二次调用（needsFramesFor 内部会再归一化一次）
  // 第 3 种最坑：不认它的话，自定义阈值会被悄悄换回默认值，测出来"配置没生效"。
  const raw = cfg || null;
  // 只认 transcript 专有的键，避免把别处的 enabled/maxDurationSec 误当成转写配置
  const looksNormalized = raw && typeof raw === 'object'
    && !raw.transcript && !raw.video
    && ('chunkSec' in raw || 'maxChunks' in raw || 'minSpeechCharsPerMin' in raw || 'keepAudio' in raw);
  const c = (raw && raw.transcript) || (raw && raw.video && raw.video.transcript) || (looksNormalized ? raw : {}) || {};
  const n = (v, d) => {
    if (v === undefined || v === null || v === '') return d;
    const x = Number(v);
    return Number.isFinite(x) ? x : d;
  };
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  return {
    enabled: c.enabled !== false,
    chunkSec: clamp(n(c.chunkSec, 75), 20, 300),      // 每片多长：太短请求数暴涨，太长开始编
    concurrency: clamp(n(c.concurrency, 3), 1, 6),    // 并行几路（DashScope 宽松，3 路稳）
    maxDurationSec: clamp(n(c.maxDurationSec, 1800), 60, 7200),  // 超这个时长不转写（防群链接拖垮）
    maxChunks: clamp(n(c.maxChunks, 40), 1, 80),      // 片数上限（1800s / 75s ≈ 24 片）
    minSpeechCharsPerMin: clamp(n(c.minSpeechCharsPerMin, 15), 0, 200),  // 语音密度阈值，低于它判定"画面型视频"
    keepAudio: c.keepAudio === true
  };
}

/** 音频文件大小上限（跟 qwen-audio 的 8MB 一档，留 15% 余量）。 */
const MAX_CHUNK_BYTES = 6.8 * 1024 * 1024;

/**
 * 纯函数：把总时长切成片。
 *
 * 尾部处理：最后一片若不足 8 秒，并进前一片 —— 不到 8 秒的片模型常常只吐一句
 * "好的"或者干脆静音，白花一次请求还引入噪声。
 *
 * @returns {{start:number,end:number,index:number}[]}
 */
export function planChunks(duration, { chunkSec = 75, maxChunks = 40 } = {}) {
  const dur = Math.max(0, Number(duration) || 0);
  if (!dur) return [];
  const size = Math.max(10, Number(chunkSec) || 75);
  const cap = Math.max(1, Number(maxChunks) || 40);
  const out = [];
  for (let start = 0, i = 0; start < dur && out.length < cap; start += size, i++) {
    out.push({ index: i, start, end: Math.min(dur, start + size) });
  }
  // 尾片太短 → 并进前一片（前一片会因此超过 chunkSec，但总比丢掉或喂一片空气强）
  const last = out[out.length - 1];
  if (out.length > 1 && last && last.end - last.start < 8) {
    out.pop();
    out[out.length - 1].end = last.end;
  }
  return out;
}

// ── 幻觉清洗（全部是实测出来的模式）──────────────────────────────────────

/**
 * 洗掉一段转写里的模型幻觉。
 * 实测模式（qwen3-omni-flash）：
 *   · 尾部一长串"？""！""。"（收尾失控）—— "？？？？？？…"×200
 *   · 整句复述上一句（注意力回卷）
 *   · 只输出标点/空白（这片是纯音乐或静音）
 *   · 同一短句连续重复 3 次以上（卡带）
 */
export function cleanTranscript(raw = '') {
  let t = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!t) return { text: '', dropped: [] };
  const dropped = [];

  // 1) 纯标点/纯符号 → 整段丢
  if (/^[\s\p{P}\p{S}]*$/u.test(t)) return { text: '', dropped: ['只有标点'] };

  // 2) 尾部失控标点串：3 个以上同类标点连排 → 从那里截断
  //    （正常中文最多"？！"两个，出现 5 连必是幻觉）
  const runaway = t.match(/([？?！!。，、…~～])\1{2,}/u);
  if (runaway) {
    t = t.slice(0, runaway.index).trim();
    dropped.push('尾部标点失控');
    if (!t) return { text: '', dropped };
  }

  // 3) 单字/单音节死循环："哈哈哈哈哈"这种正常梗要留（≤6 个），>8 个是卡带
  t = t.replace(/([\u4e00-\u9fa5])\1{8,}/gu, (_m, ch) => {
    dropped.push(`重复字「${ch}」`);
    return ch;
  });

  // 4) 同一短句（≥4 字）连排 3 次以上 → 只留一次
  t = t.replace(/([\u4e00-\u9fa5，、]{4,20}?)\1{2,}/gu, (_m, s) => {
    dropped.push(`重复句「${s.slice(0, 8)}」`);
    return s;
  });

  // 5) 末尾悬空的半句（模型被打断）：以逗号/顿号结尾就砍掉
  t = t.replace(/[，、,]$/u, '').trim();

  return { text: t, dropped };
}

/** 纯函数：跨片去重 —— 模型常把上一片的尾巴再念一遍。 */
export function dedupeAcrossChunks(segments = []) {
  const out = [];
  for (const seg of segments) {
    const prev = out[out.length - 1];
    if (!prev) { out.push({ ...seg }); continue; }
    let t = String(seg.text || '').trim();
    if (!t) continue;
    // 整段一模一样（模型把同一句原样吐了两遍）→ 直接丢
    if (t === String(prev.text || '').trim()) continue;
    // 片头若以"上一片最后几个字"开头，切掉重叠部分。
    // 下限取 4：低于 4 字是巧合（"然后""就是"），切掉会误伤真实内容；
    // 但也别取太高 —— 短片段重叠时（比如两片都只有 5 个字）高门限会让去重彻底失效。
    const tail = String(prev.text || '').slice(-14);
    for (let n = Math.min(14, tail.length); n >= 4; n--) {
      const frag = tail.slice(-n);
      if (frag && t.startsWith(frag)) {
        t = t.slice(frag.length).replace(/^[，、,。\s]+/u, '');
        break;
      }
    }
    if (!t.trim()) continue;
    out.push({ ...seg, text: t.trim() });
  }
  return out;
}

/**
 * 纯函数：语音密度 —— 每分钟多少个字。
 * 讲解/口播：200~350 字/分。纯音乐 MV / 无解说 Vlog：< 15 字/分。
 * 用它决定"要不要补画面"，比拍脑袋猜可靠。
 */
export function speechCharsPerMinute(text = '', durationSec = 0) {
  const dur = Number(durationSec) || 0;
  if (dur <= 0) return 0;
  const chars = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '').length;
  return (chars * 60) / dur;
}

/**
 * 纯函数：给定转写文本和配置，判断这段视频"要不要补关键帧"。
 * 语音少 = 画面才是主要内容（MV、手工、游戏、风景），必须看图。
 */
export function needsFramesFor({ text = '', duration = 0, cfg = null } = {}) {
  const c = transcriptConfig(cfg);
  const density = speechCharsPerMinute(text, duration);
  if (density < c.minSpeechCharsPerMin) {
    return { need: true, density, reason: `语音密度只有 ${density.toFixed(1)} 字/分，内容主要在画面里` };
  }
  return { need: false, density, reason: `语音密度 ${density.toFixed(0)} 字/分，口播已经说清了` };
}

/** 纯函数：把带时间戳的片段拼成给人/模型读的文本（含时间轴）。 */
export function stitchTranscript(segments = [], { withTimeline = true } = {}) {
  if (!segments.length) return '';
  const mmss = (s) => {
    const x = Math.max(0, Math.round(Number(s) || 0));
    const h = Math.floor(x / 3600);
    const m = Math.floor((x % 3600) / 60);
    const r = x % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
  };
  if (!withTimeline) return segments.map((s) => s.text).join(' ');
  return segments.map((s) => `[${mmss(s.start)}] ${s.text}`).join('\n');
}

// ── 执行 ───────────────────────────────────────────────────────────────

function rmQuiet(p) {
  try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch { /* 删不掉无所谓，失败不阻断 */ }
}

/**
 * 用 ffmpeg -i 的 stderr 读真实时长（ffmpeg 没有 -show_duration，但会把
 * "Duration: 00:02:15.62" 打在 stderr 上）。拿不到就返回 0，让上层按未知处理。
 *
 * 为什么需要：站点给的 duration 是"整条视频"，而下载到的音轨可能只是其中一段；
 * 反过来，某些站点（页面兜底路径）压根不给 duration。切片的边界必须按**真实音频**算，
 * 否则最后一片会切出空气，模型对着一片静音开始编。
 */
export async function probeDuration(file) {
  try {
    const ff = resolveFfmpeg();
    if (!ff) return 0;
    const r = await runProc(ff, ['-hide_banner', '-i', file], { timeoutMs: 30000 });
    const m = String(r.stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (!m) return 0;
    return (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
  } catch {
    return 0;
  }
}

/** 用 ffmpeg 把一条音频切成 N 片 mp3（16k 单声道 32kbps，1 分钟 ≈ 240KB）。 */
async function sliceAudio(input, chunks, { dir, stem, log = null } = {}) {
  const ff = resolveFfmpeg();
  if (!ff) throw new Error('本机没找到 ffmpeg，切不了音频');
  const jobs = [];
  for (const c of chunks) {
    const out = path.join(dir, `${stem}-${String(c.index).padStart(3, '0')}.mp3`);
    // -ss 放在 -i 前 = 快速定位（关键帧 seek），对固定码率音频够准且快
    const args = ['-y', '-hide_banner', '-v', 'error', '-ss', String(c.start), '-t', String(c.end - c.start),
      '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', out];
    const r = await runProc(ff, args, { timeoutMs: 120000 });
    if (r.code !== 0 || !fs.existsSync(out)) {
      throw new Error(`切片 ${c.index} 失败：${String(r.stderr || '').slice(0, 100)}`);
    }
    const size = fs.statSync(out).size;
    if (size > MAX_CHUNK_BYTES) throw new Error(`切片 ${c.index} 超过 ${Math.round(MAX_CHUNK_BYTES / 1024 / 1024)}MB`);
    jobs.push({ ...c, file: out });
  }
  if (log) log(`[转写] 切成 ${jobs.length} 片（每片 ${chunks[0] ? chunks[0].end - chunks[0].start : 0} 秒）`);
  return jobs;
}

/**
 * 纯函数：把一整段没有时间戳的文字按句子切开，按字数比例摊到时长上。
 *
 * 为什么需要：整条直传只拿回一段文字（一个 [0:00] 锚点），模型就只能说
 * "0 秒到 1 分多钟那里" —— 等于没有时间点。按字数是能估出大体位置的：
 * 人说话速度在一条视频里基本稳定，误差通常在一两句以内。
 * 这是估算，不是对齐，所以**只在整条直传时**用；切片路径每片自带真实起点。
 */
export function spreadTimestamps(text = '', durationSec = 0, { maxSentences = 24 } = {}) {
  const dur = Number(durationSec) || 0;
  const body = String(text || '').trim();
  if (!body) return [];
  if (dur <= 0) return [{ start: 0, text: body }];
  // 按中文句末标点断句（保留标点，读起来才像人话）
  const sentences = body.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu)?.map((s) => s.trim()).filter(Boolean) || [body];
  // 句子太多就合并，否则时间轴密密麻麻反而没人看
  const per = Math.ceil(sentences.length / maxSentences);
  const groups = [];
  for (let i = 0; i < sentences.length; i += per) {
    groups.push(sentences.slice(i, i + per).join(''));
  }
  const counts = groups.map((g) => g.replace(/[\s\p{P}\p{S}]/gu, '').length);
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return [{ start: 0, text: body }];
  let acc = 0;
  return groups.map((g, i) => {
    const start = Math.round((acc / total) * dur);
    acc += counts[i];
    return { start, text: g };
  });
}

/** 限并发跑一个数组（避免一次性打满 API）。 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * 主入口：给一个视频页 URL，下音轨 → 切片 → 逐片转写 → 清洗 → 拼时间轴。
 *
 * @returns {Promise<{ok:boolean, text:string, timeline:string, segments:object[],
 *                    duration:number, chunks:number, dropped:string[], missing:string[],
 *                    density:number, error?:string}>}
 * 失败**不抛**：转写是增强材料，不是必需品 —— 上层（video-intel）拿到 ok:false 继续走标题/弹幕路线。
 */
export async function transcribeVideo(url, { duration = 0, log = null, cfg = null, ytdlpFormat = '', deadlineAt = 0 } = {}) {
  const c = transcriptConfig(cfg);
  const missing = [];
  const info = qwenAsrInfo();
  // 预算耗尽就干脆别开始 —— 下了一半音轨再被上层掐掉，等于白烧流量和时间。
  const outOfTime = () => deadlineAt > 0 && Date.now() > deadlineAt;
  const noStart = (why) => ({ ok: false, text: '', timeline: '', segments: [], duration: Number(duration) || 0, chunks: 0, dropped: [], missing: [why], density: 0, error: why });
  if (!c.enabled) return noStart('转写（已关闭）');
  if (!info.hasKey) return noStart('转写（没配 ASR Key）');
  if (outOfTime()) return noStart('转写（时间不够，跳过了）');
  const dur0 = Number(duration) || 0;
  if (dur0 > c.maxDurationSec) {
    const why = `视频 ${Math.round(dur0 / 60)} 分钟超过转写上限 ${Math.round(c.maxDurationSec / 60)} 分钟`;
    return { ...noStart(`转写（${why}）`), error: why };
  }

    fs.mkdirSync(WORK_DIR, { recursive: true });
    const stem = 'asr-' + Date.now();
    let audioFile = '';
    const sliceFiles = [];
    try {
      const dl = await ytdlpDownload(url, {
        dir: WORK_DIR, stem, log,
        // 只要声音：最差音轨就够 ASR 用，下载量最小（B站音视频分离，必须显式要 audio）
        format: ytdlpFormat || 'worstaudio/worst'
      });
      audioFile = dl?.file || '';
      if (!audioFile || !fs.existsSync(audioFile)) throw new Error('音轨没下载下来');

      // 时长以**真实音轨**为准：站点给的 duration 可能缺、可能是整条视频而非这段音轨。
      // 切片的边界算错，最后一片就会切出空气，模型对着一片静音开始编。
      const realDur = (await probeDuration(audioFile)) || dur0;
      if (!realDur) throw new Error('读不出音轨时长，切不了片');

      // 短音轨不切片（2026-10-31 实测：136 秒整条一次喂完，2.8 秒、379 字、零幻觉）。
      // 直传整条能省掉切片、拼接、跨片去重三件事，短中视频（≤4 分钟）全走这条快路。
      const ONE_SHOT_SEC = 240;
      const oneShot = realDur <= ONE_SHOT_SEC && realDur <= c.maxDurationSec;

      let jobs;
      if (oneShot) {
        const out = path.join(WORK_DIR, `${stem}-all.mp3`);
        const ff = resolveFfmpeg();
        const r = await runProc(ff, ['-y', '-hide_banner', '-v', 'error', '-i', audioFile,
          '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', out], { timeoutMs: 180000 });
        if (r.code !== 0 || !fs.existsSync(out)) throw new Error(`转 mp3 失败：${String(r.stderr || '').slice(0, 100)}`);
        const size = fs.statSync(out).size;
        if (size > MAX_CHUNK_BYTES) {
          // 大过上限就退回切片，别硬传（超了 API 直接拒）
          sliceFiles.push(out);
          jobs = await sliceAudio(audioFile, planChunks(realDur, c), { dir: WORK_DIR, stem, log });
        } else {
          sliceFiles.push(out);
          jobs = [{ index: 0, start: 0, end: realDur, file: out }];
          if (log) log(`[转写] 整条直传（${Math.round(realDur)} 秒，${Math.round(size / 1024)}KB）`);
        }
      } else {
        const chunks = planChunks(realDur, c);
        if (!chunks.length) throw new Error('时长未知，切不了片');
        jobs = await sliceAudio(audioFile, chunks, { dir: WORK_DIR, stem, log });
      }
      sliceFiles.push(...jobs.map((j) => j.file));

      const results = await mapLimit(jobs, c.concurrency, async (job) => {
        if (outOfTime()) {
          return { index: job.index, start: job.start, end: job.end, text: '', dropped: [], error: '超时跳过' };
        }
        try {
          const buf = fs.readFileSync(job.file);
          // 主路（qwen3-asr-flash）失败自动回落兜底供应商（如硅基流动 SenseVoiceSmall）；
          // 返回 { text, via } —— 清洗链路对哪一路都一样，兜底对上层透明。
          const { text: raw } = await transcribeSpeechWithFallback({ buffer: buf, format: 'mp3', log });
          const { text, dropped } = cleanTranscript(raw);
          return { index: job.index, start: job.start, end: job.end, text, dropped, error: '' };
        } catch (e) {
          return { index: job.index, start: job.start, end: job.end, text: '', dropped: [], error: String(e?.message || e).slice(0, 120) };
        }
      });

      const failed = results.filter((r) => r.error);
      if (failed.length) missing.push(`转写（${failed.length}/${results.length} 片失败：${failed[0].error}）`);
      const allDropped = [...new Set(results.flatMap((r) => r.dropped))];
      const segments = dedupeAcrossChunks(results.filter((r) => r.text).map(({ error, dropped, ...s }) => s));
      const text = segments.map((s) => s.text).join(' ');
      if (!text) throw new Error('所有片都没转出文字（可能是纯音乐/无人声）');

      const density = speechCharsPerMinute(text, realDur);
      // 整条直传只有一个起点，时间轴等于没有 —— 按字数摊出句子级时间点。
      // 这样模型才能说"1分31秒那个风笛手"，而不是"0秒到1分多钟那里"。
      const timed = oneShot && segments.length === 1
        ? spreadTimestamps(text, realDur)
        : segments;
      if (log) log(`[转写] ${segments.length} 段 / ${text.length} 字 / ${density.toFixed(0)} 字每分${allDropped.length ? `（洗掉：${allDropped.join('、')}）` : ''}`);
      return {
        ok: true, text,
        timeline: stitchTranscript(timed, { withTimeline: true }),
        segments: timed, duration: realDur, chunks: results.length,
        dropped: allDropped, missing, density, error: ''
      };
    } catch (e) {
      return {
        ok: false, text: '', timeline: '', segments: [], duration: dur0, chunks: 0,
        dropped: [], missing, density: 0, error: String(e?.message || e).slice(0, 200)
      };
    } finally {
      if (!c.keepAudio) {
        rmQuiet(audioFile);
        for (const f of sliceFiles) rmQuiet(f);
      }
    }
  }

/** 给工具/提示词用的一句话（说清"声音这条路能走到什么程度"）。 */
export function transcriptSupportSummary() {
  const c = transcriptConfig();
  const info = qwenAsrInfo();
  if (!info.hasKey) return '语音转写未配置（需要 DashScope Key，跟识图共用一把）';
  // 兜底配置在 audio.asr.fallback（qwenAsrConfig 里读），不归 transcriptConfig 管
  let fbed = '';
  try {
    const fb = qwenAsrConfig().fallback;
    if (fb?.apiKey) fbed = `，主模型失败自动回落 ${fb.model}`;
  } catch { /* 读不到配置就当没兜底 */ }
  return `语音转写：每 ${c.chunkSec} 秒一片、${c.concurrency} 路并行、最长 ${Math.round(c.maxDurationSec / 60)} 分钟，带 [分:秒] 时间轴${fbed}`;
}
