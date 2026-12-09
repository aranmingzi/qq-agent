// 歌声转换（so-vits-svc 4.1）客户端：把一段人声/整首歌换成训练好的胡桃歌声音色。
//   服务端：svc\svc_service.py（svc\py310 → 复用 rvc\py310 的 Python，默认端口 3212）
//   接入点：tools.js 的 sing_convert 工具（可以从「群友发的语音/文件」或「URL」取音频）
//   模型：svc\models\hutao（主模型 G_32000）/ hutao-alt（备选 G_32800）
//
// 和 RVC 的分工：
//   RVC  = 说话音色（TTS 输出 → 胡桃说话声），每句话都用，要求快（毫秒级）
//   SVC  = 唱歌音色（整首歌 → 胡桃歌声），按需触发，允许慢（10~60 秒）
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getConfig, ENGINE_ROOT } from './config.js';
import { runPowerShell } from './powershell.js';
import { runProc } from './media-tools.js';

const DEFAULT_URL = 'http://127.0.0.1:3212';

/**
 * 原曲翻唱可用的人声分离后端（必须与 route_a.py --separator 的 choices 完全一致）。
 * 前两个是 Meta Demucs v4（separate.py），后两个是 UVR MDX-Net（separate_mdx.py）。
 */
export const SEPARATOR_MODELS = ['htdemucs', 'htdemucs_ft', 'mdx_kim', 'mdx_vocft', 'roformer', 'roformer_deverb'];
export const DEFAULT_SEPARATOR = 'htdemucs';

/** 把任意输入收敛成一个合法的分离后端名；不认识的一律回落默认值（绝不让它传到 Python）。 */
export function normalizeSeparator(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return SEPARATOR_MODELS.includes(v) ? v : DEFAULT_SEPARATOR;
}

/** 是否是 MDX 系后端（走 audio-separator，CPU 跑 ONNX，没有 --demucs-device 概念）。 */
export function isMdxSeparator(value) {
  return normalizeSeparator(value).startsWith('mdx');
}

/** 是否是 RoFormer GPU 后端（走 rvc/py310 CUDA KimMelBandRoformer + 可选 BS-RoFormer 去混响）。 */
export function isRoformerSeparator(value) {
  return normalizeSeparator(value).startsWith('roformer');
}

function detectDefaultModel() {
  try {
    const dir = path.join(ENGINE_ROOT, 'svc', 'models');
    const names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    return names.includes('hutao') ? 'hutao' : (names[0] || 'hutao');
  } catch {
    return 'hutao';
  }
}

/** 数值夹取：非数字/超范围都回到默认值（配置是手写的，写错不能让整条链路崩）。 */
function clampDb(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

/**
 * 可选数值：没配就返回 null（= "没表态，按引擎挑默认"），配了就夹取。
 * 和 clampDb 的区别看 null：后处理那四个旋钮的「不填」和「填 0」语义完全不同
 *（de-electro 填 0 = 关掉；不填 = 老行为 0.68，RVC 路线还得靠它压金属音）。
 */
function optNum(v, lo, hi) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(lo, Math.min(hi, n));
}

