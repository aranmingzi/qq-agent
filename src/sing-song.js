// 歌词 → 演唱 编排模块
//
// 能力边界（重要，勿伪造）：
//   当前有两套「唱歌」能力：
//   ① DiffSinger（SVS 真唱，首选）：歌词 + 旋律 → 胡桃按谱真唱。
//      声库在 diffsinger-hutao/hu2_tao2/，渲染走 diffsinger-env 的 sing_hutao.py。
//   ② TTS → SVC（降级）：歌词 → TTS 念词 → 换胡桃音色（念白式轻唱）。
//
// 降级优先级：
//   A. 有参考音频 → 直接 SVC 换音色（sing_convert 已覆盖）
//   B. 只有歌词   → DiffSinger 真唱（singLyrics 默认）；失败降级 TTS→SVC
//   C. 都失败      → 明说「只能念不能唱」+ 纯 TTS

import { synthesizeSpeech } from './qwen-audio.js';
import { convertSinging, svcConfig } from './svc-voice.js';
import { stopRvcService, ensureRvcService, rvcStatus, convertVoice } from './rvc-voice.js';
import { voiceLabel } from './voice-names.js';
import { ddspConfig, ensureDdspService, stopDdspService } from './ddsp-voice.js';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { DATA_DIR, ENGINE_ROOT } from './config.js';
import { wavDurationSec } from './util.js';
import { resolveFfmpeg, runProc, runProcToFile } from './media-tools.js';
import { prepareBgm, mixWithBgm, separateInstrumental } from './song-bgm.js';
import { gsvVoiceRef, gsvVoiceKeys } from './gpt-sovits.js';
import { ensureSeedVcService, seedVcConvert } from './seed-vc.js';
import { melodyMeta, findMelody } from './song-router.js';

/** 现场分离伴奏（shifts 读配置：密集编曲可以调到 2，干净但慢一倍）。 */
function sepInstrumental(src, name, log = null) {
  return separateInstrumental(src, name, { shifts: svcConfig().sepShifts, log });
}

/**
 * 异步跑子进程，逐行回调输出。
 *
 * ★ 这里绝不能用 spawnSync：DiffSinger 渲染一句要 20~150 秒，
 *   spawnSync 会把 Node 的事件循环整个冻住 —— 期间收不到任何 QQ 消息、
 *   发不出任何进度、心跳也可能被判超时。改成 async spawn 是异步队列能成立的前提。
 *
 * Windows 注意：不要 detached（会导致 stdio 管道收不到输出），用 windowsHide。
 */
export function runProcess(cmd, args, { timeout = 600000, cwd = null, onLine = null, signal = null } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      // PYTHONUTF8=1 必须显式给：diffsinger-env 的 voice_bank 读 character.txt 时
      // 用系统默认编码（中文 Windows=GBK），不设就会 UnicodeDecodeError。
      child = spawn(cmd, args, {
        cwd: cwd || undefined,
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }
      });
    } catch (e) {
      resolve({ status: -1, stdout: '', stderr: String(e?.message ?? e) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let buf = '';
    const feed = (chunk) => {
      if (!onLine) return;
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim();
        if (t) { try { onLine(t); } catch { /* 回调异常不能中断渲染 */ } }
      }
    };
    child.stdout?.on('data', (d) => { const s = String(d); stdout = (stdout + s).slice(-8000); feed(s); });
    child.stderr?.on('data', (d) => { const s = String(d); stderr = (stderr + s).slice(-8000); feed(s); });

    let timer = null;
    let timedOut = false;
    const kill = () => { try { child.kill(); } catch { /* ignore */ } };
    if (timeout > 0) {
      timer = setTimeout(() => { timedOut = true; kill(); }, timeout);
      timer.unref?.();
    }
    if (signal) {
      if (signal.aborted) kill();
      else signal.addEventListener('abort', kill, { once: true });
    }

    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ status: -1, stdout, stderr: stderr + '\n' + String(e?.message ?? e), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (buf.trim() && onLine) { try { onLine(buf.trim()); } catch { /* ignore */ } }
      resolve({ status: code, stdout, stderr, timedOut });
    });
  });
}

// DiffSinger 相关路径
const DS_DIR = path.join(ENGINE_ROOT, 'diffsinger-hutao');
// 推理解释器：优先专用 venv，没有就用 rvc 的 py310（diffsinger-utau 装在它里面）。
// 历史上这里写死 diffsinger-env/Scripts/python.exe，那个目录被清空后真唱就整条不可用。
function resolveDsPython() {
  const cands = [
    path.join(ENGINE_ROOT, 'diffsinger-env', 'Scripts', 'python.exe'),
    path.join(ENGINE_ROOT, 'rvc', 'py310', 'python.exe'),
  ];
  for (const p of cands) { try { if (fs.existsSync(p)) return p; } catch { /* 忽略 */ } }
  return cands[0];
}
const DS_PY = resolveDsPython();
const DS_SING = path.join(DS_DIR, 'sing_engine.py');

