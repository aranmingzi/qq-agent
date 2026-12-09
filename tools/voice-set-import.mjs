#!/usr/bin/env node
// 语音集（训练集）导入器：把 .7z/.zip/目录 里的「音频 + .lab 标注」装成 QQagent 的 voice-set
// 用法：
//   node tools/voice-set-import.mjs "D:/Downloads/流萤.7z" --voice liuying --name 流萤
//   node tools/voice-set-import.mjs <dir> --voice liuying --name 流萤 --dry
// 产出：<ENGINE_ROOT>/voice-sets/<key>/{raw/,refs/,dataset.json}
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const ENGINE_ROOT = process.env.QQAGENT_ENGINE_ROOT || ROOT;
const VS_ROOT = path.join(ENGINE_ROOT, 'voice-sets');

const AUDIO_EXT = new Set(['.flac', '.wav', '.mp3', '.ogg', '.m4a', '.opus']);
const SEVEN_ZIP = [
  'E:\\SVC Fusion\\7z.exe',
  path.join(ROOT, 'tools', '7z.exe'),
  'C:\\Program Files\\7-Zip\\7z.exe',
];
const FFMPEG = [
  'E:\\SVC Fusion\\ffmpeg.exe',
  path.join(ROOT, 'tools', 'ffmpeg.exe'),
];

function firstExisting(list) {
  for (const p of list) { try { if (fs.existsSync(p)) return p; } catch {} }
  return '';
}
function log(...a) { console.log(...a); }
function fail(msg, extra) {
  console.log(JSON.stringify({ ok: false, error: msg, ...(extra || {}) }));
  process.exit(2);
}

// ── FLAC / WAV 头部解析（不依赖 ffprobe，1150 个文件秒级） ────────────────
function flacInfo(buf) {
  if (buf.length < 42 || buf.toString('ascii', 0, 4) !== 'fLaC') return null;
  let off = 4;
  while (off + 4 <= buf.length) {
    const hdr = buf[off];
    const type = hdr & 0x7f;
    const last = (hdr & 0x80) !== 0;
    const len = buf.readUIntBE(off + 1, 3);
    if (type === 0 && len >= 34) {
      const q = off + 4 + 10;
      if (q + 8 > buf.length) return null;
      const b = buf.subarray(q, q + 8);
      const sr = (b[0] << 12) | (b[1] << 4) | (b[2] >> 4);
      const ch = ((b[2] >> 1) & 0x07) + 1;
      const bps = (((b[2] & 0x01) << 4) | (b[3] >> 4)) + 1;
      const total = ((b[3] & 0x0f) * 4294967296) + b.readUInt32BE(4);
      if (!sr) return null;
      return { sr, ch, bps, dur: total / sr };
    }
    off += 4 + len;
    if (last) break;
  }
  return null;
}
// 统一入口：一眼看头就分流。flac 只读前 64KB 就够；wav 的 peak/rms 要全量扫，
// 但 wav 包一般 1000 条上下、单条几百 KB，整读一遍也就几秒。
function headInfo(file) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(65536);
  let n = 0;
  try { n = fs.readSync(fd, buf, 0, 65536, 0); } finally { fs.closeSync(fd); }
  const head = buf.subarray(0, n);
  if (head.toString('ascii', 0, 4) === 'fLaC') return flacInfo(head);
  if (head.toString('ascii', 0, 4) === 'RIFF') {
    const w = wavInfo(file);
    return w ? { sr: w.sr, ch: w.ch, bps: w.bits, dur: w.dur, peak: w.peak, rms: w.rms } : null;
  }
  return null;
}

function wavInfo(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12, fmt = null, dataOff = -1, dataLen = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { ch: buf.readUInt16LE(off + 10), sr: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
    if (id === 'data') { dataOff = off + 8; dataLen = Math.min(size, buf.length - dataOff); break; }
    off += 8 + size + (size & 1);
  }
  if (!fmt || dataOff < 0 || fmt.bits !== 16) return null;
  let peak = 0, sum = 0, n = 0;
  const end = dataOff + dataLen;
  for (let i = dataOff; i + 1 < end; i += 2) {
    const v = buf.readInt16LE(i) / 32768;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sum += v * v; n++;
  }
  return { ...fmt, dur: (dataLen / 2) / fmt.ch / fmt.sr, peak: +peak.toFixed(4), rms: +Math.sqrt(sum / Math.max(1, n)).toFixed(4) };
}

