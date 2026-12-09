#!/usr/bin/env node
/**
 * 生成更新签名密钥对（Ed25519）。
 *
 * 产物：
 *   私钥 → dsh-work/update-key.private.pem   （构建机专属，绝不进 STAGE / 仓库）
 *   公钥 → src/update-pubkey.js              （编译进程序，载荷自校验用它验签）
 *
 * 用法：
 *   node tools/gen-update-key.mjs
 *   node tools/gen-update-key.mjs --force    已存在时强制重新生成（旧签名全部作废）
 *
 * ⚠️ 纪律：
 *   · 私钥丢了 = 再也不能签发新清单，只能换新公钥重发一次全量安装包。
 *   · 私钥泄密 = 校验形同虚设。dsh-work/ 已在 .gitignore 里，别手贱复制到别处。
 *   · 本脚本幂等：私钥已存在且未加 --force 时只打印路径，不覆盖。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRIV = path.join(ROOT, 'dsh-work', 'update-key.private.pem');
const PUB = path.join(ROOT, 'src', 'update-pubkey.js');
const FORCE = process.argv.includes('--force');

if (fs.existsSync(PRIV) && !FORCE) {
  console.log('私钥已存在：' + PRIV);
  console.log('如需重发密钥（旧签名作废）加 --force。');
  process.exit(0);
}

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

fs.mkdirSync(path.dirname(PRIV), { recursive: true });
fs.writeFileSync(PRIV, privateKey.export({ type: 'pkcs8', format: 'pem' }), 'utf8');

const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
const pubSrc = [
  '// 自动生成（tools/gen-update-key.mjs），勿手改。',
  '// 与 dsh-work/update-key.private.pem 配对：私钥签名、这里验签。',
  '// 换钥 = 重跑 tools/gen-update-key.mjs --force，并重发一次全量安装包。',
  'export const UPDATE_PUBKEY_PEM = ' + JSON.stringify(pubPem) + ';',
  '',
].join('\n');
fs.writeFileSync(PUB, pubSrc, 'utf8');

console.log('私钥（构建机，绝不进包）：' + PRIV);
console.log('公钥（编译进程序）：      ' + PUB);
console.log('指纹（公钥前 16 字节 hex，便于人眼核对）：');
console.log('  ' + publicKey.export({ type: 'spki', format: 'der' }).toString('hex').slice(0, 32));