// 可用角色（DiffSinger 声库）。8 个声库都已装好：diffsinger-hutao/<拼音目录>。
export const SINGER_ALIASES = {
  'hutao': 'hutao', '胡桃': 'hutao',
  'nahida': 'nahida', '纳西妲': 'nahida', '草神': 'nahida',
  'robin': 'robin', '知更鸟': 'robin',
  // sparkle 是老配置里的 huahuo（旧拼音），别名必须留着 —— 否则配置里写着 huahuo 时
  // 真唱引擎直接报「未知音色」，一句话都唱不出来。
  'sparkle': 'sparkle', '花火': 'sparkle', 'huahuo': 'sparkle',
  'liuying': 'liuying', '流萤': 'liuying', 'firefly': 'liuying',
  'march7': 'march7', '三月七': 'march7',
  'ayaka': 'ayaka', '神里绫华': 'ayaka', '绫华': 'ayaka',
  'yunli': 'yunli', '云璃': 'yunli',
  'jinxi': 'jinxi', '今汐': 'jinxi',
  'cartethyia': 'cartethyia', '卡提希娅': 'cartethyia',
  'furina': 'furina', '芙宁娜': 'furina',
};

/**
 * 角色 key → DiffSinger 声库目录名（拼音式）。
 * 目录名和 key 是两套命名（hu2_tao2 / na4_xi1_da2），这份映射以前只在
 * sing_engine.py 的 BANK_DIRS 里，工具侧没法判断"到底谁能真唱"。JS 侧复制一份。
 * ★ 有 key 不等于有目录：今汐/卡提希娅 只有 GPT-SoVITS 语音包，没有 DiffSinger 声库，
 *   singersReady() 会如实把它们排除（别在设置页许下唱不了的承诺）。
 */
export const SINGER_BANKS = {
  hutao: 'hu2_tao2',
  nahida: 'na4_xi1_da2',
  liuying: 'liu2_ying2',
  robin: 'zhi1_geng4_niao3',
  sparkle: 'hua1_huo3',
  march7: 'san1_yue4_qi1',
  ayaka: 'shen2_li3_ling2_hua2',
  yunli: 'yun2_li2',
};

/** 真的能唱的 key（声库目录里确实有 dsconfig.yaml）。 */
export function singersReady() {
  const out = [];
  for (const [key, dir] of Object.entries(SINGER_BANKS)) {
    try {
      if (fs.existsSync(path.join(DS_DIR, dir, 'dsconfig.yaml'))) out.push(key);
    } catch { /* 忽略 */ }
  }
  return out;
}

/** DiffSinger 真唱引擎是否就绪（python + sing_engine.py + 至少一个声库）。 */
export function diffSingerReady() {
  try {
    if (!fs.existsSync(DS_PY) || !fs.existsSync(DS_SING)) return false;
    // 白名单以前只查 4 个声库，后来 8 个都装齐了（sparkle/march7/robin/xiadie/ayaka
    // 长年处于「装了但引擎说自己没就绪」的状态）—— 现在按目录里实际有什么判断，
    // 以后再添声库也不用改这里。
    return fs.readdirSync(DS_DIR, { withFileTypes: true })
      .some((d) => d.isDirectory() && /^[a-z0-9_]+$/i.test(d.name)
        && fs.existsSync(path.join(DS_DIR, d.name, 'dsconfig.yaml')));
  } catch {
    return false;
  }
}

/** 已就绪的声库清单（给设置页/日志用，避免继续写死名单）。 */
export function diffSingerVoices() {
  try {
    return fs.readdirSync(DS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(DS_DIR, d.name, 'dsconfig.yaml')))
      .map((d) => d.name).sort();
  } catch {
    return [];
  }
}

/**
 * 替补声库：没有自己的 DiffSinger 声库时，先用谁按谱唱出干声。
 *
 * ★ 为什么是 hutao：它的声库 `hu2_tao2` 是最早装齐、音域最宽的一副
 *   （实测 A3~A#4 稳定），当「发音人」最不容易在换声前就把高音唱劈。
 *   选它不是偏好，是稳定性 —— 换声只换音色，source 唱坏了 target 也救不回来。
 */
export const SUBSTITUTE_SINGER = 'hutao';

/**
 * 一个音色「能不能唱、怎么唱」。
 *
 * 三种情况，调用方（工具 schema / 设置页 / 日志）都该按这个判断，别再自己拼名单：
 *   direct   —— 有自己的 DiffSinger 声库，直接真唱，音色本来就是他的
 *   substitute —— 只有 GPT-SoVITS 语音包，没有声库：先用 hutao 的声库按谱唱干声，
 *                 再用 Seed-VC 零样本换成他的音色（f0_condition 保留旋律）
 *   none     —— 连参考音频都没有，唱不了
 *
 * @returns {{key:string, direct:boolean, substituted:boolean, substitute:string, ref:string, reason:string}}
 */
