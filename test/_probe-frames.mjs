import { fetchIntel, buildDigest } from '../src/video-intel.js';
import { transcribeSpeech, qwenAsrInfo } from '../src/qwen-audio.js';
import { ytdlpDownload } from '../src/link-audio.js';
import { resolveFfmpeg, runProc } from '../src/media-tools.js';
import fs from 'node:fs';
import path from 'node:path';

const url = process.argv[2];
const t0 = Date.now();
console.log('ASR info:', JSON.stringify(qwenAsrInfo()).slice(0, 300));

const intel = await fetchIntel(url, { log: (m) => console.log('LOG', m), timeoutMs: 90000, keyframes: true });
console.log('=== 站点:', intel.site, '| 标题:', intel.title, '| 时长:', intel.duration);
console.log('=== 材料:', intel.materials.join(','));
console.log('=== 缺失:', intel.missing.join(' | '));
if (intel.frames) console.log('=== 画面描述:\n', String(intel.frames.text).slice(0, 800));
console.log('=== digest:\n', buildDigest(intel, { maxChars: 4000 }).slice(0, 1200));
console.log('=== 抓取耗时:', ((Date.now() - t0) / 1000).toFixed(1) + 's');
