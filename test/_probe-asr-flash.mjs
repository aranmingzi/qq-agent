import fs from 'node:fs';
import path from 'node:path';
import { ytdlpDownload } from '../src/link-audio.js';
import { resolveFfmpeg, runProc } from '../src/media-tools.js';
import { qwenAsrConfig, audioDataUri } from '../src/qwen-audio.js';

const url = process.argv[2];
const dir = path.join(process.cwd(), 'data', 'video', 'asr');
fs.mkdirSync(dir, { recursive: true });
const ff = resolveFfmpeg();
const cfg = qwenAsrConfig();
const stem = 'diag3-' + Date.now();
const dl = await ytdlpDownload(url, { dir, stem, format: 'worstaudio/worst' });
console.log('音轨:', dl.file, (fs.statSync(dl.file).size / 1024).toFixed(0) + 'KB');

// 探测总时长
const probe = await runProc(resolveFfmpeg(), ['-hide_banner', '-i', dl.file], { timeoutMs: 30000 });
const m = String(probe.stderr || '').match(/Duration: (\d+):(\d+):(\d+\.\d+)/);
const total = m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0;
console.log('总时长:', total.toFixed(1) + 's');

async function call(label, body, file) {
  const t0 = Date.now();
  const r = await fetch(cfg.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180000)
  });
  const j = await r.json().catch(() => ({}));
  const text = String(j?.choices?.[0]?.message?.content ?? '');
  const kind = typeof j?.choices?.[0]?.message?.content;
  console.log(`\n[${label}] file=${file} HTTP ${r.status} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (j?.error) console.log('  error:', JSON.stringify(j.error).slice(0, 300));
  console.log('  usage:', JSON.stringify(j?.usage || {}).slice(0, 200));
  console.log('  type:', kind, '| len:', text.length);
  console.log('  text:', text.slice(0, 400));
  return text;
}

function mkBody(dataUri, extra = {}, model = 'qwen3-asr-flash') {
  return {
    model,
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUri, format: 'mp3' } }] }],
    stream: false,
    ...extra
  };
}

// 1) 整条（136s）一次喂
{
  const out = path.join(dir, `${stem}-full.mp3`);
  await runProc(ff, ['-y', '-hide_banner', '-v', 'error', '-i', dl.file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', out]);
  const size = fs.statSync(out).size;
  await call('整条 136s + asr_options', mkBody(audioDataUri(fs.readFileSync(out), 'mp3'), { asr_options: { language: 'zh', enable_itn: true } }), (size / 1024).toFixed(0) + 'KB');
  fs.unlinkSync(out);
}

// 2) 75 秒片 + asr_options
{
  const out = path.join(dir, `${stem}-75.mp3`);
  await runProc(ff, ['-y', '-hide_banner', '-v', 'error', '-ss', '75', '-t', '61', '-i', dl.file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', out]);
  await call('片 @75s + asr_options', mkBody(audioDataUri(fs.readFileSync(out), 'mp3'), { asr_options: { language: 'zh', enable_itn: true } }), (fs.statSync(out).size / 1024).toFixed(0) + 'KB');
  fs.unlinkSync(out);
}

// 3) 6 分钟超长（切一段来试上限）
{
  const out = path.join(dir, `${stem}-long.mp3`);
  await runProc(ff, ['-y', '-hide_banner', '-v', 'error', '-ss', '0', '-t', '120', '-i', dl.file, '-vn', '-ac', '1', '-ar', '8000', '-b:a', '12k', out]);
  const size = fs.statSync(out).size;
  await call('120s 低码率 12k', mkBody(audioDataUri(fs.readFileSync(out), 'mp3')), (size / 1024).toFixed(0) + 'KB');
  fs.unlinkSync(out);
}

fs.unlinkSync(dl.file);