export function singerCapability(raw) {
  let key = SINGER_ALIASES[raw] ?? String(raw || '').trim().toLowerCase();
  const ready = singersReady();
  // 声库目录名（hu2_tao2）和角色 key（hutao）是两套命名，SINGER_BANKS 反查一下。
  // 不反查的话，传声库 id 会一路走到「既没有声库也没有参考音频」，看着像功能坏了。
  if (!ready.includes(key)) {
    const bankKey = Object.keys(SINGER_BANKS).find((k) => SINGER_BANKS[k] === key);
    if (bankKey) key = bankKey;
  }
  if (ready.includes(key)) {
    return { key, direct: true, substituted: false, substitute: key, ref: '', reason: '' };
  }
  let ref = '';
  try { ref = gsvVoiceRef(key) || ''; } catch { /* 注册表坏了当没有 */ }
  if (ref && ready.length) {
    return {
      key, direct: false, substituted: true, substitute: SUBSTITUTE_SINGER, ref,
      reason: `没有${voiceLabel(key) || key}的 DiffSinger 声库，先用${voiceLabel(SUBSTITUTE_SINGER)}的声库唱，再换音色`,
    };
  }
  return {
    key, direct: false, substituted: false, substitute: '', ref: '',
    reason: ready.length
      ? `${voiceLabel(key) || key}既没有声库也没有参考音频，唱不了`
      : 'DiffSinger 声库一个都没装，唱不了',
  };
}

/**
 * 所有「点了能出声」的音色 key。= 真唱声库 ∪ 有参考音频（可走替补+换声）。
 * 给工具 schema 的 enum 和设置页下拉用 —— 这个名单以后不用再手改。
 */
export function singersSingable() {
  const out = [];
  const seen = new Set();
  const push = (k) => { if (k && !seen.has(k)) { seen.add(k); out.push(k); } };
  for (const k of singersReady()) push(k);
  let keys = [];
  try { keys = gsvVoiceKeys(); } catch { keys = []; }
  for (const k of keys) {
    try { if (gsvVoiceRef(k)) push(k); } catch { /* 单条坏了跳过 */ }
  }
  return out;
}

/**
 * 替补音色真唱：用 substitute 声库按谱唱干声 → Seed-VC 零样本换成目标音色。
 *
 * ★ 为什么必须走 Seed-VC 而不是 RVC：本机 `rvc/models` 是空的（RVC 权重早就没了），
 *   DDSP 只有知更鸟一副。Seed-VC 是零样本的 —— target 直接拿 GPT-SoVITS 语音包里的
 *   reference_audios，装一个新角色就等于多一个能唱的音色，不用训练。
 *
 * ★ 4GB 显存：Seed-VC 与 GPT-SoVITS(9880) 不能同卡。seedVcConvert 默认 handover=1，
 *   服务自己把 TTS 停了、转完再拉回来，不用这里手动管。
 *
 * @returns {Promise<{buffer, ext, costMs} | {reason}>}
 */
async function substituteSing(buffer, { ref, log = null, signal = null } = {}) {
  if (!ref || !fs.existsSync(ref)) return { reason: '目标音色的参考音频不存在' };
  if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'CANCELED', retryable: false });
  const svc = await ensureSeedVcService({ log });
  if (!svc.ok) return { reason: 'Seed-VC 换音色服务起不来：' + (svc.reason || '未知') };
  const t0 = Date.now();
  try {
    const r = await seedVcConvert(buffer, { ref, handover: true, diffusionSteps: 20 });
    if (!r || !r.buffer || !r.buffer.length) return { reason: 'Seed-VC 返回空音频' };
    return { buffer: r.buffer, ext: r.ext || 'wav', costMs: Date.now() - t0, vcMs: r.vcMs ?? null };
  } catch (e) {
    return { reason: 'Seed-VC 换音色失败：' + (e?.message ?? e) };
  }
}

/** wav 44.1kHz → 24kHz 单声道（对齐 NapCat ntsilk_s16le 原生 24kHz，保留导出名兼容）。失败则原样返回。 */
export async function toVoice16k(buffer) {
  const outFile = path.join(DATA_DIR, 'voice', '_24k_' + Date.now() + '.wav');
  const inFile = path.join(DATA_DIR, 'voice', '_in_' + Date.now() + '.wav');
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(inFile, buffer);
    // ffmpeg 走统一解析（media-tools），不再写死某台机器上的第三方路径
    const ff = resolveFfmpeg();
    // ★ 异步跑：spawnSync 会在句柄回收卡壳时冻死整个事件循环，
    //   表现是「发一条语音，之后控制台再也不响应」（2026-11-04 真机）。
    // ★ 写盘一律走管道（runProcToFile）：引擎自带的 ffmpeg 4.2.1 在这台机器上
    //   写不进 data/voice（Permission denied），只有 Node 落得进去（2026-11-17 实测）。
    const r = await runProcToFile(ff, [
      '-y', '-i', inFile, '-ar', '24000', '-ac', '1', '-sample_fmt', 's16',
      '-f', 'wav', 'pipe:1',
    ], outFile, { timeoutMs: 30000 });
    if (r.code === 0 && fs.existsSync(outFile)) return fs.readFileSync(outFile);
  } catch {
    // 忽略
  } finally {
    try { fs.unlinkSync(inFile); } catch {}
    try { fs.unlinkSync(outFile); } catch {}
  }
  return buffer;
}