// ── 解压 ────────────────────────────────────────────────────────────────
function sevenZip() {
  const p = firstExisting(SEVEN_ZIP);
  if (!p) fail('找不到 7z.exe（放一个到 tools/7z.exe 或设 --7z）');
  return p;
}
// 7z 完整性预检：读 signature header 里的 nextHeaderOffset/nextHeaderSize 反推总长。
// 下载中断的包 7z 只报「Unexpected end of archive」，不给缺多少；这里直接算出来。
function check7zIntegrity(file) {
  let fd;
  try {
    const size = fs.statSync(file).size;
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(32);
    fs.readSync(fd, head, 0, 32, 0);
    if (head.toString('hex', 0, 6) !== '377abcaf271c') return { ok: false, reason: '不是 7z 文件' };
    const nextOffset = Number(head.readBigUInt64LE(12));
    const nextSize = Number(head.readBigUInt64LE(20));
    const expected = 32 + nextOffset + nextSize;
    if (!Number.isFinite(expected) || expected <= 32) return { ok: false, reason: '7z 头部损坏' };
    if (size >= expected) return { ok: true, size, expected };
    return {
      ok: false,
      truncated: true,
      size,
      expected,
      missing: expected - size,
      percent: +((size / expected) * 100).toFixed(1),
    };
  } catch (e) {
    return { ok: false, reason: String(e && e.message || e) };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function extract(archive, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const exe = sevenZip();
  const r = spawnSync(exe, ['x', archive, '-o' + dest, '-y', '-bso0', '-bsp0'], { encoding: 'utf8', windowsHide: true });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  if (r.status !== 0 || /Unexpected end of archive|Cannot open the file/i.test(out)) {
    return { ok: false, out: out.split('\n').slice(-4).join(' | ') };
  }
  return { ok: true, out };
}
function walk(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc); else acc.push(p);
  }
  return acc;
}

// ── 主流程 ──────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const args = { refs: 8, minRef: 3, maxRef: 9.5, force: false, dry: false, keep: true, name: '', voice: '' };
const srcs = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--voice') args.voice = argv[++i];
  else if (a === '--name') args.name = argv[++i];
  else if (a === '--refs') args.refs = +argv[++i];
  else if (a === '--root') args.root = argv[++i];
  else if (a === '--force') args.force = true;
  else if (a === '--dry') args.dry = true;
  else if (a === '--no-raw') args.keep = false;
  else srcs.push(a);
}
if (!srcs.length) fail('缺少输入：.7z/.zip 或已解压目录');
if (!args.voice) fail('缺少 --voice <key>（如 liuying / robin / nahida）');
const VSROOT = args.root ? path.resolve(args.root) : VS_ROOT;
const key = args.voice;
const name = args.name || key;
const destDir = path.join(VSROOT, key);
if (fs.existsSync(path.join(destDir, 'dataset.json')) && !args.force && !args.dry) {
  fail('已存在数据集（加 --force 覆盖）', { dir: destDir });
}

// 1) 取源
let workDir;
const tmpDirs = [];
let sourceLabel = '';
const src = srcs[0];
const ext = path.extname(src).toLowerCase();
if (fs.existsSync(src) && fs.statSync(src).isDirectory()) {
  workDir = src; sourceLabel = src;
} else if (ext === '.7z' || ext === '.zip') {
  if (ext === '.7z') {
    const chk = check7zIntegrity(src);
    if (!chk.ok && chk.truncated) {
      fail('压缩包没下完整，尾部 header 缺失 —— 这个包无法解压，必须重新下载', {
        archive: src,
        haveBytes: chk.size,
        needBytes: chk.expected,
        missingBytes: chk.missing,
        percent: chk.percent + '%',
      });
    }
  }
  const tmp = path.join(os.tmpdir(), 'vs-' + key + '-' + Date.now());
  tmpDirs.push(tmp);
  const ex = extract(src, tmp);
  if (!ex.ok) fail('解压失败（压缩包可能没下完整）', { archive: src, sevenZip: ex.out });
  workDir = tmp; sourceLabel = src;
} else {
  fail('不支持的输入：' + src);
}

// 2) 收集音频 + 标注
const files = walk(workDir);
const audio = files.filter((f) => AUDIO_EXT.has(path.extname(f).toLowerCase()));
if (!audio.length) fail('包里没有音频文件', { workDir });
const byBase = new Map();
for (const f of audio) {
  const b = path.join(path.dirname(f), path.basename(f, path.extname(f)));
  byBase.set(b, f);
}
const labMap = new Map();
for (const f of files) {
  if (path.extname(f).toLowerCase() === '.lab') labMap.set(path.join(path.dirname(f), path.basename(f, '.lab')), f);
}

