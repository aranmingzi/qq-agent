import fs from 'node:fs';
import path from 'node:path';
import { ytdlpDownload } from '../src/link-audio.js';
import { resolveFfmpeg, runProc } from '../src/media-tools.js';
import { qwenAsrConfig, audioDataUri } from '../src/qwen-audio.js';

const dir = path.join(process.cwd(), 'data', 'video', 'asr');
fs.mkdirSync(dir, { recursive: true });
const cfg = qwenAsrConfig();
const stem = 'diag4-' + Date.now();
const dl = await ytdlpDownload(process.argv[2], { dir, stem, format: 'worstaudio/worst' });
const out = path.join(dir, `${stem}.mp3`);
await runProc(resolveFfmpeg(), ['-y', '-hide_banner', '-v', 'error', '-ss', '0', '-t', '60', '-i', dl.file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', out]);
const uri = audioDataUri(fs.readFileSync(out), 'mp3');

const cases = {
  'A 只音频': { model: 'qwen3-asr-flash', messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: uri, format: 'mp3' } }] }], stream: false },
  'B 音频+文字指令': { model: 'qwen3-asr-flash', messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: uri, format: 'mp3' } }, { type: 'text', text: '把这段语音逐字转成中文文字，只输出文字本身；听不清的地方用「？」代替，不要编造。' }] }], stream: false },
  'C 音频+asr_options': { model: 'qwen3-asr-flash', messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: uri, format: 'mp3' } }] }], asr_options: { language: 'zh', enable_itn: false }, stream: false },
  'D max_tokens 2000': { model: 'qwen3-asr-flash', messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: uri, format: 'mp3' } }] }], max_tokens: 2000, stream: false }
};

for (const [label, body] of Object.entries(cases)) {
  const t0 = Date.now();
  const r = await fetch(cfg.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.apiKey },
    body: JSON.stringify(body), signal: AbortSignal.timeout(120000)
  });
  const j = await r.json().catch(() => ({}));
  const txt = String(j?.choices?.[0]?.message?.content ?? '');
  console.log(`\n[${label}] HTTP ${r.status} ${((Date.now() - t0) / 1000).toFixed(1)}s len=${txt.length} type=${typeof j?.choices?.[0]?.message?.content}`);
  if (j?.error) console.log('  err:', JSON.stringify(j.error).slice(0, 200));
  console.log('  ', txt.slice(0, 300));
}

fs.unlinkSync(out); fs.unlinkSync(dl.file);