// ── 调性解析（P3）──────────────────────────────────────────────────────
// sing_engine.py 的 --key/--scale 只在「没有谱面 → gen_melody() 算法旋律」时生效；
// 有谱面时音高由 json 的 note 决定，--bpm 也不传（谱面 tempo 说话）。
// 但算法旋律那条路又恰恰最容易「听着不对」，所以给它的默认值必须来自这首歌本身。
const FALLBACK_TONIC = { key: 'B3', bpm: 92, scale: 'major' };

/** 从「显式传参 → 谱面元数据 → 兜底」定出这次开唱用的 key/bpm/scale。 */
function resolveTonic({ key = '', bpm = 0, scale = '', melody = '', melodyLabel = '', text = '' } = {}) {
  let meta = null;
  try {
    const spec = melody || (melodyLabel ? (findMelody(melodyLabel)?.name || '') : '');
    if (spec) meta = melodyMeta(spec);
  } catch { /* 谱面坏了就当没有 */ }

  // bpm：只有算法旋律才用得上（有谱面时调用方不传 --bpm）
  let outBpm = Number(bpm) || (meta && Number(meta.bpm) > 0 ? Number(meta.bpm) : FALLBACK_TONIC.bpm);
  outBpm = Math.min(200, Math.max(40, Math.round(outBpm)));

  // scale：三选一，显式传优先
  let outScale = scale || (meta && meta.scale) || FALLBACK_TONIC.scale;
  if (!['major', 'minor', 'pentatonic'].includes(outScale)) outScale = FALLBACK_TONIC.scale;

  // key：显式传就用；否则用谱面主音。
  //   注意 --key 只影响 gen_melody()（算法旋律）的根音，有谱面时音高由 note 决定，
  //   而算法旋律超出人声域时 sing_engine 自己的 comfort_shift() 会整体挪，
  //   所以这里不用再操心音域，照抄谱面主音就是最贴原曲的选择。
  const outKey = key || (meta && meta.keyName) || FALLBACK_TONIC.key;
  // 只有确实吃到了谱面的值才叫 fromMeta —— 显式传参时日志不该说「按谱面」误导人。
  const usedMeta = !!meta && (!key || !scale || !Number(bpm));
  return {
    key: outKey, bpm: outBpm, scale: outScale,
    fromMeta: usedMeta,
    meta: meta ? { name: meta.name, bpm: meta.bpm, keyName: meta.keyName, scale: meta.scale, medianMidi: meta.medianMidi } : null,
  };
}

/** 用 DiffSinger 声库真唱一句歌词（自然旋律 + 自动伴奏 + 高音质 44.1kHz 输出）。
 *
 *  ★ key / bpm / scale 的默认值不再写死成 'B3' / 92 / 'major'（P3）
 *    以前这三个值跟「点的哪首歌」毫无关系：B3 主音对女声偏低、92BPM 对快歌慢半拍。
 *    它们只在「谱面加载失败 → sing_engine 回落 gen_melody()」时才生效 ——
 *    而那正是最容易被听出「不对味」的场景，所以这时更该用上这首曲子的调。
 *    现在的顺序：调用方显式传 > 谱面元数据（melodyMeta）> 兜底 B3/92/major。
 *
 *  @returns {Promise<{buffer, ext, seconds, costMs} | {reason}>}
 */
