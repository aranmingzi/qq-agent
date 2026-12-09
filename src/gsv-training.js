// GPT-SoVITS 训练面板（webui.py :9874）进程管理。
//
// 为什么单独一个模块，而不是塞进 gpt-sovits.js：
//   gpt-sovits.js 管的是 api_v2.py（:9880，给 QQ Agent 说话/翻唱用，必须常驻、必须稳）。
//   webui.py 是**给人手动操作**的训练面板，起停随意、随时可能被关掉，
//   生命周期和失败语义完全不同。混在一起会让「服务没起来」的 hint 互相串味
//   （GSV 的 OOM 提示跑到训练页上，用户会以为训练坏了）。
//
// 端口：config.py 里写死的 webui_port_main = 9874。webui.py 的 launch() 不接受
//   argparse，所以这里只读不写，如实把 config.py 里的值报给前端。
//
// 显存：RTX 3050 4GB。webui（加载底模 + BERT + hubert）和 api_v2 同时常驻会
//   把 4GB 吃穿 → 训练开始就 CUDA OOM。status 里带 vramNote 提示先停一个。

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ENGINE_ROOT } from './config.js';

const APP_DIR = path.join(ENGINE_ROOT, 'gpt-sovits-app', 'GPT-SoVITS-v2pro-20250604');
const PY = path.join(APP_DIR, 'runtime', 'python.exe');
const PYW = path.join(APP_DIR, 'runtime', 'pythonw.exe');
const WEBUI = path.join(APP_DIR, 'webui.py');
const CONFIG_PY = path.join(APP_DIR, 'config.py');
const OUT_LOG = path.join(ENGINE_ROOT, 'cache', 'gsv-webui-out.log');
const ERR_LOG = path.join(ENGINE_ROOT, 'cache', 'gsv-webui-err.log');
const PID_FILE = path.join(ENGINE_ROOT, 'voice-state', 'gsv-webui.pid');

// 训练四个阶段（prepare_datasets 下的脚本）—— 前端要按顺序展示，缺一个就训不出东西
const TRAIN_STAGES = [
  { id: 'text', file: 'GPT_SoVITS/prepare_datasets/1-get-text.py', name: '1 文本标注', note: '生成 hubert/文本 目录' },
  { id: 'hubert', file: 'GPT_SoVITS/prepare_datasets/2-get-hubert-wav32k.py', name: '2 特征提取', note: 'hubert + 32k wav' },
  { id: 'semantic', file: 'GPT_SoVITS/prepare_datasets/3-get-semantic.py', name: '3 语义 token', note: 'ssl / semantic' },
];

/** config.py 里的 webui_port_main（读不到就 9874）。 */
export function trainingPort() {
  try {
    const raw = fs.readFileSync(CONFIG_PY, 'utf8');
    const m = raw.match(/^webui_port_main\s*=\s*(\d+)/m);
    if (m) return Number(m[1]);
  } catch { /* 文件没了就回默认 */ }
  return 9874;
}

function tcpProbe(port, timeoutMs = 700) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    try { sock.connect(port, '127.0.0.1'); } catch { finish(false); }
  });
}

/** 底模体检：v2Pro / v2ProPlus 的 s2G+s2D 四件套，缺了训练页一进去就 warn。 */
export function trainingPretrained() {
  const base = path.join(APP_DIR, 'GPT_SoVITS', 'pretrained_models');
  const want = [
    { file: 'v2Pro/s2Gv2Pro.pth', size: 162303657, for: 'v2Pro' },
    { file: 'v2Pro/s2Dv2Pro.pth', size: 126431971, for: 'v2Pro' },
    { file: 'v2Pro/s2Gv2ProPlus.pth', size: 200125741, for: 'v2ProPlus' },
    { file: 'v2Pro/s2Dv2ProPlus.pth', size: 126432639, for: 'v2ProPlus' },
    { file: 'gsv-v4-pretrained/s2Gv4.pth', size: 0, for: 'v4' },
    { file: 's1v3.ckpt', size: 0, for: 'GPT 底模（v2Pro/v2ProPlus/v3/v4 共用）' },
    { file: 'chinese-roberta-wwm-ext-large', size: 0, for: 'BERT' },
    { file: 'chinese-hubert-base', size: 0, for: 'HuBERT' },
  ];
  const items = want.map((w) => {
    const abs = path.join(base, w.file);
    let exists = false;
    let size = 0;
    try {
      const st = fs.statSync(abs);
      exists = st.isDirectory() ? true : st.size > 0;
      size = st.isDirectory() ? 0 : st.size;
    } catch { exists = false; }
    // 体积对不上 = 下载中断的半个文件（curl -C - 断点续传失败就是这个样子）
    const truncated = exists && w.size > 0 && size < w.size * 0.99;
    return { ...w, exists, actualSize: size, truncated };
  });
  const missing = items.filter((i) => !i.exists || i.truncated).map((i) => i.file);
  return { root: base, items, ok: missing.length === 0, missing };
}

/** 训练脚本齐不齐（4 阶段 + 环境）。 */
export function trainingStages() {
  return TRAIN_STAGES.map((s) => ({
    ...s,
    present: fs.existsSync(path.join(APP_DIR, s.file)),
  }));
}