const items = [];
let totalDur = 0, noLab = 0, emptyLab = 0, badHead = 0;
const srDist = {};
for (const [base, f] of byBase) {
  let info = null;
  try { info = headInfo(f); } catch { info = null; }
  if (!info) { badHead++; continue; }
  let lab = '';
  const lp = labMap.get(base);
  if (!lp) noLab++;
  else {
    lab = fs.readFileSync(lp, 'utf8').replace(/^\uFEFF/, '').replace(/\s+/g, ' ').trim();
    if (!lab) emptyLab++;
  }
  totalDur += info.dur;
  srDist[info.sr] = (srDist[info.sr] || 0) + 1;
  items.push({
    id: path.basename(base),
    file: f,
    size: fs.statSync(f).size,
    dur: +info.dur.toFixed(2),
    sr: info.sr,
    ch: info.ch,
    lab,
  });
}
if (!items.length) fail('音频全部无法解析（不是 flac/wav？）', { badHead });

// 3) 挑参考音频：时长合适 + 码率高（干净的长句），转 44.1k 单声道
const refsDir = path.join(destDir, 'refs');
const ffmpeg = firstExisting(FFMPEG);
const candidates = items
  .filter((x) => x.dur >= args.minRef && x.dur <= args.maxRef && x.lab && x.lab.length >= 6)
  .sort((a, b) => (b.size / b.dur) - (a.size / a.dur));

const refs = [];
if (!args.dry && ffmpeg && args.refs > 0) {
  fs.mkdirSync(refsDir, { recursive: true });
  for (const c of candidates) {
    if (refs.length >= args.refs) break;
    const out = path.join(refsDir, 'ref-' + String(refs.length + 1).padStart(2, '0') + '.wav');
    const r = spawnSync(ffmpeg, ['-v', 'error', '-y', '-i', c.file, '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', out], { windowsHide: true });
    if (r.status !== 0 || !fs.existsSync(out)) continue;
    const wi = wavInfo(out);
    if (!wi) { fs.unlinkSync(out); continue; }
    if (wi.peak > 0.995 || wi.rms < 0.012 || wi.dur < args.minRef * 0.9) { fs.unlinkSync(out); continue; }
    refs.push({ file: path.relative(destDir, out).replace(/\\/g, '/'), dur: +wi.dur.toFixed(2), peak: wi.peak, rms: wi.rms, text: c.lab, from: c.id });
  }
}

// 4) 落 raw（保留原始 flac+lab，训练时再转 wav）
if (!args.dry) {
  const rawDir = path.join(destDir, 'raw');
  if (args.keep) {
    fs.mkdirSync(rawDir, { recursive: true });
    for (const it of items) {
      const dst = path.join(rawDir, path.basename(it.file));
      if (path.resolve(dst) !== path.resolve(it.file)) fs.copyFileSync(it.file, dst);
      it.file = path.relative(destDir, dst).replace(/\\/g, '/');
    }
    // lab 一起搬
    for (const [base, lp] of labMap) {
      const dst = path.join(rawDir, path.basename(lp));
      if (path.resolve(dst) !== path.resolve(lp)) fs.copyFileSync(lp, dst);
    }
  }
}

// 5) manifest
const minutes = +(totalDur / 60).toFixed(1);
const manifest = {
  key, name,
  source: sourceLabel,
  builtAt: new Date().toISOString(),
  clips: items.length,
  minutes,
  srDist,
  labs: { total: labMap.size, missing: noLab, empty: emptyLab },
  refs,
  engines: {
    rvc: { minMinutes: 10, ok: minutes >= 10, note: minutes >= 10 ? '够训 RVC（官方建议 ≥10 分钟）' : '不足 10 分钟，RVC 训练效果差' },
    gptSovits: { ok: minutes >= 1, note: '有 .lab 标注即可微调' },
  },
  items: items.map((x) => ({ id: x.id, file: x.file, dur: x.dur, sr: x.sr, ch: x.ch, lab: x.lab })),
};
if (!args.dry) {
  fs.mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(path.join(destDir, 'dataset.json'), JSON.stringify(manifest, null, 1), 'utf8');
}

for (const t of tmpDirs) { try { fs.rmSync(t, { recursive: true, force: true }); } catch {} }

console.log(JSON.stringify({
  ok: true, key, name, dir: destDir, dry: args.dry,
  clips: items.length, minutes, srDist,
  labs: manifest.labs, refs: refs.length, badHead,
  engines: manifest.engines,
}, null, 1));
