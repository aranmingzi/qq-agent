import fs from 'node:fs';
import path from 'node:path';
import { ytdlpDownload } from '../src/link-audio.js';
import { resolveFfmpeg, runProc } from '../src/media-tools.js';
import { transcribeSpeech } from '../src/qwen-audio.js';
import { cleanTranscript } from '../src/video-transcript.js';

const url = process.argv[2];
const dir = path.join(process.cwd(), 'data', 'video', 'asr');
fs.mkdirSync(dir, { recursive: true });
const ff = resolveFfmpeg();
const stem = 'diag-' + Date.now();
const dl = await ytdlpDownload(url, { dir, stem, format: 'worstaudio/worst' });

for (const [start, len] of [[0, 75], [75, 61]]) {
  const out = path.join(dir, `${stem}-${start}.mp3`);
  const r = await runProc(ff, ['-y', '-hide_banner', '-v', 'error', '-ss', String(start), '-t', String(len), '-i', dl.file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', out]);
  if (r.code !== 0) { console.log('slice fail', r.stderr); continue; }
  const size = fs.statSync(out).size;
  const raw = await transcribeSpeech({ buffer: fs.readFileSync(out), format: 'mp3' });
  const c = cleanTranscript(raw);
  console.log(`\n=== 片 @${start}s size=${(size / 1024).toFixed(0)}KB rawLen=${raw.length} cleanLen=${c.text.length} dropped=${c.dropped.join(',')}`);
  console.log('RAW 尾部:', JSON.stringify(raw.slice(-160)));
  console.log('CLEAN:', c.text.slice(0, 300));
  fs.unlinkSync(out);
}
fs.unlinkSync(dl.file);
