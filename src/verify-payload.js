/**
 * 载荷完整性校验（Ed25519 + SHA256 清单）。
 *
 * 校验对象：安装后的程序根目录里的 payload-manifest.json + payload-manifest.json.sig。
 * 清单由构建机 tools/make-installer.mjs 生成、用 dsh-work/update-key.private.pem 签名，
 * 公钥编译在本项目的 src/update-pubkey.js（与私钥配对）。
 *
 * 纪律（照抄项目口头禅）：
 *   · 无清单 / 无签名 / 验签失败 = 明确报 bad，绝不静默当成"通过"。假绿灯比没灯更贵。
 *   · 逐文件 SHA256 核对是 O(载荷大小) 的全量操作，启动时只抽样，一键取证时才全量。
 *   · 校验函数只读不写；报什么、漏报什么都由返回值说清楚，别抛异常吞问题。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { UPDATE_PUBKEY_PEM } from './update-pubkey.js';

const MANIFEST_FILE = 'payload-manifest.json';
const MANIFEST_SIG_FILE = 'payload-manifest.json.sig';

/**
 * @param {string} rootDir 程序根目录（安装后的 app 目录）
 * @param {{maxFiles?: number, pubkeyPem?: string}} [opts]
 *   opts.pubkeyPem 只给测试用（离线机器上没有构建机私钥，用临时密钥对跑通全部分支）；
 *   生产路径一律不传，验签只用编译进程序的 UPDATE_PUBKEY_PEM。
 * @returns {Promise<object>} 校验结果，永远 resolve（不 throw）。
 *   { ok: boolean, signed: boolean, reason?: string,
 *     total?: number, checked?: number, mismatched?: string[],
 *     missingManifest?: boolean, missingSig?: boolean, signatureBad?: boolean }
 */
export async function verifyPayload(rootDir, opts = {}) {
  const maxFiles = opts.maxFiles ?? 20000;
  const pubkeyPem = opts.pubkeyPem || UPDATE_PUBKEY_PEM;
  const manifestPath = path.join(rootDir, MANIFEST_FILE);
  const sigPath = path.join(rootDir, MANIFEST_SIG_FILE);

  const result = {
    ok: false,
    signed: false,
    total: 0,
    checked: 0,
    mismatched: [],
  };

  if (!fs.existsSync(manifestPath)) {
    result.reason = '缺少 ' + MANIFEST_FILE + '（未签名的构建，或载荷被改动）';
    result.missingManifest = true;
    return result;
  }
  if (!fs.existsSync(sigPath)) {
    result.reason = '缺少 ' + MANIFEST_SIG_FILE + '（清单无签名）';
    result.missingSig = true;
    return result;
  }

  // 读清单原文：去尾换行（构建端写入时带一个 \n，验签必须针对同一份原文）。
  const canonical = fs.readFileSync(manifestPath, 'utf8').replace(/\r?\n$/, '');
  const sig = Buffer.from(fs.readFileSync(sigPath, 'utf8').replace(/\r?\n$/, ''), 'base64');

  let manifest;
  try {
    manifest = JSON.parse(canonical);
  } catch (e) {
    result.reason = MANIFEST_FILE + ' 不是合法 JSON：' + e.message;
    return result;
  }

  // 1) 验签（对清单原文，不是重新 stringify —— 保证两端 byte 一致）。
  try {
    const okSig = crypto.verify(
      null,
      Buffer.from(canonical, 'utf8'),
      pubkeyPem,
      sig
    );
    if (!okSig) {
      result.reason = '清单签名校验失败（公钥不匹配或清单被篡改）';
      result.signatureBad = true;
      return result;
    }
  } catch (e) {
    result.reason = '验签过程异常：' + e.message;
    return result;
  }
  result.signed = true;

  // 2) 逐文件 SHA256 核对。
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  if (files.length > maxFiles) {
    result.reason = '清单文件数 ' + files.length + ' 超过上限 ' + maxFiles;
    return result;
  }
  result.total = files.length;
  // 把清单里登记过的路径回给调用方 —— verifyCritical 要能区分
  // 「文件被改了」和「清单里压根没这个文件」这两种情况（后者也是事故，不是绿灯）。
  result.paths = files.map((f) => String(f.path || '')).filter(Boolean);

  for (const f of files) {
    const abs = path.join(rootDir, f.path);
    if (!fs.existsSync(abs)) {
      result.mismatched.push(f.path + '（缺失）');
      continue;
    }
    const actual = sha256File(abs);
    result.checked += 1;
    if (actual !== f.sha256) {
      result.mismatched.push(f.path);
    }
  }

  result.ok = result.mismatched.length === 0;
  if (!result.ok) {
    result.reason = result.mismatched.length + ' 个文件哈希不一致（疑似被篡改）';
  }
  return result;
}

/**
 * 只校验清单里最关键的几个文件（启动路径 + 校验器自身），供启动抽样用。
 * 关键文件被改 = 直接判坏；不在清单 / 清单坏了，也按坏处理，不静默。
 *
 * opts.prefix（2026-11-03，版本化安装）：
 *   清单里的路径是**相对安装根**的（runtime/…、versions/<v>/app/…），而关键文件的
 *   实际位置在 versions/<v>/app/ 里面。所以校验根是安装根、比对路径要带上版本前缀。
 *   不传 prefix 时行为与便携/开发树完全一致（前缀为空串）。
 */
export async function verifyCritical(rootDir, opts = {}) {
  const critical = [
    'electron/main.js',
    'src/app.js',
    'src/boot-rollback.js',
    'src/verify-payload.js',
    'src/update-pubkey.js',
  ];
  const prefix = String(opts.prefix || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const r = await verifyPayload(rootDir, opts);
  if (!r.signed) {
    return { ok: false, signed: false, reason: r.reason };
  }
  const bad = [];
  const absent = [];
  for (const p of critical) {
    const want = prefix + p;
    // ① 清单里必须登记过它 —— 没登记 = 这个文件根本不在校验范围内，
    //    以前这里直接放过（假绿灯：校验器说"没被改"，其实它压根没看）。
    const listed = (r.paths || []).includes(want);
    if (!listed) {
      absent.push(want);
      continue;
    }
    // ② 登记过就要比对结果里没有它。
    const hit = (r.mismatched || []).some((m) => m === want || m.startsWith(want + '（'));
    if (hit) bad.push(p);
  }
  const problems = [];
  if (absent.length) problems.push('清单里没有关键文件（构建漏收或清单被换）：' + absent.join(', '));
  if (bad.length) problems.push('关键文件被篡改：' + bad.join(', '));
  return {
    ok: problems.length === 0,
    signed: true,
    reason: problems.length ? problems.join('；') : undefined,
    bad: bad,
    absent: absent,
  };
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

// 命令行自检：node src/verify-payload.js <rootDir>
const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const rootDir = path.resolve(process.argv[2] || '.');
  verifyPayload(rootDir).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  });
}
