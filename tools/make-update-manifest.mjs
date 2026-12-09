#!/usr/bin/env node
/**
 * 生成并签名 update-manifest.json（阶段二：更新清单）。
 *
 * 与载荷清单（tools/make-installer.mjs 里的 payloadManifest）共用同一把 Ed25519 私钥。
 *
 * 产物：
 *   update-manifest.json     —— 清单（version/minVersion/channel/url/size/sha256/publishedAt）
 *   update-manifest.json.sig —— 对清单原文的 Ed25519 签名（base64）
 *
 * 用法：
 *   node tools/make-update-manifest.mjs \
 *     --version 1.2.0 \
 *     --min-version 1.0.0 \
 *     --channel stable \
 *     --url https://github.com/aranmingzi/qq-agent/releases/download/v1.2.0/QQagent-Setup-1.2.0.exe \
 *     --artifact dist-installer/QQagent-Setup-1.2.0.exe \
 *     --out dist-installer
 *
 * 纪律：
 *   · 无私钥 → 拒绝生成（更新清单没有签名等于没有清单，别产出 unsigned 假绿灯）。
 *   · size + sha256 从 artifact 实际文件算出来，不手填 —— 手填会写错，写错了就是假绿灯。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRIV = path.join(ROOT, 'dsh-work', 'update-key.private.pem');

const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const has = (f) => argv.includes(f);

const version = argOf('--version', '');
const minVersion = argOf('--min-version', '');
const channel = argOf('--channel', 'stable');
const url = argOf('--url', '');
const artifact = argOf('--artifact', '');
const outDir = path.resolve(argOf('--out', path.join(ROOT, 'dist-installer')));

function fail(msg) {
  process.stderr.write('\n x ' + msg + '\n');
  process.exit(1);
}

if (!version) fail('缺少 --version');
if (!minVersion) fail('缺少 --min-version');
if (!url) fail('缺少 --url');
if (!artifact || !fs.existsSync(artifact)) fail('缺少或找不到 --artifact：' + artifact);
if (!fs.existsSync(PRIV)) fail('未找到私钥 ' + PRIV + ' —— 先跑 node tools/gen-update-key.mjs');

const size = fs.statSync(artifact).size;
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');

const manifest = {
  schema: 1,
  kind: 'update-manifest',
  version,
  minVersion,
  channel,
  url,
  size,
  sha256,
  publishedAt: new Date().toISOString(),
};

const canonical = JSON.stringify(manifest);
const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), fs.readFileSync(PRIV, 'utf8'));

fs.mkdirSync(outDir, { recursive: true });
const manifestPath = path.join(outDir, 'update-manifest.json');
const sigPath = path.join(outDir, 'update-manifest.json.sig');
fs.writeFileSync(manifestPath, canonical + '\n', 'utf8');
fs.writeFileSync(sigPath, sig.toString('base64') + '\n', 'utf8');

console.log('  + update-manifest.json（' + version + ' · ' + channel + ' · ' + (size / 1048576).toFixed(1) + ' MB）');
console.log('  + update-manifest.json.sig');
console.log('  sha256=' + sha256);
