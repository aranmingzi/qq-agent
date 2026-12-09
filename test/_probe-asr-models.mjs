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
const stem = 'diag2-' + Date.now();
const dl = await ytdlpDownload(url, { dir, stem, format: 'worstaudio/worst' });

const out = path.join(dir, `${stem}-75.mp3`);
await runProc(ff, ['-y', '-hide_banner', '-v', 'error', '-ss', '75', '-t', '61', '-i', dl.file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', out]);
const buf = fs.readFileSync(out);
const dataUri = audioDataUri(buf, 'mp3');

const MODELS = ['qwen3-asr-flash', 'qwen3-omni-flash', 'paraformer-v2', 'qwen3-asr-flash-2025-07-15'];

for (const model of MODELS) {
  const payload = {
    model,
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUri, format: 'mp3' } }] }],
    stream: false
  };
  const t0 = Date.now();
  try {
    const r = await fetch(cfg.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.apiKey },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60000)
    });
    const body = await r.json().catch(() => ({}));
    const text = String(body?.choices?.[0]?.message?.content ?? '');
    console.log(`\n[${model}] HTTP ${r.status} ${((Date.now() - t0) / 1000).toFixed(1)}s len=${text.length}`);
    if (body?.error) console.log('  error:', JSON.stringify(body.error).slice(0, 220));
    if (text) console.log('  text:', text.slice(0, 260));
    if (body?.usage) console.log('  usage:', JSON.stringify(body.usage));
  } catch (e) {
    console.log(`\n[${model}] 抛错: ${e.message}`);
  }
}
fs.unlinkSync(out);
fs.unlinkSync(dl.file);