export function svcConfig(raw = null) {
  const cfg = getConfig();
  const cur = raw || (cfg.audio && cfg.audio.svc) || {};
  const url = String(cur.url || DEFAULT_URL).replace(/\/+$/, '');
  let port = 3212;
  try { port = Number(new URL(url).port || 3212); } catch { /* 用默认端口 */ }
  return {
    enabled: cur.enabled !== false,
    autoStart: cur.autoStart !== false,
    url,
    port,
    pythonPath: String(cur.pythonPath || '').trim() || path.join(ENGINE_ROOT, 'rvc', 'py310', 'python.exe'),
    scriptPath: String(cur.scriptPath || '').trim() || path.join(ENGINE_ROOT, 'svc', 'svc_service.py'),
    model: String(cur.model || detectDefaultModel()).trim(),
    device: String(cur.device || 'auto').trim(),
    trans: Number.isFinite(Number(cur.trans)) ? Number(cur.trans) : 0,
    // crepe 在部分机器上会跟 onnxruntime/torch 版本打架（"unable to find an engine
    // to execute this computation"），整条 SVC 直接 500；harvest 走 librosa，稳得多，
    // 只是慢一点。默认就用稳的那个。
    f0p: String(cur.f0p || 'harvest').trim(),
    mixInstrumental: cur.mixInstrumental !== false,
    vocalGain: Number.isFinite(Number(cur.vocalGain)) ? Number(cur.vocalGain) : 1.0,
    instGain: Number.isFinite(Number(cur.instGain)) ? Number(cur.instGain) : 1.0,
    // 真唱（DiffSinger）出来的干声要不要再过一遍 RVC 换真人音色。
    // 实测：RVC 走 GPU 约 0.17× 实时（7 秒干声 ~2 秒），平坦度砍半；
    // 效果和 Seed-VC 持平但快 160 倍。服务不可用时引擎侧会自动跳过，不影响唱歌。
    // 唱歌默认**带伴奏**（2026-11-07 群友反馈「唱歌要直接带背景音乐」）：
    //   ①「唱：歌词」走 DiffSinger：带伴奏 = 引擎渲染和弦伴奏；降级链路（TTS→SVC）
    //     由 sing-song.js 的 song-bgm 补一层伴奏库/BGM 混音
    //   ②「翻唱原曲」走 route A：带伴奏 = 混原曲伴奏 + 母带（成品）
    // 想听清唱就在 设置 → 语音 → 唱歌 里打开「干声」。
    singDry: cur.singDry === true,
    coverDry: cur.coverDry === true,
    // 原曲翻唱的人声分离后端（route_a.py --separator）。
    // 唯一真相源之一：cover-song.js 拿它拼命令行，控制台 设置→语音→唱歌转换 写到 audio.svc.separator。
    // 必须白名单校验：route_a 的 argparse 只有一个 choices，写错一个字母就是退出码 2 + 整单失败，
    // 而报错文案是 python 的 usage 提示，群里看着像「引擎挂了」。
    separator: normalizeSeparator(cur.separator),
    // Demucs 位移平均（route_a --sep-shifts / song-bgm --shifts）：1..4，默认 1。
    sepShifts: Math.max(1, Math.min(4, Number(cur.sepShifts) || 1)),
    // 清亮度三旋钮（route_a --mud / --presence / --air）：削浑、抬 4.2k 咬字、加 9.5k 空气。
    // 越界值一律夹住：presence 给 30dB 会把成品变成收音机，air 给 -20 会闷成电话。
    vocalMud: clampDb(cur.vocalMud, -16, 0, -3),
    vocalPresence: clampDb(cur.vocalPresence, 0, 6, 3),
    vocalAir: clampDb(cur.vocalAir, -2, 5, 2),
    // 音域适配（2026-11-12「胡桃高音上不去、发哑」）：源曲音高超过音色模型的稳定上限时，
    // 让 RVC 硬顶只会掉帧+气声，所以先按实测上限自动降调、残余再折八度。
    // topHz=0 表示用 pitch_fit 里的实测默认值（466Hz≈A#4），换模型想调再填数字。
    autoKey: cur.autoKey !== false,
    topHz: Math.max(0, Math.min(1100, Number(cur.topHz) || 0)),
    maxDown: Math.max(0, Math.min(8, Number(cur.maxDown) === undefined ? 4 : Number(cur.maxDown) || 4)),
    medianFilter: Math.max(3, Math.min(15, Number(cur.medianFilter) || 5)),
    // 齿音/嘶声抑制（route_a --deess 0~1）：4.2k presence 与 9.5k air 拉起来以后，
    // s/ɕ 会顶出来，听感就是「沙哑」。0=关。
    deess: Math.max(0, Math.min(1, Number.isFinite(Number(cur.deess)) ? Number(cur.deess) : 0.35)),
    // ── 后处理三件套 + 去亮薄（route_a 的 3a0/3a/3b/3c）─────────────────────
    // ★ 2026-11-16「胡桃唱得难听」：这四个参数以前根本没接线 —— route_a 的默认
    //   0.68 / 3.0 / 8.0 是给 **RVC vocoder** 调的（见 de_electro_stage 的 docstring），
    //   而配置里 coverEngine 已经是 seedvc，于是零样本换声的输出被照旧按 RVC 的
    //   药方处理：de_electro 把音量砍 7.7dB、hf_splice 把 8k 以上从 14% 拉到 37%。
    //   现在四个都给 null 表示「没表态」：由 cover-song.js 按引擎挑默认，
    //   RVC 路线仍是 0.68 / 3.0 / 8.0 / 0，Seed-VC 路线改成 0.30 / 关 / 8.0 / 16。
    deElectro: optNum(cur.deElectro, 0, 1),
    hfAir: optNum(cur.hfAir, -24, 12),
    toneMaxDb: optNum(cur.toneMaxDb, 0, 24),
    deBright: optNum(cur.deBright, 0, 30),
    // 中频回调（route_a 的 3d）：Seed-VC 换声后 1.2–4kHz 天然鼓一个包，
    // 混音段的 presence/air 压不到这里，只能换声后单独一刀（实测 QC 全过）。
    deScoop: optNum(cur.deScoop, 0, 18),
    // 8k 以上「补空气」的封顶/比例（route_a --air-max-db / --air-scale）。
    // 不给就在这里落到 4dB / 0.55：route_a 的 argparse 默认是 18dB，那是给
    // 「9-12k 只剩源 16%」的旧模型用的；hutao_p2 实测按 18dB 拉 = 中位 +8.2dB 假亮。
    airMaxDb: optNum(cur.airMaxDb, 0, 18),
    airScale: optNum(cur.airScale, 0, 2),
    // 母带响度档位（route_a --loudness-i / --loudness-tp）：留档 −14/−1.5，
    // 平台成片 −10.5/−0.3。不填 = 留档档。
    loudnessI: optNum(cur.loudnessI, -24, -8),
    loudnessTp: optNum(cur.loudnessTp, -6, -0.1),
    // 伴奏 65Hz 低频补量（route_a --inst-low，默认 8dB）。母带拉到平台响度后
    // 40–80Hz 占比会顶到 band_40_80 的 1.8× 门限，这一刀是配平用的。
    instLow: optNum(cur.instLow, 0, 12),
    // 字头柔化（route_a --attack-soft 0..1）：削掉「每个字重新起手」的尖峰。
    // B站成品人声字头 5.9dB/10ms、我们 RVC 干声 8.9 → 听成"字是一个个拼的"。
    // 0.6 实测削到 6.8，持续段不动；不填 = 0.6（cover-song.js 里兜底）。
    attackSoft: optNum(cur.attackSoft, 0, 1),
    // 人声空间（route_a --vox-space 0..1）：短反射 + 轻微立体声展开。
    // B站成品人声 相关0.86 / 宽度0.27，我们干声 0.91 / 0.22 → 字间轮廓太清楚。
    // 0.6 实测字头硬度 8.1→7.6、质心翻面 6.6→5.7；不填 = 0.6（cover-song.js 兜底）。
    voxSpace: optNum(cur.voxSpace, 0, 1),
    // 自动配平轮数（route_a --autotune）：质检不过门限时，按实测值改旋钮、只重跑后处理。
    // 0=关（老行为，一套常量硬套所有歌）；默认 2 —— 出片时通常 1 轮就 12/12，
    // 只有「低频顶穿」这类才需要第 2 轮。不填 = 2，不是 0。
    autotune: optNum(cur.autotune, 0, 5) ?? 2,
    // 人声相对伴奏的电平（route_a --vocal-lead）。2026-11-19 实测：B站同类成品
    // 人声与伴奏齐平（+0.3dB），我们旧链路的人声被残差/去电音的整段缩放拖到 −9dB
    // 以下，母带再把底噪一起抬回来 → 听感「不清亮、沙哑、电音」。默认 +1.0dB。
    vocalLead: optNum(cur.vocalLead, -6, 9) ?? 1,
    // 母带中频前倾（route_a --tilt-db）：两首歌都同向偏热 40–80、偏薄 300–800/1–4k，
    // 是母带倾斜不是配器。默认 2.5dB（150Hz −2.5 / 900Hz +2 / 3k +1）。
    tiltDb: optNum(cur.tiltDb, 0, 6) ?? 2.5,
    // 谐波谷降噪（route_a --valley-denoise）：压掉声码器填在谐波缝里的宽带噪声。
    // 实测成品 1–8k 平坦度 0.0078 → 0.0047（B站同类成品 0.0046），质心 2273→2060。
    // 必须排在补空气之前，否则一边加一边削。默认 1.0（RVC 32k 声码器必备）。
    valleyDenoise: optNum(cur.valleyDenoise, 0, 1.5) ?? 1,
    // 5.5kHz 窄带清亮度（route_a --clarity，0~6dB）：不在 QC 的 band_1_4k 里，
    // 用来绕开「presence↑ → autotune 加 de_scoop → 亮度被抵回去」的天花板。
    clarity: optNum(cur.clarity, 0, 6) ?? 0,
    // 噪声底倍数（route_a --valley-floor，0.1~1，默认 0.35）：降噪时每频点被当成
    // 「噪声」的门槛倍数。48k 模型自带底噪更低，0.3 够；调到 1 就几乎不降。
    valleyFloor: optNum(cur.valleyFloor, 0.1, 1) ?? 0.35,
    // RVC 检索强度 / 保护度（cover-song → --index-rate / --protect）。
    // p2 时代的 0.65/0.33 写死在函数默认值里，48k 模型实测 0.70/0.33 更稳。
    coverIndexRate: optNum(cur.coverIndexRate, 0, 1) ?? 0.70,
    coverProtect: optNum(cur.coverProtect, 0, 1) ?? 0.33,
    // 翻唱 RMS 包络混合率（0=100%硬套原唱0.5s包络易抽吸，0.45=兼顾原唱起伏与模型动态）
    coverRmsMix: optNum(cur.coverRmsMix, 0, 1) ?? 0.45,
    // 男声低音区转女声模型自动整八度移调（保伴奏原调）
    autoTranspose: cur.autoTranspose !== false,
    // 逐谐波幅度时间低通（route_a --harm-smooth，单位 ms）：直击「一个个字拼」。
    // 单测 rvc 干声 1–4k 质心帧间翻面 6.30 → 5.14（40ms）/ 4.94（60ms），字头 8.9→6.5；
    // 换 f0 提取对这条指标无效（pyin 8.54 / rmvpe 8.81）。默认 60ms。
    harmSmooth: optNum(cur.harmSmooth, 0, 120) ?? 60,
    harmSmoothDb: optNum(cur.harmSmoothDb, 0, 12) ?? 9,
    // 没有旋律来源时还让不让唱（算法现编）。默认 false：没调就不唱，
    // 免得群里听到「跑调的原创」——那在听众耳朵里就是乱唱。
    allowImprovise: cur.allowImprovise === true,
    // 默认曲目（歌名）：没说唱什么时唱这首。留空=反问对方。
    defaultSong: String(cur.defaultSong || '').trim(),
    // 唱歌换音色引擎：rvc（常驻 RVC 服务）/ ddsp（知更鸟 DDSP-SVC）
    vcEngine: String(cur.vcEngine || 'rvc').trim(),
    // 原曲翻唱换音色引擎：rvc（RVC CLI）/ ddsp（知更鸟 DDSP-SVC）。
    // 之前 cover-song.js 只看 ddspConfig().enabled，改配置里的 coverEngine 完全没效果。
    coverEngine: String(cur.coverEngine || 'rvc').trim(),
    // 唱歌目标音色（RVC 模型名；ddsp 引擎时用 audio.ddsp.model）。
    // 之前只在 config.js 里定义、没有任何消费点。
    voiceModel: String(cur.voiceModel || '').trim(),
    vc: cur.vc !== false,
    vcIndexRate: Number.isFinite(Number(cur.vcIndexRate)) ? Number(cur.vcIndexRate) : 0.8,
    vcProtect: Number.isFinite(Number(cur.vcProtect)) ? Number(cur.vcProtect) : 0.4,
    vcEnhance: Number(cur.vcEnhance) === 1 ? 1 : 0,
    maxSeconds: Math.max(10, Number(cur.maxSeconds) || 240),
    timeoutMs: Math.max(60000, Number(cur.timeoutMs) || 900000),
    startTimeoutMs: Math.max(20000, Number(cur.startTimeoutMs) || 120000),
    logFile: path.join(ENGINE_ROOT, 'svc', 'svc-service.log')
  };
}