/** 运行中判定：端口在听 = 起来了（webui 加载完才会 bind，这一步足够准）。 */
export async function trainingStatus() {
  const port = trainingPort();
  const listening = await tcpProbe(port);
  let pid = 0;
  try { pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim()) || 0; } catch { pid = 0; }
  let pidAlive = false;
  if (pid) {
    try { process.kill(pid, 0); pidAlive = true; } catch { pidAlive = false; }
  }
  const pretrained = trainingPretrained();
  const stages = trainingStages();
  const notes = [];
  if (!pretrained.ok) notes.push('底模不全：' + pretrained.missing.join('、') + '（训练会直接报 CUDA 相关错误，实际是权重缺失）');
  if (stages.some((s) => !s.present)) notes.push('训练脚本不全：' + stages.filter((s) => !s.present).map((s) => s.file).join('、'));
  if (!fs.existsSync(PYW)) notes.push('缺 runtime/pythonw.exe');
  notes.push('4GB 显存：训练和 api_v2(:9880) 同时常驻会 OOM，训练前先在「角色本音」里停掉推理服务。');
  return {
    ok: true,
    appDir: APP_DIR,
    port,
    url: `http://127.0.0.1:${port}`,
    running: listening,
    listening,
    pid: pid || null,
    pidAlive,
    pretrained,
    stages,
    notes,
    logs: { out: OUT_LOG, err: ERR_LOG },
  };
}

function isPortBusy(port) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (v) => { if (!done) { done = true; try { sock.destroy(); } catch { /* */ } resolve(v); } };
    sock.setTimeout(600);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    try { sock.connect(port, '127.0.0.1'); } catch { finish(false); }
  });
}

/**
 * 起 webui.py（:9874）。
 * ★ 用 pythonw.exe + detached，不用 WMI/cmd：
 *   实测 WMI + cmd.exe 起的进程会继承调用方控制台，父 shell 一退就收到
 *   CTRL_CLOSE_EVENT，日志尾部出现 ^C、端口立刻掉。pythonw 没有控制台，不受影响。
 */
export async function startTraining({ log = null, waitMs = 120000 } = {}) {
  const port = trainingPort();
  if (await isPortBusy(port)) return { ok: true, already: true, port, url: `http://127.0.0.1:${port}` };
  if (!fs.existsSync(PYW)) return { ok: false, reason: '缺少 runtime/pythonw.exe：' + PYW };
  if (!fs.existsSync(WEBUI)) return { ok: false, reason: '缺少 webui.py：' + WEBUI };

  // 底模不全就别起了 —— webui 能启动（Gradio 页照样出），但一进训练就报
  // 一堆看不出根因的错，比直接说「底模没下」浪费时间得多。
  const pre = trainingPretrained();
  if (!pre.ok) {
    return {
      ok: false,
      reason: '训练底模不全，先补：' + pre.missing.join('、'),
      pretrained: pre,
      downloadHint: 'https://modelscope.cn/models/AI-ModelScope/GPT-SoVITS/resolve/master/v2Pro/<文件名>',
    };
  }

  fs.mkdirSync(path.dirname(OUT_LOG), { recursive: true });
  const outFd = fs.openSync(OUT_LOG, 'a');
  const errFd = fs.openSync(ERR_LOG, 'a');
  let child;
  try {
    child = spawn(PYW, ['-X', 'utf8', 'webui.py'], {
      cwd: APP_DIR,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
      env: {
        ...process.env,
        // 中文路径 + gbk 控制台会让训练页的 set_* 接口直接 400，utf-8 是硬要求
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
        PYTHONUTF8: '1',
        GRADIO_ANALYTICS_ENABLED: 'False',
        PYTORCH_CUDA_ALLOC_CONF: 'max_split_size_mb:128,garbage_collection_threshold:0.8',
        no_proxy: 'localhost, 127.0.0.1, ::1',
      },
    });
  } catch (error) {
    return { ok: false, reason: 'spawn 失败：' + String(error?.message ?? error) };
  }
  child.on('error', (e) => log?.(`[训练] spawn 报错：${String(e?.message ?? e)}`));
  child.unref();
  try {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    fs.writeFileSync(PID_FILE, String(child.pid || ''), 'utf8');
  } catch { /* ignore */ }
  log?.(`[训练] 已起 webui.py pid=${child.pid}（127.0.0.1:${port}），冷启动约 20~40s`);

  const deadline = Date.now() + Math.max(5000, waitMs);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isPortBusy(port)) {
      log?.(`[训练] webui 就绪 http://127.0.0.1:${port}`);
      return { ok: true, started: true, pid: child.pid, port, url: `http://127.0.0.1:${port}` };
    }
  }
  return {
    ok: false,
    starting: true,
    pid: child.pid,
    port,
    reason: `等了 ${Math.round(waitMs / 1000)}s 端口 ${port} 还没监听 —— 首次要加载 BERT/hubert/底模，慢一点正常，再等等或看 err 日志`,
    logs: { out: OUT_LOG, err: ERR_LOG },
  };
}

/** 停 webui.py：pid 文件 + 命令行双保险（webui 可能被换过 pid）。 */
export async function stopTraining({ log = null } = {}) {
  let killed = 0;
  try {
    const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim()) || 0;
    if (pid) {
      try { process.kill(pid, 'SIGTERM'); killed += 1; } catch { /* 已退出 */ }
    }
  } catch { /* 没有 pid 文件 */ }
  // 兜底：按命令行扫（pid 文件可能过期，或用户手动起过一次）
  try {
    const { execFileSync } = await import('node:child_process');
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='pythonw.exe' OR Name='python.exe'\" | Where-Object { $_.CommandLine -like '*webui.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; exit 0",
    ], { windowsHide: true, timeout: 20000 });
  } catch { /* 没进程/powershell 不可用都不影响结论 */ }
  try { fs.rmSync(PID_FILE, { force: true }); } catch { /* ignore */ }
  const stillUp = await isPortBusy(trainingPort());
  log?.(`[训练] 停止 webui（killed=${killed}, 端口仍在=${stillUp}）`);
  return { ok: !stillUp, stopped: !stillUp, port: trainingPort() };
}
