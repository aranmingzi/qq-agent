// A/B 参考音频对比：每取一条样本前重启 GSV，避开 4GB 卡显存碎片导致的 ONNX OOM。
// 用法：node tools/dev/gsv-ab.mjs            （默认跑全部样本）
//       node tools/dev/gsv-ab.mjs h82 h45    （只跑指定的）
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const BASE = 'http://127.0.0.1:9880';
const E = 'C:/QQAgent/gpt-sovits-models';
const H = 'C:/QQAgent/_dl/hutao/wav';
const TEXT = '今天天气真好呀，要不要一起出去走走？';
const SAMPLES = [
  ['orig', E + '/hutao/v4/胡桃_ZH/reference_audios/中文/emotions/【默认】嘿嘿，毕竟找活人不是我擅长的事嘛，如果让我找的是「边界」另一边的人….wav',
    '嘿嘿，毕竟找活人不是我擅长的事嘛，如果让我找的是「边界」另一边的人…'],
  ['h82', H + '/hutao82.wav', '月相壮丽，想必是个好日子。待我一算。'],
  ['h86', H + '/hutao86.wav', '力量若达到极限，接着考验的便是人心。多亏了你。'],
  ['h93', H + '/hutao93.wav', '嗯？困了吗？那你好好休息，我一个人四处转转哦。'],
  ['h45', H + '/hutao45.wav', '阴阳有序，命运无常。死亡难以预测，却也有它的规矩。'],
  ['h88', H + '/hutao88.wav', '生老病死，天地万象，尽在吾辈。没想到，没想到。'],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function docsOk() {
  try { const r = await fetch(BASE + '/docs', { signal: AbortSignal.timeout(3000) }); return r.ok; } catch { return false; }
}

async function waitReady(maxSec = 90) {
  for (let i = 0; i < maxSec; i += 2) { if (await docsOk()) return true; await sleep(2000); }
  return false;
}

function killGsv() {
  // 只杀 GSV 的 runtime python（命令行里带 api_v2.py），不碰 RVC / Electron
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object { $_.CommandLine -like '*api_v2.py*' } | ForEach-Object { $_.ProcessId }"],
      { encoding: 'utf8' });
    for (const pid of out.split(/\s+/).filter(Boolean)) {
      try { execFileSync('taskkill', ['/F', '/PID', pid], { stdio: 'ignore' }); } catch {}
    }
  } catch {}
}

async function startGsv() {
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'tools/start-gsv.ps1'], { stdio: 'ignore' });
  return waitReady();
}

async function synth(ref, prompt) {
  const q = new URLSearchParams({
    text: TEXT, text_lang: 'zh', ref_audio_path: ref, prompt_lang: 'zh', prompt_text: prompt,
    speed_factor: '1.05', text_split_method: 'cut5', media_type: 'wav',
  });
  const t0 = Date.now();
  const r = await fetch(`${BASE}/tts?${q}`, { signal: AbortSignal.timeout(240000) });
  if (!r.ok) throw new Error((await r.text()).slice(0, 200));
  const buf = Buffer.from(await r.arrayBuffer());
  return { buf, ms: Date.now() - t0 };
}

const only = process.argv.slice(2);
const list = only.length ? SAMPLES.filter(([tag]) => only.includes(tag)) : SAMPLES;

for (const [tag, ref, prompt] of list) {
  const out = `C:/QQAgent/cache/ab-${tag}.wav`;
  if (fs.existsSync(out) && fs.statSync(out).size > 100000) { console.log(`[skip] ${tag} 已存在`); continue; }
  let done = false;
  for (let attempt = 1; attempt <= 3 && !done; attempt++) {
    killGsv();
    await sleep(2500);
    if (!(await startGsv())) { console.log(`[${tag}] GSV 起不来，放弃`); break; }
    await sleep(1500);
    // 权重：服务启动时会按配置加载，这里显式设一次确保是 hutao v4
    for (const [p, f] of [['set_gpt_weights', E + '/hutao/v4/胡桃_ZH/胡桃_ZH-e10.ckpt'],
                          ['set_sovits_weights', E + '/hutao/v4/胡桃_ZH/胡桃_ZH_e10_s860_l32.pth']]) {
      try { await fetch(`${BASE}/${p}?weights_path=${encodeURIComponent(f)}`, { signal: AbortSignal.timeout(120000) }); } catch {}
      await sleep(500);
    }
    try {
      const { buf, ms } = await synth(ref, prompt);
      fs.writeFileSync(out, buf);
      console.log(`[ok a${attempt}] ${tag} ${buf.length}B ${(ms / 1000).toFixed(1)}s`);
      done = true;
    } catch (e) {
      console.log(`[a${attempt} 失败] ${tag}: ${String(e.message).slice(0, 90)}`);
      await sleep(2000);
    }
  }
}
console.log('done');
