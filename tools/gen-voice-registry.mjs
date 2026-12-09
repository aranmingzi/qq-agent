#!/usr/bin/env node
// 语音注册表生成器：扫 gpt-sovits-models/ → voice-state/gsv-registry.json
//
// 为什么要有它：GSV_VOICES 原先是手写的（8 个 key，部分 ref 指向 <key>/official-refs/），
// 而 2026-11-15 重装后磁盘上的实际布局是
//   gpt-sovits-models/<key>/<版本>/<中文名>/{<名>-e10.ckpt, <名>_e10_sXXX.pth, reference_audios/中文/emotions/*.wav}
// 手写表必然漂移（路径一旦过期，设置页全变红、说话降级成云 TTS）。改成「磁盘扫一遍」：
//   有目录就有音色，删目录就自动消失，中文名/参考文本从文件名里直接取。
//
// 用法：node tools/gen-voice-registry.mjs [--print]
//   产物：voice-state/gsv-registry.json（src/gpt-sovits.js 启动时合并覆盖 GSV_VOICES）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MODELS = path.join(ROOT, 'gpt-sovits-models');
const OUT = path.join(ROOT, 'voice-state', 'gsv-registry.json');

const VERSION_DIRS = ['v4', 'v2ProPlus', 'v2Pro', 'v2', 'v3'];

function walk(dir, depth = 0, acc = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const d of ents) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) { if (depth < 6) walk(p, depth + 1, acc); }
    else acc.push(p);
  }
  return acc;
}

/** 【默认】嘿嘿，毕竟找活人…….wav → { emo: '默认', prompt: '嘿嘿，毕竟找活人……' } */
function parseRefName(file) {
  let base = path.basename(file).replace(/\.wav$/i, '');
  let emo = '';
  const m = base.match(/^【([^】]{1,8})】/);
  if (m) { emo = m[1]; base = base.slice(m[0].length); }
  return { emo: emo || '默认', prompt: base.trim() };
}

/** 相对 ENGINE_ROOT 的写法规整（保留中文）：gpt-sovits-models/... */
function rel(p) {
  return path.relative(ROOT, p).split(path.sep).join('/');
}

function scanKey(keyDir) {
  const key = path.basename(keyDir);
  const out = [];
  for (const ver of VERSION_DIRS) {
    const vdir = path.join(keyDir, ver);
    if (!fs.existsSync(vdir)) continue;
    for (const d of fs.readdirSync(vdir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const packDir = path.join(vdir, d.name);
      // ★ 2026-11-20：包内自带 pack/refs.json 的音色是「手工嵌入」的（流萤整合包 v4：
      //   15 条参考 + 作者四组 top-k/停顿/采样预设 + packLabel）。它的权威定义在
      //   src/gpt-sovits.js 手写表里 —— 扫盘只能看到文件名，看不到作者 A/B 出来的参数，
      //   生成器再写一条同名条目就会在合并时把它整体覆盖（v2ProPlus 生效、参数全丢）。
      if (fs.existsSync(path.join(packDir, 'pack', 'refs.json'))) {
        console.log(`[gen-voice-registry] 跳过 ${path.relative(ROOT, packDir)}（pack/refs.json → 手写表为准）`);
        continue;
      }
      const files = walk(packDir);
      const ckpt = files.find((f) => /\.ckpt$/i.test(f));
      const pth = files.find((f) => /\.pth$/i.test(f));
      if (!ckpt || !pth) continue;
      const wavs = files.filter((f) => /\.wav$/i.test(f) && !/【其他】|_.*声音_/.test(path.basename(f)));
      if (!wavs.length) continue;
      const refs = wavs.map((w) => {
        const { emo, prompt } = parseRefName(w);
        const lang = path.basename(path.dirname(w));
        return { emo, lang, wav: rel(w), prompt };
      });
      // 主参考：默认 > 中立 > 第一条
      const main = refs.find((r) => r.emo === '默认') || refs.find((r) => r.emo === '中立') || refs[0];
      const emotions = {};
      for (const r of refs) emotions[r.emo] = { ref: r.wav, prompt: r.prompt };
      out.push({
        key,
        version: ver,
        name: d.name.replace(/_ZH$/i, '').replace(/-.*$/, ''),
        pack: d.name,
        gpt: rel(ckpt),
        sovits: rel(pth),
        ref: main.wav,
        prompt: main.prompt,
        emo: main.emo,
        emotions,
        refCount: refs.length,
        refs,
        lang: main.lang,
      });
    }
  }
  return out;
}

function main() {
  if (!fs.existsSync(MODELS)) {
    console.error('[gen-voice-registry] 没有 gpt-sovits-models 目录：' + MODELS);
    process.exit(1);
  }
  const keys = fs.readdirSync(MODELS, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(MODELS, d.name));
  const list = keys.flatMap(scanKey).sort((a, b) => a.key.localeCompare(b.key));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(list, null, 2) + '\n', 'utf8');
  const byVer = {};
  for (const e of list) byVer[e.version] = (byVer[e.version] || 0) + 1;
  console.log(`[gen-voice-registry] ${list.length} 个音色 → ${OUT}  ${JSON.stringify(byVer)}`);
  if (process.argv.includes('--print')) {
    for (const e of list) console.log(`  ${e.key.padEnd(12)} ${e.version.padEnd(10)} ${e.name.padEnd(6)} refs=${String(e.refCount).padStart(2)} ${path.basename(e.prompt).slice(0, 0)}主参考=${e.emo}`);
  }
}

main();
