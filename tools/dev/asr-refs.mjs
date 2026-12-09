// 给候选参考音频批量转写（DashScope qwen3-asr-flash），产出 refs 元数据。
// 用法：node tools/dev/asr-refs.mjs hutao 12
import fs from 'node:fs';
import path from 'node:path';
import { transcribeSpeech } from '../../src/qwen-audio.js';

const key = process.argv[2] || 'hutao';
const limit = Number(process.argv[3] || 12);
const scoresFile = process.argv[4] || `C:/QQAgent/cache/${key}-scores.json`;
const wavDir = process.argv[5] || `C:/QQAgent/_dl/${key}/wav`;

const rows = JSON.parse(fs.readFileSync(scoresFile, 'utf8'));
// 过滤掉极短的（<3.5s 参考音频太短容易不稳），按分数取 top N
const pick = rows.filter((r) => r.dur >= 3.5 && r.dur <= 10).slice(0, limit);
const outFile = `C:/QQAgent/cache/${key}-asr.json`;
const done = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : [];
const seen = new Set(done.map((d) => d.file));

for (const r of pick) {
  if (seen.has(r.file)) continue;
  const p = path.join(wavDir, r.file);
  const buf = fs.readFileSync(p);
  try {
    const text = await transcribeSpeech({ buffer: buf, format: 'wav' });
    const clean = String(text).replace(/[「」""]/g, '').trim();
    const bad = /[？?]{2,}/.test(clean) || clean.length < 4 || clean.length > 80;
    done.push({ ...r, text: clean, ok: !bad });
    fs.writeFileSync(outFile, JSON.stringify(done, null, 1));
    console.log(`[${bad ? 'x' : 'ok'}] ${r.file} ${r.dur}s → ${clean}`);
  } catch (e) {
    console.log(`[err] ${r.file}: ${String(e.message).slice(0, 120)}`);
  }
}
console.log(`\n共 ${done.length} 条，文件 ${outFile}`);