let child = null;
let starting = null;
// spawn 失败是异步 'error' 事件：没有监听器时会变成 unhandled error，
// 直接把整个 QQagent 进程带崩（实测：rvc\py310\python.exe 被卸载后就崩在这里）。
let spawnErr = '';

export async function svcHealth(timeoutMs = 2000) {
  const c = svcConfig();
  try {
    const res = await fetch(c.url + '/health', { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function startService(c, log) {
  return new Promise((resolve) => {
    try {
      fs.mkdirSync(path.dirname(c.logFile), { recursive: true });
      const out = fs.openSync(c.logFile, 'a');
      spawnErr = '';
      child = spawn(c.pythonPath, [c.scriptPath, '--model', c.model, '--device', c.device, '--port', String(c.port)], {
        cwd: path.join(ENGINE_ROOT, 'svc'),
        stdio: ['ignore', out, out],
        windowsHide: true
      });
      child.on('exit', () => { child = null; });
      child.on('error', (e) => { spawnErr = String(e?.message ?? e); child = null; });
    } catch (error) {
      return resolve({ ok: false, reason: '唱歌服务启动失败：' + (error?.message ?? error) });
    }
    const deadline = Date.now() + c.startTimeoutMs;
    const tick = async () => {
      if (spawnErr) return resolve({ ok: false, reason: '唱歌服务启动失败：' + spawnErr });
      const h = await svcHealth(1200);
      if (h && h.loaded) return resolve({ ok: true, started: true, health: h });
      if (Date.now() > deadline) {
        return resolve({ ok: false, reason: '唱歌服务启动超时（' + Math.round(c.startTimeoutMs / 1000) + 's），详见 ' + c.logFile });
      }
      setTimeout(tick, 1200);
    };
    if (typeof log === 'function') log('[svc] 正在启动唱歌服务（首次加载模型约 10~20 秒）…');
    setTimeout(tick, 1500);
  });
}

/** 确保唱歌服务在跑（没在跑就拉起来）。 */
export async function ensureSvcService({ log = null, force = false } = {}) {
  const c = svcConfig();
  if (!c.enabled) return { ok: false, reason: '唱歌功能未启用（config.audio.svc.enabled=false）' };
  const h = await svcHealth(1500);
  if (h && h.loaded) return { ok: true, started: false, health: h };
  if (!c.autoStart && !force) return { ok: false, reason: '唱歌服务没在运行，且没开自动启动', health: h };
  if (starting) return starting;
  starting = startService(c, log);
  try {
    return await starting;
  } finally {
    starting = null;
  }
}

// ★ 异步查端口：powershell.exe 起一次 ~1 秒，spawnSync 期间主线程全冻
async function pidOnPort(port) {
  const script =
    '$c=Get-NetTCPConnection -LocalPort ' + port +
    ' -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if($c){$c.OwningProcess}';
  try {
    const r = await runPowerShell(script, { timeout: 15000 });
    const pid = parseInt(String(r.stdout || '').trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

/** 停掉唱歌服务（force=true 时按端口杀，不管谁拉起来的）。 */
export async function stopSvcService({ force = false } = {}) {
  let stopped = false;
  if (child) {
    try { child.kill(); } catch { /* ignore */ }
    child = null;
    stopped = true;
  }
  if (stopped && !force) return true;
  const pid = await pidOnPort(svcConfig().port);
  if (!pid) return stopped;
  try {
    await runProc('taskkill', ['/PID', String(pid), '/T', '/F'], { timeoutMs: 15000 });
    stopped = true;
  } catch { /* ignore */ }
  return stopped;
}

/** 列出 svc\models 里可用的歌声模型。 */
export function listSvcModels() {
  const dir = path.join(ENGINE_ROOT, 'svc', 'models');
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const p = path.join(dir, d.name);
        const g = fs.readdirSync(p).find((f) => f.startsWith('G_') && f.endsWith('.pth'));
        const st = g ? fs.statSync(path.join(p, g)) : null;
        return { name: d.name, file: g || '', sizeMB: st ? Math.round(st.size / 1048576) : 0, mtime: st ? st.mtimeMs : 0 };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

async function postAudio(endpoint, buffer, query, timeoutMs) {
  const res = await fetch(svcConfig().url + endpoint + '?' + query.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: buffer,
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error('唱歌服务返回 HTTP ' + res.status + '：' + String(detail).slice(0, 200));
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return buf;
}

/**
 * 整首歌 → 胡桃歌声（自动分离人声、转换、再与伴奏混音）。
 * @returns {{buffer:Buffer, ext:'wav', costMs:number, model:string}}
 */
export async function singSong(buffer, { trans = null, mix = null, log = null } = {}) {
  const c = svcConfig();
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (!raw.length) throw new Error('音频为空');
  const ready = await ensureSvcService({ log });
  if (!ready.ok) throw new Error(ready.reason || '唱歌服务不可用');
  const q = new URLSearchParams();
  q.set('trans', String(trans === null || trans === undefined ? c.trans : Number(trans)));
  q.set('spk', c.model === 'hutao-alt' ? 'hutao' : c.model);
  q.set('f0p', c.f0p);
  q.set('mix', (mix === null || mix === undefined ? c.mixInstrumental : !!mix) ? '1' : '0');
  q.set('vocalGain', String(c.vocalGain));
  q.set('instGain', String(c.instGain));
  q.set('fmt', 'wav');
  const t0 = Date.now();
  const buf = await postAudio('/sing', raw, q, c.timeoutMs);
  return { buffer: buf, ext: 'wav', costMs: Date.now() - t0, model: c.model };
}

/** 纯干声 → 胡桃歌声（不分离、不混音，快一些）。 */
export async function convertSinging(buffer, { trans = null, log = null } = {}) {
  const c = svcConfig();
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (!raw.length) throw new Error('音频为空');
  const ready = await ensureSvcService({ log });
  if (!ready.ok) throw new Error(ready.reason || '唱歌服务不可用');
  const q = new URLSearchParams();
  q.set('trans', String(trans === null || trans === undefined ? c.trans : Number(trans)));
  q.set('spk', c.model === 'hutao-alt' ? 'hutao' : c.model);
  q.set('f0p', c.f0p);
  q.set('fmt', 'wav');
  const t0 = Date.now();
  const buf = await postAudio('/convert', raw, q, c.timeoutMs);
  return { buffer: buf, ext: 'wav', costMs: Date.now() - t0, model: c.model };
}
