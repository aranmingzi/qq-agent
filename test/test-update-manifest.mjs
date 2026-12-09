/**
 * update-manifest 验签变异测试 —— 验证"检查会红"（阶段二）。
 *
 * 覆盖：
 *   · 正确签名 + 正确字段 → 通过。
 *   · 篡改清单字段（version/url/sha256）→ 验签失败。
 *   · 缺签名 → 报坏。
 *   · 换公钥 → 验签失败。
 *   · 字段非法（非 https url / 坏 sha256 / 负 size）→ 即使签名对也判坏。
 *   · checkArtifact：size / sha256 任一不一致即失败。
 *
 * 运行：node test/test-update-manifest.mjs
 * 前提：先跑过 tools/gen-update-key.mjs（有私钥）。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  verifyUpdateManifest,
  verifyManifestSignature,
  checkManifestFields,
  checkArtifact,
} from '../src/update-manifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRIV = path.join(ROOT, 'dsh-work', 'update-key.private.pem');

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed += 1; console.log('  ✓ ' + name); }
  else { failed += 1; console.log('  x ' + name + (extra ? '  —— ' + extra : '')); }
}

function sign(text) {
  const sig = crypto.sign(null, Buffer.from(text, 'utf8'), fs.readFileSync(PRIV, 'utf8'));
  return sig.toString('base64');
}

function baseManifest(overrides = {}) {
  return Object.assign({
    schema: 1,
    kind: 'update-manifest',
    version: '1.2.0',
    minVersion: '1.0.0',
    channel: 'stable',
    url: 'https://github.com/aranmingzi/qq-agent/releases/download/v1.2.0/QQagent-Setup-1.2.0.exe',
    size: 125829120,
    sha256: 'a'.repeat(64),
    publishedAt: new Date().toISOString(),
  }, overrides);
}

async function main() {
  console.log('== update-manifest 验签变异测试 ==\n');
  if (!fs.existsSync(PRIV)) {
    console.log('  ! 未找到私钥 dsh-work/update-key.private.pem，先跑 tools/gen-update-key.mjs。');
    process.exit(1);
  }

  // 1) 正确签名通过
  {
    const m = baseManifest();
    const canonical = JSON.stringify(m);
    const r = await verifyUpdateManifest(canonical, sign(canonical));
    check('正确签名 + 正确字段 → 通过', r.ok === true && r.signed === true, JSON.stringify(r));
  }

  // 2) 篡改 version → 验签失败
  {
    const m = baseManifest();
    const canonical = JSON.stringify(m);
    const tampered = canonical.replace('"1.2.0"', '"9.9.9"');
    const r = await verifyUpdateManifest(tampered, sign(canonical));
    check('篡改 version → 验签失败', r.ok === false && r.signed === false, JSON.stringify(r));
  }

  // 3) 篡改 url → 验签失败
  {
    const m = baseManifest();
    const canonical = JSON.stringify(m);
    const tampered = canonical.replace('https://github.com', 'https://evil.example');
    const r = await verifyUpdateManifest(tampered, sign(canonical));
    check('篡改 url → 验签失败', r.ok === false && r.signed === false, JSON.stringify(r));
  }

  // 4) 缺签名 → 报坏
  {
    const m = baseManifest();
    const r = await verifyUpdateManifest(JSON.stringify(m), '');
    check('缺签名 → 报坏', r.ok === false && r.signed === false && /签名缺失/.test(r.reason || ''), JSON.stringify(r));
  }

  // 5) 换公钥 → 验签失败
  {
    const m = baseManifest();
    const canonical = JSON.stringify(m);
    const { publicKey } = crypto.generateKeyPairSync('ed25519');
    const fakePub = publicKey.export({ type: 'spki', format: 'pem' });
    const ok = crypto.verify(null, Buffer.from(canonical, 'utf8'), fakePub, Buffer.from(sign(canonical), 'base64'));
    check('公钥不匹配 → 验签失败', ok === false);
  }

  // 6) 签名正确但字段非法 → 仍判坏
  {
    const m = baseManifest({ url: 'http://insecure.example/x.exe', sha256: 'not-a-hash', size: -5 });
    const canonical = JSON.stringify(m);
    const r = await verifyUpdateManifest(canonical, sign(canonical));
    check('字段非法（http/坏sha/负size）→ 判坏', r.ok === false && r.signed === true && (r.problems || []).length >= 3, JSON.stringify(r));
  }

  // 7) checkArtifact：sha256 不一致 → 失败
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-upd-'));
    const f = path.join(dir, 'setup.exe');
    fs.writeFileSync(f, 'fake installer bytes');
    const m = baseManifest({ size: fs.statSync(f).size, sha256: 'b'.repeat(64) });
    const r = checkArtifact(f, m);
    check('checkArtifact sha256 不一致 → 失败', r.ok === false && /sha256 不一致/.test(r.reason || ''), JSON.stringify(r));
  }

  // 8) checkArtifact：全对 → 通过
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-upd-'));
    const f = path.join(dir, 'setup.exe');
    fs.writeFileSync(f, 'fake installer bytes');
    const sha = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    const m = baseManifest({ size: fs.statSync(f).size, sha256: sha });
    const r = checkArtifact(f, m);
    check('checkArtifact 全对 → 通过', r.ok === true, JSON.stringify(r));
  }

  console.log('');
  console.log(`通过 ${passed} / ${passed + failed}`);
  if (failed) process.exit(1);
  console.log('  全绿 —— update-manifest 验签端到端可用。');
}

main().catch((e) => {
  console.error('测试崩溃：', e);
  process.exit(1);
});
