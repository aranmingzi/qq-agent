#!/usr/bin/env node
/**
 * 批量扒谱：把曲库里的音频变成 songs/melodies/<标题>.json（DiffSinger「按谱唱」吃的旋律）。
 *
 * 为什么需要它：旋律库不是自动长的。翻唱链路可以现场从原曲扒谱（src/melody-auto.js），
 * 但「按谱唱」用的是 songs/melodies/ 下的成品谱；重装/换机器后这个目录会是空的，
 * 而手写一条 melody_extract.py 命令（--src/--separate/--auto-window/--report/--no-index）
 * 每次都要查参数。这个脚本把「扫目录 → 缺哪首补哪首」固化成一条命令。
 *
 *   node tools/melody-import.mjs                       只扫 songs/raw（默认曲库）
 *   node tools/melody-import.mjs --src "D:\Music\流行" 额外扫一个目录（--src 可重复）
 *   node tools/melody-import.mjs --copy                顺便把源音频拷进 songs/raw
 *   node tools/melody-import.mjs --force               已有谱也重扒
 *   node tools/melody-import.mjs --dur 24 --start 0    扒哪一段（默认 auto-window 自动挑）
 *   node tools/melody-import.mjs --dry                 只列计划，不真跑
 *
 * 依赖：diffsinger-env（或 rvc/py310）里的 python + diffsinger-hutao/melody_extract.py。
 * 单曲耗时（CPU）：分离 Demucs 约 1~3 分钟 + 音高跟踪约 10~30 秒。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGV = process.argv.slice(2);
const has = (f) => ARGV.includes(f);
const argsOf = (n) => ARGV.reduce((acc, cur, i) => (cur === n && ARGV[i + 1] ? [...acc, ARGV[i + 1]] : acc), []);
const argOf = (n, d) => { const i = ARGV.indexOf(n); return i >= 0 && ARGV[i + 1] ? ARGV[i + 1] : d; };

const FORCE = has('--force');
const COPY = has('--copy');
const DRY = has('--dry');
const DUR = String(argOf('--dur', '24'));
const START = String(argOf('--start', '0'));
const RAW = path.join(ROOT, 'songs', 'raw');
const MEL = path.join(ROOT, 'songs', 'melodies');
const ENGINE = path.join(ROOT, 'diffsinger-hutao');
const EXTRACT = path.join(ENGINE, 'melody_extract.py');
const REPORT_DIR = path.join(ROOT, '_scratch');
const AUDIO_RE = /\.(wav|flac|mp3|m4a|ogg|aif|aiff)$/i;

const say = (s = '') => process.stdout.write(s + '\n');

function pickPython() {
  const cands = [
    path.join(ROOT, 'diffsinger-env', 'Scripts', 'python.exe'),
    path.join(ROOT, 'rvc', 'py310', 'python.exe'),
  ];
  return cands.find((p) => fs.existsSync(p)) || '';
}

function listAudio(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && AUDIO_RE.test(e.name))
      .map((e) => path.join(dir, e.name));
  } catch { return []; }
}

function main() {
  const py = pickPython();
  if (!py) { say('x 找不到 python（diffsinger-env/Scripts 或 rvc/py310）'); process.exit(2); }
  if (!fs.existsSync(EXTRACT)) { say('x 找不到 ' + EXTRACT); process.exit(2); }
  fs.mkdirSync(MEL, { recursive: true });
  fs.mkdirSync(REPORT_DIR, { recursive: true });

  const srcDirs = [RAW, ...argsOf('--src')];
  const files = [...new Set(srcDirs.flatMap((d) => listAudio(d)))];
  if (!files.length) { say('· 没有可扒的音频（把歌放进 ' + RAW + '，或 --src 指一个目录）'); return; }

  const plan = [];
  for (const f of files) {
    const title = path.basename(f).replace(AUDIO_RE, '');
    const out = path.join(MEL, title + '.json');
    const skip = !FORCE && fs.existsSync(out);
    plan.push({ src: f, title, out, skip, reason: skip ? '已存在' : '' });
  }
  say('== 扒谱计划 ==');
  for (const p of plan) say((p.skip ? '· 跳过 ' : '+ 待扒 ') + p.title + (p.skip ? '（' + p.out + '）' : ''));
  if (DRY) { say('（--dry：未执行）'); return; }

  const done = [];
  const failed = [];
  for (const p of plan) {
    if (p.skip) continue;
    if (COPY) {
      const dst = path.join(RAW, path.basename(p.src));
      if (path.resolve(dst) !== path.resolve(p.src) && !fs.existsSync(dst)) {
        fs.copyFileSync(p.src, dst);
        say('  + 拷入曲库 ' + dst);
      }
    }
    const report = path.join(REPORT_DIR, 'melody-' + p.title.replace(/[\\/:*?"<>|]/g, '_') + '.json');
    const args = [
      '-X', 'utf8', EXTRACT,
      '--src', p.src === path.join(RAW, path.basename(p.src)) && COPY ? path.join(RAW, path.basename(p.src)) : p.src,
      '--separate',
      '--name', 'mel-' + p.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 24),
      '--title', p.title,
      '--dur', DUR,
      '--start', START,
      '--auto-window',
      '--out', p.out,
      '--report', report,
      '--no-index',
    ];
    say('');
    say('… 扒谱：' + p.title + '（' + path.basename(p.src) + '）');
    const t0 = Date.now();
    const r = spawnSync(py, args, { cwd: ENGINE, encoding: 'utf8', timeout: 20 * 60 * 1000, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' } });
    const sec = Math.round((Date.now() - t0) / 1000);
    const ok = r.status === 0 && fs.existsSync(p.out);
    if (ok) {
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync(p.out, 'utf8')); } catch { /* 旧格式 */ }
      const notes = Array.isArray(meta.notes) ? meta.notes.length : (Array.isArray(meta.melody) ? meta.melody.length : '?');
      done.push({ title: p.title, notes, out: p.out, sec });
      say('  ✓ ' + p.title + ' → ' + notes + ' 个音，' + sec + 's');
    } else {
      failed.push({ title: p.title, status: r.status, err: String(r.stderr || r.stdout || '').slice(-400) });
      say('  x ' + p.title + ' 失败（status=' + r.status + '）');
      if (r.stderr) say('    ' + String(r.stderr).trim().split('\n').slice(-4).join('\n    '));
    }
  }
  say('');
  say(JSON.stringify({ ok: failed.length === 0, done, failed, melodies: fs.readdirSync(MEL).filter((f) => f.endsWith('.json')).length }, null, 2));
}

main();
