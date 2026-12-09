// Seed-VC 零样本音色转换客户端（**只用于唱歌**：翻唱 / 哼唱换音色）
//
// 服务：seed-vc/seedvc_service.py（127.0.0.1:3213）
// 原理：source 提供发音内容+旋律，target（角色参考干声）提供音色，
//       f0_condition=true 保留 source 的旋律音高，用目标音色重合成。
//
// ★ 为什么它是零样本：本机没有、也不打算给每个角色训 RVC/SVC 模型。
//   GPT-SoVITS 语音包里每人都带 reference_audios（【默认】/【中立】/…），
//   直接当 target 就够用 —— 装一个新角色 = 解压一个包，不用训练。
//
// ★★ 4GB 显存铁律：Seed-VC 和 GPT-SoVITS(9880) 不能同时占卡（实测同卡并存必互杀，
//   TTS 进程会以 0xC0000005 / 0xC000013A 硬崩，没有 traceback）。
//   所以 /convert 默认带 handover=1：服务自己停 TTS → 一次性子进程转换 → 立刻回包
//   → 后台把 TTS 拉回来。响应头会告诉我们这次让位发生了什么：
//     X-TTS-Handover: stopped|down      X-TTS-Restart: pending|up|start-timeout
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ENGINE_ROOT } from './config.js';

const API = 'http://127.0.0.1:3213';

const SEEDVC_PID = path.join(ENGINE_ROOT, 'voice-state', 'seedvc.pid');
const SEEDVC_PY = path.join(ENGINE_ROOT, 'seed-vc-app', 'venv', 'Scripts', 'python.exe');
const SEEDVC_SVC = path.join(ENGINE_ROOT, 'seed-vc', 'seedvc_service.py');

// 进程内串行队列：服务是单任务的（BUSY 标志），并发进来只会互相 429。
let vcQueue = Promise.resolve();

