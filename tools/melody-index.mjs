#!/usr/bin/env node
// 重建 songs/melodies/index.json —— 让索引文件与目录里实际存在的谱面对齐。
//
// 为什么还要它
// ------------
// `src/song-router.js` 的 `listMelodyNames()` 早就改成「以目录为准、index.json 只当补充」，
// 所以 index.json 脱节不再影响点歌。但它是给人看的清单 + 别处脚本可能照着它挑歌，
// 长期停在 2026-10-18 那两条（反方向的钟 / 我的悲伤是水做的）会误导人。
//
// 用法：
//   node tools/melody-index.mjs            # 重写 index.json
//   node tools/melody-index.mjs --dry      # 只打印，不写
//
// 注意：ffmpeg 4.2.1 写不进 songs/ 之类的目录是另一回事（见 HANDOVER 第八节），
// 这里是 Node 直接 fs.writeFileSync，没有那个限制。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMelodyNames, melodyMeta } from '../src/song-router.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DIR = path.join(ROOT, 'songs', 'melodies');
const IDX = path.join(DIR, 'index.json');

const dry = process.argv.includes('--dry');
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const midiToName = (m) => NOTE_NAMES[((Math.round(m) % 12) + 12) % 12] + (Math.floor(Math.round(m) / 12) - 1);

const out = {};
let n = 0;
for (const name of listMelodyNames()) {
  const meta = melodyMeta(name);
  if (!meta || !meta.noteCount) {
    console.warn(`  跳过 ${name}（读不出音符）`);
    continue;
  }
  out[name] = {
    note_count: meta.noteCount,
    total_sec: meta.seconds,
    range: `${midiToName(meta.minMidi)}~${midiToName(meta.maxMidi)}`,
    median_midi: meta.medianMidi,
    bpm: meta.bpm || null,
    key: meta.keyName || '',
    scale: meta.scale || '',
    built_at: new Date().toISOString().slice(0, 19),
  };
  n += 1;
  console.log(`  ${name.padEnd(18)} ${String(meta.noteCount).padStart(4)} 音 ${String(meta.seconds).padStart(6)}s  ${out[name].range.padEnd(9)} ${meta.keyName} ${meta.scale} ${meta.bpm}BPM`);
}

if (dry) {
  console.log(`\n[dry] 将写入 ${n} 条到 ${IDX}`);
} else {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(IDX, JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(`\n✅ 写入 ${n} 条 → ${IDX}（${fs.statSync(IDX).size} 字节）`);
}