export async function singWithDiffSinger(text, { voice = 'hutao', key = '', bpm = 0, scale = '', withAcc = true, log = null, vc = false, vcIndexRate = 0.8, vcProtect = 0.4, vcEnhance = 0, vcEngine = 'rvc', ddspUrl = 'http://127.0.0.1:3213', melody = '', melodyLabel = '', melodyTrans = 0, device = 'auto', onLine = null, signal = null } = {}) {
  if (!fs.existsSync(DS_PY) || !fs.existsSync(DS_SING)) {
    return { reason: 'DiffSinger 引擎未就绪（缺 python 或 sing_engine.py）' };
  }
  const tonic = resolveTonic({ key, bpm, scale, melody, melodyLabel, text });
  const outFile = path.join(DS_DIR, 'work', 'sing-' + Date.now() + '.wav');
  // 换音色引擎：ddsp=知更鸟 DDSP-SVC。显存只有 4GB，二者不能同时常驻：
  // 唱歌前停 RVC，DDSP 起不来就自动退回 RVC，唱完再把 RVC 拉回来。
  let engine = vc ? (vcEngine === 'ddsp' ? 'ddsp' : 'rvc') : 'rvc';
  let stoppedRvc = false;
  if (vc && engine === 'ddsp') {
    // 顺序很重要：先确认 DDSP 能起来，再去停 RVC。
    // 反过来的话，引擎不在时每次唱歌都要白等一轮「停 RVC → 启动超时 → 再拉起 RVC」，
    // 群里表现为「唱歌十分钟没反应」。ensureDdspService 现在会在脚本缺失时秒返回。
    const ready = await ensureDdspService({ log });
    if (!ready.ok) {
      engine = 'rvc';
      if (log) log('DDSP 不可用，改用 RVC：' + (ready.reason || ''));
    } else {
      const pre = await rvcStatus().catch(() => null);
      if (pre && pre.health && pre.health.loaded) {
        await stopRvcService({ force: true });
        stoppedRvc = true;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const args = [
      DS_SING,
      '--lyrics', text,
      '--voice', voice,
      '--key', tonic.key,
      '--scale', tonic.scale,
      '--out', outFile,
    ];
    // 有旋律时不要传 --bpm：让旋律自带的 BPM 说了算（v2 谱面是按原曲 tempo 记的拍）。
    // 传了会把 95.7 BPM 的谱按 92 唱，等于整首慢半拍。
    if (!melody) args.push('--bpm', String(tonic.bpm));
    if (log && tonic.fromMeta) {
      log(`[调性] 按《${tonic.meta.name}》的谱面：${tonic.key} ${tonic.scale} ${tonic.bpm}BPM`);
    }
    if (!withAcc) args.push('--no-acc');
    // ONNX 推理设备：auto=能用 CUDA 就用（声学模型+声码器上 GPU，实测快 3~5 倍）
    if (device && device !== 'auto') args.push('--device', String(device));
    // 按指定旋律唱（旋律库里的歌名，或 melody json 路径）；不给就算法生成旋律
    if (melody) {
      args.push('--melody', String(melody));
      if (Number(melodyTrans)) args.push('--melody-trans', String(Math.round(Number(melodyTrans))));
    }
    // 干声过 RVC 换胡桃真人音色（在混伴奏之前，只换人声）
    if (vc) {
      args.push('--vc', '1', '--vc-index-rate', String(vcIndexRate),
        '--vc-protect', String(vcProtect), '--vc-enhance', String(vcEnhance));
      if (engine === 'ddsp') args.push('--vc-engine', 'ddsp', '--ddsp-url', ddspUrl);
    }
    const t0 = Date.now();
    // 超时放宽到 10 分钟：以前 180s，唱一整段（20+ 字）渲染要 150s+，
    // 一到点就被判失败降级成念白 —— 群里表现为「唱不出来」。
    const r = await runProcess(DS_PY, args, { timeout: 600000, cwd: DS_DIR, onLine, signal });
    const costMs = Date.now() - t0;
    if (r.status !== 0 || !fs.existsSync(outFile)) {
      const msg = (r.stderr || r.stdout || '').slice(-300);
      return { reason: (r.timedOut ? 'DiffSinger 渲染超时：' : 'DiffSinger 渲染失败：') + msg };
    }
    const buffer = fs.readFileSync(outFile);
    // 时长按 RIFF 头算（byteRate），不按位深假设。历史上按 16k 估算虚高 2.75 倍，
    // 导致 20 秒的歌被误判成 55 秒而转成文件发送。
    const sec = wavDurationSec(buffer) || buffer.length / 44100 / 2;
    return { buffer, ext: 'wav', seconds: Math.round(sec * 10) / 10, costMs, melodyUsed: !!melody };
  } catch (e) {
    return { reason: 'DiffSinger 异常：' + (e?.message ?? e) };
  } finally {
    try { fs.unlinkSync(outFile); } catch { /* ignore */ }
    if (stoppedRvc) {
      try { await ensureRvcService({ log: null, force: true }); }
      catch (e) { if (log) log('RVC 服务重启失败：' + (e?.message || e)); }
    }
    if (engine === 'ddsp') { try { await stopDdspService(); } catch { /* 退出时不必纠结 */ } }
  }
}

/** 把一句歌词变成「胡桃音色」的音频（可选套旋律模板）。
 *  @param {{withMelody?: boolean, melodyMode?: string}} opts
 */
export async function singLyrics(text, { trans = null, style = null, withMelody = false, melodyMode = 'wave', log = null, useDiffSinger = true, voice = 'hutao', key = '', bpm = 0, scale = '', withAcc = true, vc = null, melody = '', melodyLabel = '', melodyTrans = 0, songName = '', onLine = null, signal = null } = {}) {
  const t0 = Date.now();
  const cfg = svcConfig();
  const note = [];
  const singerName = voiceLabel(voice) || '胡桃';
  // 这个音色到底怎么出声：direct=自己有谱库真唱；substitute=借谱库唱再换声。
  // ★ 2026-11-15：以前 singLyrics 只认声库，设置页能选 11 个但只有 5 个能唱，
  //   另外 6 个（芙宁娜/今汐/卡提希娅/云璃/三月七/神里绫华）一点就静默降级成念白。
  const cap = singerCapability(voice);
  // 实际交给 sing_engine.py 的声库 key：直接真唱就是自己，替补就是 hutao。
  // 引擎侧 BANK_DIRS 只有 8 项且目录缺失会直接 SystemExit，绝不能把没声库的 key 塞进去。
  const bankVoice = cap.direct ? cap.key : (cap.substituted ? cap.substitute : voice);

  // ── 首选：DiffSinger 角色真唱（自然旋律 + 伴奏 + 16kHz）──
  // withMelody=false 是「只念不唱」（工具参数 noMelody），这时候不能走 DiffSinger，
  // 它一定会按谱唱；交给下面的 TTS 分支。
  if (useDiffSinger && withMelody) {
    // melody 可能是「旋律库里的歌名」，也可能是自动扒谱生成的 json 绝对路径。
    // 后者绝不能直接读给用户听（会变成《C:/QQAgent/cache/melody/1a2b3c.json》），
    // 所以调用方可以用 melodyLabel 传一个人类可读的歌名。
    const mLabel = melodyLabel || melody;
    const ds = await singWithDiffSinger(text, {
      voice: bankVoice, key, bpm, scale, withAcc, log, melody, melodyLabel, melodyTrans, onLine, signal,
      // 真唱引擎直接输出角色本音（声库就是这个角色的），不需要再过一层换声。
      // 历史配置里 audio.svc.vc=true + vcEngine=ddsp 是给「念白降级链」用的；
      // 这里强行传下去会：停 RVC → 拉起不存在的 DDSP → 超时 → 再拉回 RVC → 把人声重转一遍，
      // 一段 10 秒的歌能白等好几分钟，而且二次换声会让音质变闷。所以真唱分支恒为 false。
      vc: false,
      vcIndexRate: cfg.vcIndexRate,
      vcProtect: cfg.vcProtect, vcEnhance: cfg.vcEnhance,
      vcEngine: cfg.vcEngine === 'ddsp' ? 'ddsp' : 'rvc',
      ddspUrl: ddspConfig().url
    });
    if (ds.buffer) {
      let dsBuf = ds.buffer;
      let dsExt = ds.ext;
      let svcMs = ds.costMs;
      let sangBy = singerName;
      // ★ 替补音色：借声库唱出来的是 hutao 的声音，得再用 Seed-VC 换成目标音色。
      //   换声放在混伴奏**之前**（只换人声），和翻唱链路 route_a 的顺序保持一致。
      if (cap.substituted) {
        if (log) log(`[唱歌] ${singerName}没有声库，先把 ${voiceLabel(cap.substitute)} 的干声换成 ${singerName}`);
        const sub = await substituteSing(dsBuf, { ref: cap.ref, log, signal });
        if (sub.buffer) {
          dsBuf = sub.buffer;
          dsExt = sub.ext;
          svcMs += sub.costMs;
          sangBy = singerName;
          if (log) log(`[唱歌] 换音色完成 ${(sub.costMs / 1000).toFixed(1)}s`);
        } else {
          // 换声失败就把干声照发，但必须如实说是谁唱的 —— 不能让群友听到胡桃还被告知是芙宁娜。
          sangBy = voiceLabel(cap.substitute) || cap.substitute;
          note.push(`（${singerName}的换音色没成功：${sub.reason}，这次听到的是${sangBy}的声音）`);
          if (log) log('[唱歌] 换音色失败，发替补声库原声：' + (sub.reason || ''));
        }
      }
      // 伴奏：DiffSinger 只出干声，混音统一走 song-bgm（库内同名 → 原曲 Demucs → 库内任意）。
      // 历史版本把 --no-acc 当「引擎自己加伴奏」传给 sing_engine.py，那个实现随引擎一起丢了；
      // 现在 Node 侧统一混，各条路径（真唱 / 降级）听感一致。
      let dsBgm = '';
      if (withAcc) {
        const want = songName || melodyLabel || '';
        const bgm = await prepareBgm({ songName: want, separate: (src, name) => sepInstrumental(src, name, log), log });
        if (bgm) {
          const mixed = await mixWithBgm(dsBuf, { bgmFile: bgm.file, log });
          if (mixed.mixed) {
            dsBuf = mixed.buffer;
            dsExt = mixed.ext;
            dsBgm = bgm.name;
            if (log) log(`[唱歌] 已配伴奏《${bgm.name}》（来源：${bgm.source}）`);
          }
        } else if (log) {
          log('[唱歌] 伴奏库里没有可用伴奏，这次只能清唱');
        }
      }
      if (log) {
        const tr = Math.round(Number(melodyTrans) || 0);
        const trTxt = tr ? ` 移调${tr > 0 ? '+' : ''}${tr}` : '';
        log(`[唱歌] DiffSinger ${sangBy}真唱完成 ${(svcMs / 1000).toFixed(1)}s`
          + (melody ? `（旋律《${mLabel}》${trTxt}）` : ''));
      }
      return {
        buffer: dsBuf,
        ext: dsExt,
        source: melody ? 'lyrics-diffsinger-melody' : 'lyrics-diffsinger-svs',
        vocalSec: ds.seconds,
        ttsMs: 0,
        svcMs,
        melodyUsed: true,
        melodyName: mLabel || '',
        engine: cap.substituted ? 'diffsinger+seedvc' : 'diffsinger',
        singer: sangBy,
        bgm: dsBgm,
        note: (melody
          ? `已按《${mLabel}》的旋律，用${sangBy}的声音唱这段歌词`
          : `已用${sangBy}的声音唱这段歌词`)
          + (dsBgm ? '，带伴奏。' : (withAcc ? '（没找到伴奏素材，这次是清唱）。' : '（干声，只有人声，没加伴奏）。'))
          + (note.length ? note.join('') : ''),
      };
    }
    if (log) log('[唱歌] DiffSinger 失败，降级 TTS→SVC：' + (ds.reason || ''));
    note.push('（真唱引擎不可用，先用念白：' + (ds.reason || '') + '）');
  }
  // 被取消（队列 abort）时不要再往下走 TTS —— 否则「取消」会变成偷偷跑完
  if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'CANCELED', retryable: false });

  // ── 降级：TTS → SVC 换音色 ──
  const tts = await synthesizeSpeech({
    text,
    instruction: style || '带一点俏皮、轻快，像在哼唱；语速放慢，字与字之间留一点气口，尾音微微上扬，不要像朗读课文。'
  });
  const ttsMs = Date.now() - t0;
  if (log) log(`[唱歌] TTS 完成 ${tts.characters} 字 ${ttsMs}ms`);

  let vocalBuf = tts.buffer;
  let melodyUsed = false;
  if (withMelody) {
    const parsed = parseLyrics(text);
    const tm = await applyMelodyTemplate(tts.buffer, {
      syllables: parsed.ok ? parsed.charCount : 12,
      mode: melodyMode
    });
    if (tm.buffer) {
      vocalBuf = tm.buffer;
      melodyUsed = true;
      if (log) log('[唱歌] 旋律模板已套用（' + melodyMode + '）');
    }
  }

  const t1 = Date.now();
  // SVC 服务偶尔会整条挂掉（例如 torchcrepe 跟本机 onnxruntime/torch 版本打架，
  // 报 "GET was unable to find an engine to execute this computation"）。
  // 以前这种错会把整首歌直接抛给用户；现在退一步用 RVC 换音色 —— 它跟「发语音」
  // 走的是同一套已经跑通的转换链，音色还是胡桃的，只是少一层 SVC 的音高修正。
  let conv;
  // 降级链只能用 hutao 的 SVC/RVC 模型（那几个模型没被删，其它角色的换声模型不存在）。
  // 所以这里记一笔：真正出声的是谁，后面写提示语时不能撒谎说「已用知更鸟的音色」。
  let fallbackVoice = 'hutao';
  try {
    conv = await convertSinging(vocalBuf, { trans: trans ?? cfg.trans });
    fallbackVoice = cfg.model === 'hutao-alt' ? 'hutao' : cfg.model;
  } catch (svcErr) {
    if (log) log(`[唱歌] SVC 换音色失败（${svcErr?.message ?? svcErr}），改用 RVC`);
    let rvc = null;
    try {
      rvc = await convertVoice(vocalBuf, { model: 'hutao' });
    } catch (rvcErr) {
      if (log) log(`[唱歌] RVC 也失败（${rvcErr?.message ?? rvcErr}），只能发原始念白`);
    }
    conv = rvc?.converted
      ? { buffer: rvc.buffer, ext: rvc.ext || 'mp3', fallback: 'rvc' }
      : { buffer: vocalBuf, ext: 'wav', fallback: 'raw' };
    if (!rvc?.converted) fallbackVoice = 'raw';
  }
  let svcMs = Date.now() - t1;
  const fallbackName = voiceLabel(fallbackVoice) || (fallbackVoice === 'raw' ? '' : fallbackVoice);
  if (log) log(`[唱歌] SVC 换${fallbackName || '音色'}完成 ${svcMs}ms`);

  // ★ 降级链同样要能落到目标音色。SVC/RVC 只有胡桃一副模型，念白换出来必然是胡桃；
  //   请求的是别的角色时，再走一次 Seed-VC 换成目标音色 —— 否则设置页选了芙宁娜、
  //   真唱又恰好失败，群友听到的还是胡桃，等于白选。
  let convBuf = conv.buffer;
  let convExt = conv.ext;
  if (cap.substituted && cap.ref && convBuf && fallbackVoice !== cap.key) {
    if (log) log(`[唱歌] 降级链再换一次音色：${fallbackName} → ${singerName}`);
    const sub = await substituteSing(convBuf, { ref: cap.ref, log, signal });
    if (sub.buffer) {
      convBuf = sub.buffer;
      convExt = sub.ext;
      svcMs += sub.costMs;
      fallbackVoice = cap.key;
    } else {
      note.push(`（${singerName}的换音色没成功：${sub.reason}）`);
      if (log) log('[唱歌] 降级链换音色失败：' + (sub.reason || ''));
    }
  }
  const finalName = voiceLabel(fallbackVoice) || (fallbackVoice === 'raw' ? '' : fallbackVoice);

  // ── 伴奏 ──
  // 降级链路（TTS→SVC）本身没有伴奏，而群友要的是「唱歌」，干念听起来就是不对。
  // 所以 withAcc 时在这里补一层：先看伴奏库，没有就现场从原曲分离，都没有就如实说清唱。
  let outBuf = convBuf;
  let outExt = convExt;
  let bgmUsed = '';
  if (withAcc) {
    const want = songName || melodyLabel || '';
    const bgm = await prepareBgm({ songName: want, separate: (src, name) => sepInstrumental(src, name, log), log });
    if (bgm) {
      const mixed = await mixWithBgm(outBuf, { bgmFile: bgm.file, log });
      if (mixed.mixed) {
        outBuf = mixed.buffer;
        outExt = mixed.ext;
        bgmUsed = bgm.name;
        if (log) log(`[唱歌] 已配伴奏《${bgm.name}》（来源：${bgm.source}）`);
      }
    } else if (log) {
      log('[唱歌] 伴奏库里没有可用伴奏，这次只能清唱');
    }
  }

  // 提示语必须说实话：降级链用的是 RVC/SVC 的胡桃模型，就算请求的是知更鸟也不能写「已用知更鸟」。
  note.push(finalName
    ? `已用${finalName}的音色` + (melodyUsed ? '哼唱这段歌词。' : '念出/轻唱这段歌词。')
    : '这段只能发原始念白（换声服务都不可用）。');
  if (finalName && voice !== fallbackVoice && singerName !== finalName) {
    note.push(`（真唱引擎这次没成功，换声模型只有${finalName}，所以不是${singerName}的声音。）`);
  }
  if (bgmUsed) note.push(`已配上伴奏《${bgmUsed}》。`);
  else if (withAcc) note.push('（没找到伴奏素材，这次是清唱；往 background_music 放伴奏或发原曲就能带伴奏唱。）');
  note.push('提示：当前是歌声转换（念白换音色），不是真按谱唱；想真唱请发哼唱或歌曲音频。');

  return {
    buffer: outBuf,
    ext: outExt,
    source: melodyUsed ? 'lyrics-tts-melody-svc' : 'lyrics-tts-svc',
    vocalSec: Math.round((wavDurationSec(convBuf) || convBuf.length / 44100) * 10) / 10,
    ttsMs,
    svcMs,
    melodyUsed,
    bgm: bgmUsed,
    engine: cap.substituted && fallbackVoice === cap.key ? 'tts-svc+seedvc' : 'tts-svc',
    singer: finalName || '',
    note: note.join(''),
  };
}

