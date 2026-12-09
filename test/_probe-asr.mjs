import fs from 'node:fs';
import path from 'node:path';
import { ytdlpDownload } from '../src/link-audio.js';
import { resolveFfmpeg, runProc } from '../src/media-tools.js';
import { transcribeSpeech, qwenAsrInfo } from '../src/qwen-audio.js';

const url = process.argv[2];
const dir = path.join(process.cwd(), 'data', 'video', 'asr');
fs.mkdirSync(dir, { recursive: true });
const ff = resolveFfmpeg();
console.log('ASR:', JSON.stringify(qwenAsrInfo()));

const t0 = Date.now();
const dl = await ytdlpDownload(url, { dir, stem: 'asr-' + Date.now(), log: (m) => console.log('LOG', m), format: 'worstaudio/worst' });
console.log('下载:', dl?.file, fs.existsSync(dl.file) ? fs.statSync(dl.file).size : 'missing', ((Date.now() - t0) / 1000).toFixed(1) + 's');

const mp3 = path.join(dir, 'asr-clean.mp3');
const r = await runProc(ff, ['-y', '-hide_banner', '-v', 'error', '-i', dl.file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', mp3], { timeoutMs: 120000 });
console.log('ffmpeg code:', r.code, r.stderr?.slice(0, 200));
const size = fs.statSync(mp3).size;
console.log('mp3 大小:', (size / 1024).toFixed(0) + 'KB');

const t1 = Date.now();
const text = await transcribeSpeech({ buffer: fs.readFileSync(mp3), format: 'mp3' });
console.log('ASR 耗时:', ((Date.now() - t1) / 1000).toFixed(1) + 's');
console.log('=== 转写 ===\n' + text.slice(0, 1200));
fs.unlinkSync(dl.file);
