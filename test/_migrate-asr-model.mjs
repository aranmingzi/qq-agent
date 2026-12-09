// 一次性迁移：把 audio.asr.model 从 qwen3-omni-flash 换成 qwen3-asr-flash，
// 并给 video 段落地 transcript 默认值。
import fs from 'node:fs';
const P = 'data/config.json';
const c = JSON.parse(fs.readFileSync(P, 'utf8'));
c.audio = c.audio || {};
c.audio.asr = c.audio.asr || {};
const before = c.audio.asr.model;
c.audio.asr.model = 'qwen3-asr-flash';
c.audio.asr.language = c.audio.asr.language || 'zh';
c.audio.asr.enableItn = c.audio.asr.enableItn !== false;
c.video = c.video || {};
c.video.transcript = {
  enabled: true, chunkSec: 75, concurrency: 3, maxDurationSec: 1800,
  maxChunks: 40, minSpeechCharsPerMin: 15, keepAudio: false,
  ...(c.video.transcript || {})
};
fs.writeFileSync(P, JSON.stringify(c, null, 2) + '\n', 'utf8');
console.log('asr.model:', before, '→', c.audio.asr.model);
console.log('video.transcript:', JSON.stringify(c.video.transcript));
