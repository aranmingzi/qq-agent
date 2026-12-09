/**
 * 更新清单（update-manifest.json）的验签与产物核对。
 *
 * 阶段二：项目目前没有自动更新通道，但"签清单 → 客户端验签 → 下载 → 核对哈希"
 * 这条链先备好，等更新通道一上线就能直接用。
 *
 * 清单结构（tools/make-update-manifest.mjs 生成）：
 *   { schema:1, kind:'update-manifest', version, minVersion, channel,
 *     url, size, sha256, publishedAt }
 *
 * 纪律：
 *   · 更新清单**必须**有签名，缺签名/验签失败一律判坏，绝不静默放行。
 *   · 验签针对清单原文（去尾换行），不重新 stringify —— 与载荷清单同一套规矩。
 *   · 下载完产物必须用 checkArtifact 核对 size + sha256，两者缺一不可。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { UPDATE_PUBKEY_PEM } from './update-pubkey.js';

/** 去掉两端换行 / 空白的清单原文（验签用的 canonical 字符串）。 */
function canonical(text) {
  return String(text).replace(/\r?\n$/, '');
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

/**
 * 用编译进程序的公钥验证清单签名。
 * @returns {boolean} 签名是否有效（异常一律 false，不抛）。
 */
export function verifyManifestSignature(manifestText, sigText) {
  try {
    const data = Buffer.from(canonical(manifestText), 'utf8');
    const sig = Buffer.from(canonical(sigText), 'base64');
    return crypto.verify(null, data, UPDATE_PUBKEY_PEM, sig);
  } catch {
    return false;
  }
}

/** 字段级 sanity check：签名对了还不够，字段得是"可执行更新"的样子。 */
export function checkManifestFields(manifest) {
  const problems = [];
  if (manifest?.schema !== 1) problems.push('schema != 1');
  if (manifest?.kind !== 'update-manifest') problems.push('kind != update-manifest');
  if (typeof manifest?.version !== 'string' || !manifest.version) problems.push('version 缺失');
  if (typeof manifest?.minVersion !== 'string' || !manifest.minVersion) problems.push('minVersion 缺失');
  if (typeof manifest?.channel !== 'string' || !manifest.channel) problems.push('channel 缺失');
  if (typeof manifest?.url !== 'string' || !/^https:\/\//.test(manifest.url)) problems.push('url 不是 https');
  if (!/^[0-9a-f]{64}$/.test(String(manifest?.sha256 || ''))) problems.push('sha256 不是 64 位 hex');
  if (!Number.isInteger(manifest?.size) || manifest.size <= 0) problems.push('size 非法');
  if (Number.isNaN(Date.parse(manifest?.publishedAt))) problems.push('publishedAt 非法');
  return problems;
}

/**
 * 验证更新清单（文本 + 签名文本）。
 * @returns {Promise<object>} { ok, signed, reason?, problems?, manifest? }，不抛。
 */
export async function verifyUpdateManifest(manifestText, sigText) {
  const mText = canonical(manifestText);
  const sText = canonical(sigText);
  if (!mText) return { ok: false, signed: false, reason: '清单为空' };
  if (!sText) return { ok: false, signed: false, reason: '签名缺失' };

  let manifest;
  try {
    manifest = JSON.parse(mText);
  } catch (e) {
    return { ok: false, signed: false, reason: '清单不是合法 JSON：' + e.message };
  }

  const okSig = verifyManifestSignature(mText, sText);
  if (!okSig) {
    return { ok: false, signed: false, reason: '清单签名校验失败（公钥不匹配或清单被篡改）', manifest };
  }

  const problems = checkManifestFields(manifest);
  return { ok: problems.length === 0, signed: true, problems, manifest };
}

/**
 * 从文件读取并验证更新清单。
 * @param {string} manifestPath update-manifest.json 路径
 * @param {string} sigPath update-manifest.json.sig 路径
 */
export async function verifyUpdateManifestFiles(manifestPath, sigPath) {
  if (!fs.existsSync(manifestPath)) return { ok: false, signed: false, reason: '缺少清单文件 ' + manifestPath };
  if (!fs.existsSync(sigPath)) return { ok: false, signed: false, reason: '缺少签名文件 ' + sigPath };
  const m = fs.readFileSync(manifestPath, 'utf8');
  const s = fs.readFileSync(sigPath, 'utf8');
  return verifyUpdateManifest(m, s);
}

/**
 * 核对下载产物：size + sha256 都必须与清单一致。
 * @param {string} filePath 已下载的安装包路径
 * @param {object} manifest 已验签通过的清单
 * @returns {{ok:boolean, size?:number, sha256?:string, reason?:string}}
 */
export function checkArtifact(filePath, manifest) {
  try {
    const size = fs.statSync(filePath).size;
    const sha256 = sha256File(filePath);
    const okSize = size === manifest.size;
    const okHash = sha256 === manifest.sha256;
    return {
      ok: okSize && okHash,
      size,
      sha256,
      expectedSize: manifest.size,
      expectedSha256: manifest.sha256,
      reason: okSize && okHash ? undefined : (okSize ? '' : 'size 不一致；') + (okHash ? '' : 'sha256 不一致；'),
    };
  } catch (e) {
    return { ok: false, reason: '核对产物失败：' + e.message };
  }
}