export async function seedVcHealth(timeoutMs = 5000) {
  try {
    const res = await fetch(`${API}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, ...(await res.json()) };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

/**
 * 确保 Seed-VC 常驻服务在跑（给它 40 秒冷启时间）。
 *
 * ★ 为什么要这个：唱歌链路里 Seed-VC 是「唯一的换声引擎」（RVC/DDSP 本机没有权重）。
 *   以前只有设置页的「启动」按钮会拉起它，群友第一次点歌就必然失败一次。
 *   现在转换前自己拉一次，用户不用先跑去点按钮。
 *
 * ★ 起法和 app.js 的 startSeedVcService 一致（detached + windowsHide + 日志重定向），
 *   但这里不带 --no-preload 之外的额外参数，保证两边起出来的服务行为相同。
 */
export async function ensureSeedVcService({ log = null, waitMs = 40000 } = {}) {
  const pre = await seedVcHealth(4000);
  if (pre.ok) return { ok: true, already: true, ...pre };
  // ★ 先把引擎脚本自举一遍再判存在性：补丁载荷（versions/<v>/app）里带着 seed-vc/*.py，
  //   换机器/重装引擎后 engines/seed-vc 可能是空的 —— 不补这一步就直接报「缺少服务脚本」，
  //   而用户明明装的是完整包。app.js 的 startSeedVcService 也做同一件事。
  try {
    const { ensureEngineScripts } = await import('./engine-bootstrap.js');
    ensureEngineScripts({ log: log || undefined });
  } catch { /* 自举失败就按原样往下判，反正下面会报缺什么 */ }
  if (!fs.existsSync(SEEDVC_PY)) return { ok: false, reason: '缺少 seed-vc-app/venv/Scripts/python.exe' };
  if (!fs.existsSync(SEEDVC_SVC)) return { ok: false, reason: '缺少 seed-vc/seedvc_service.py（引擎脚本自举也没补上）' };
  const logDir = path.join(ENGINE_ROOT, 'cache');
  try {
    fs.mkdirSync(logDir, { recursive: true });
    const outFd = fs.openSync(path.join(logDir, 'seedvc-out.log'), 'a');
    const errFd = fs.openSync(path.join(logDir, 'seedvc-err.log'), 'a');
    const child = spawn(SEEDVC_PY, ['-X', 'utf8', SEEDVC_SVC, '--host', '127.0.0.1', '--port', '3213', '--no-preload'], {
      cwd: path.join(ENGINE_ROOT, 'seed-vc-app'),
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
        TZ: 'Asia/Shanghai',
        HF_ENDPOINT: 'https://hf-mirror.com',
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
        PYTORCH_CUDA_ALLOC_CONF: 'max_split_size_mb:128,garbage_collection_threshold:0.8',
      },
    });
    child.on('error', () => {});
    child.unref();
    try {
      fs.mkdirSync(path.dirname(SEEDVC_PID), { recursive: true });
      fs.writeFileSync(SEEDVC_PID, String(child.pid || ''), 'utf8');
    } catch { /* pid 文件写不进不影响服务本身 */ }
    if (log) log(`[SeedVC] 服务未启动，正在拉起（pid=${child.pid}，冷启约 20~40s）`);
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      const h = await seedVcHealth(3000);
      if (h.ok) {
        if (log) log('[SeedVC] 服务就绪');
        return { ok: true, started: true, pid: child.pid, ...h };
      }
    }
    return { ok: false, reason: `Seed-VC 启动超时（${Math.round(waitMs / 1000)}s），看 cache/seedvc-err.log`, pid: child.pid };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
}

/** 切目标音色：传一个 wav 路径，服务把它记成"下次转换用谁的音色"（持久化到 voice-state）。 */
export async function seedVcSetTarget(wavPath, timeoutMs = 15000) {
  if (!wavPath) return { ok: false, reason: '没有给参考音频路径' };
  try {
    const res = await fetch(`${API}/target`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wav: wavPath }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, status: res.status, ...j };
    return { ok: true, ...j };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

export async function seedVcTarget(timeoutMs = 5000) {
  try {
    const res = await fetch(`${API}/target`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : { ok: false, status: res.status };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

/**
 * 用 Seed-VC 把一段音频换成目标音色（默认音色见服务端 voice-state/vc-target.json）。
 * @param {Buffer} audio 源音频（wav 字节）
 * @param {{ref?:string, diffusionSteps?:number, f0Condition?:boolean, pitchShift?:number,
 *          handover?:boolean, timeoutMs?:number}} opts
 * @returns {Promise<{buffer, ext, seconds, costMs, handover, ttsRestart}>}
 *   ttsRestart: 'up' 表示 TTS 已经自己回来了；'pending' 表示还在后台冷启（约 30s），
 *   调用方如果要立刻说话，得先 gsvHealth() 轮询，别直接 /tts —— 会 502。
 */
export async function seedVcConvert(audio, {
  ref = '', diffusionSteps = 20, f0Condition = true, pitchShift = 0,
  handover = true, timeoutMs = 900000, queueWaitMs = 600000, log = null,
} = {}) {
  const q = new URLSearchParams({
    diffusion_steps: String(diffusionSteps),
    f0_condition: String(f0Condition),
    pitch_shift: String(pitchShift),
  });
  if (ref) q.set('ref', ref);
  if (handover) q.set('handover', '1');

  // 服务一次只能转一条（进程内 BUSY 标志），两个群友同时点歌必撞 429。
  // 所以两层排队：本进程串行（vcQueue）+ 跨进程等服务的 BUSY 落下去（waitIdle）。
  const run = vcQueue.then(() => doConvert(), () => doConvert());
  vcQueue = run.then(() => {}, () => {});
  return run;

  async function doConvert() {
    const t0 = Date.now();
    const post = () => fetch(`${API}/convert?${q.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: audio,
      signal: AbortSignal.timeout(timeoutMs),
    });

    await waitVcIdle({ timeoutMs: queueWaitMs, log });
    let res = await post();
    // 排队窗口里被别人插队的兜底：BUSY 就继续等，别把 429 甩给上层。
    for (let i = 0; i < 40 && res.status === 429; i += 1) {
      if (log) log('[SeedVC] 服务正忙，排队等它空出来…');
      await new Promise((r) => setTimeout(r, 3000));
      await waitVcIdle({ timeoutMs: queueWaitMs, log });
      res = await post();
    }
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`Seed-VC 转换失败 ${res.status}: ${String(msg).slice(0, 150)}`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length) throw new Error('Seed-VC 返回空音频');
    return {
      buffer,
      ext: 'wav',
      seconds: Math.round((buffer.length - 44) / 44100 / 2 * 10) / 10,
      costMs: Date.now() - t0,
      handover: res.headers.get('X-TTS-Handover') || '',
      ttsRestart: res.headers.get('X-TTS-Restart') || '',
      vcMs: Number(res.headers.get('X-VC-Ms') || 0) || 0,
    };
  }
}

/** 等 Seed-VC 的 BUSY 落下去（健康检查里带 busy 字段）。超时也放行，让 /convert 自己抛错。 */
async function waitVcIdle({ timeoutMs = 600000, log = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  let waited = false;
  while (Date.now() < deadline) {
    const h = await seedVcHealth(4000);
    if (h.ok && !h.busy) {
      if (waited && log) log('[SeedVC] 队列轮到了');
      return true;
    }
    if (h.ok && h.busy && !waited) { waited = true; if (log) log('[SeedVC] 前面还有任务在跑，排队中…'); }
    await new Promise((r) => setTimeout(r, 2500));
  }
  return false;
}

/** 便捷：把本地 wav 文件路径换成目标音色。 */
export async function seedVcConvertFile(filePath, opts = {}) {
  const audio = fs.readFileSync(filePath);
  return seedVcConvert(audio, opts);
}

/**
 * 轮询等 TTS 回来（handover 之后要说话时用）。返回 true=已就绪。
 * 注意：TTS 冷启约 30~40s（bert 621MB + hubert 180MB + s2Gv 733MB）。
 */
export async function waitGsvBack({ timeoutMs = 120000, intervalMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch('http://127.0.0.1:9880/docs', { signal: AbortSignal.timeout(3000) });
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}