/** 歌词预处理：去标点、限制长度、按换行分句（供后续旋律模板使用）。 */
export function parseLyrics(text, maxChars = 200) {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: false, reason: '歌词为空' };
  if (raw.length > maxChars) return { ok: false, reason: `歌词太长（${raw.length} 字，上限 ${maxChars}）` };
  // 去标点（保留换行作乐句边界）
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/[，。！？、；：""''（）()【】\[\]…·,.!?;:'"“”\s]/g, '').trim())
    .filter(Boolean);
  const syllables = lines.join('').split('');
  return {
    ok: true,
    lines,
    syllables,
    charCount: syllables.length,
  };
}

/** 用默认旋律模板把念白「哼唱化」：调 Python 的 melody_template.py 做音高重映射。
 *  @returns {buffer, ext} 或 {reason}
 */
export async function applyMelodyTemplate(wavBuffer, { syllables = 12, mode = 'wave', rootHz = 220 } = {}) {
  const py = path.join(ENGINE_ROOT, 'rvc', 'py310', 'python.exe');
  const script = path.join(ENGINE_ROOT, 'svc', 'melody_template.py');
  const inFile = path.join(ENGINE_ROOT, 'svc', 'work', 'tts-in-' + Date.now() + '.wav');
  const outFile = path.join(ENGINE_ROOT, 'svc', 'work', 'tts-out-' + Date.now() + '.wav');
  try {
    fs.mkdirSync(path.dirname(inFile), { recursive: true });
    fs.writeFileSync(inFile, wavBuffer);
    // ★ 异步跑：Python 起一遍要几秒，spawnSync 期间事件循环全冻
    //   （和本文件 runProcess 的注释是同一条教训）。
    const r = await runProc(py, [script, '--input', inFile, '--output', outFile,
      '--syllables', String(syllables), '--mode', mode, '--root', String(rootHz)],
      { timeoutMs: 60000, cwd: path.join(ENGINE_ROOT, 'svc') });
    if (r.code !== 0 || !fs.existsSync(outFile)) {
      return { reason: '旋律模板失败：' + String(r.stderr || r.stdout || '未知').slice(0, 200) };
    }
    const buf = fs.readFileSync(outFile);
    return { buffer: buf, ext: 'wav' };
  } catch (e) {
    return { reason: '旋律模板异常：' + (e?.message ?? e) };
  } finally {
    try { fs.unlinkSync(inFile); } catch {}
    try { fs.unlinkSync(outFile); } catch {}
  }
}
