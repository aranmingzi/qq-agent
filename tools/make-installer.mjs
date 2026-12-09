#!/usr/bin/env node
/**
 * QQ Agent 安装包生成器（Windows / NSIS 3.x）
 *
 * 流程：
 *   1) 复用 tools/make-portable.mjs 把工程脱敏 + 裁剪成可分发载荷
 *   2) 安装版专用二次裁剪（去 test/、去 *.bak-*、locales 只留中英、去构建期依赖）
 *   3) 把 node_modules/electron/dist/electron.exe 就地改名成 QQ Agent.exe 并写图标与版本资源
 *   4) 生成 THIRD-PARTY-NOTICES.md 与 README.html
 *   5) 调 makensis 编出 QQagent-Setup-<version>.exe，再打 zip、写 SHA256SUMS.txt
 *
 * 用法：
 *   node tools/make-installer.mjs                 全流程
 *   node tools/make-installer.mjs --skip-zip      不打 zip
 *   node tools/make-installer.mjs --stage-only    只做载荷
 *   node tools/make-installer.mjs --reuse-app     复用上次载荷，只重编安装器
 *   node tools/make-installer.mjs --out D:\tmp\out
 *
 * 外部工具（自动查找 / 自动下载）：
 *   makensis     QQAGENT_MAKENSIS，dsh-work/nsis/makensis.exe，已装 NSIS，或 npm 包 @nsis-u/makensis
 *   rcedit       QQAGENT_RCEDIT，dsh-work/rcedit/package/bin/；缺就跳过品牌化
 *   7-Zip        QQAGENT_7Z，C:\Program Files\7-Zip\7z.exe；缺就不打 zip
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkUserDataRefreshPlan } from './installer/user-data-plan.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGV = process.argv.slice(2);
const has = (f) => ARGV.includes(f);
const argOf = (name, dflt) => {
  const i = ARGV.indexOf(name);
  return i >= 0 && ARGV[i + 1] ? ARGV[i + 1] : dflt;
};

const OUT_DIR = path.resolve(argOf('--out', path.join(ROOT, 'dist-installer')));
// 版本化安装（2026-11-03）：STAGE 不再是"程序目录"，而是**整个安装根**的树：
//   app/runtime/electron/           共享运行时（每版共用一份，219MB）
//   app/versions/<v>/app/           该版本的程序（约 10MB，新增一版只多这一份）
//   app/snowluma/ app/data/         用户数据与协议端（升级必须保留）
//   app/launcher/                   启动器（判据 + 健康检查 + 失败回退）
//   app/current.json app/install.json  指针（安装器最后才写）
const STAGE = path.join(OUT_DIR, 'app');
// FLAT = 便携流水线的临时产物（老的平铺布局），只活到拼装完成，之后删掉。
const FLAT = path.join(OUT_DIR, '.flat');
const WORK = path.join(ROOT, 'dsh-work');
const SKIP_ZIP = has('--skip-zip');
const STAGE_ONLY = has('--stage-only');
const REUSE_APP = has('--reuse-app');
// --with-ai：额外产出「唱歌/语音引擎包」（分卷 7z）。
//
// 为什么不把引擎塞进 Setup.exe：引擎合计 47GB / 16 万文件，其中 3 万多个文件路径长度
// 超过安装器 150 字符的预算（最长的 220 字符），NSIS 用 lzma 全压缩打这个体积既打不动
// （几十小时）也装不动（要几十 GB 临时空间）。所以引擎走"装完再补"的独立包，
// 由 tools/ai-engines.mjs 解到安装版的 versions/<v>/app 下 —— 和 Setup 装出来的目录结构完全一致。
const WITH_AI = has('--with-ai');
const AI_VOLUME = argOf('--ai-volume', '4g');

const APP_NAME = 'QQ Agent';
const APP_EXE = 'QQ Agent.exe';
const PUBLISHER = '白光 (liuyuyu599com-svg)';
const COPYRIGHT = 'MIT License (c) 2026 白光 (liuyuyu599com-svg)';
const MAX_PATH_LEN = 150;
const INSTALL_DIR_HINT = '%LOCALAPPDATA%\\Programs\\QQAgent';

const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = argOf('--version', PKG.version || '1.0.0');

const APP_ID = PKG.appId || 'com.qqagent.desktop';
const VERSION_REL = 'versions/' + VERSION;
const PROGRAM_REL = VERSION_REL + '/app';
const programRoot = () => path.join(STAGE, 'versions', VERSION, 'app');
const programRel = (rel) => PROGRAM_REL + '/' + rel;

/**
 * 从 src/plugin-manifest.js 里抠出 HOST_VERSION 字面量。
 * 版本号在两处：package.json 的 version 与这里的 HOST_VERSION。/api/health 回的是后者，
 * 只改前者 → 装完自报旧号（1.2.1 → 1.2.2 时真踩过）。构建期必须两处都对齐。
 */
function readHostVersion(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) { return ''; }
  const m = text.match(/export\s+const\s+HOST_VERSION\s*=\s*['"]([^'"]+)['"]/);
  return m ? m[1] : '';
}

const SETUP_NAME = 'QQagent-Setup-' + VERSION + '.exe';
const ZIP_NAME = 'QQagent-' + VERSION + '-win.zip';
const SETUP_PATH = path.join(OUT_DIR, SETUP_NAME);
const ZIP_PATH = path.join(OUT_DIR, ZIP_NAME);
const README_OUT = path.join(OUT_DIR, 'README.html');
const NSI_PATH = path.join(ROOT, 'tools', 'installer', 'installer.nsi');
// 唱歌/语音引擎的独立包（--with-ai 时生成）。它是 Setup 的伴生文件，不是 Setup 的一部分。
// 引擎清单与打包逻辑在 tools/ai-engines.mjs（那边 --pack / --apply 成对维护，唯一实现）。
const AI_PACK_GLOB = /^QQagent-AI-.*\.7z(\.\d{3})?$/i;

// 补丁线（2026-11-03）：完整包 120MB 里 96% 是运行时与协议端，改一行 src/ 也得重新压一遍
// 440MB 载荷（实测 5 分钟）。补丁包只装 versions/<v>/app + launcher/，约 10MB、几十秒。
// PATCH_STAGE 是"要覆盖进安装根的子树"，结构与安装根一致，所以 patch.nsi 仍用 File /r。
const PATCH = has('--patch');
const PATCH_STAGE = path.join(OUT_DIR, '.patch');
const PATCH_NAME = 'QQagent-Patch-' + VERSION + '.exe';
const PATCH_PATH = path.join(OUT_DIR, PATCH_NAME);
const PATCH_SUMS_NAME = 'SHA256SUMS-patch.txt';
// 补丁包里**必须**存在的相对路径（相对 .patch）。少一个就是漏装。
const PATCH_NEED = [
  'BUILD-INFO.txt',
  'LICENSE',
  'README.html',
  'THIRD-PARTY-NOTICES.md',
  'payload-manifest.json',
  'payload-manifest.json.sig',
  'launcher/launcher.mjs',
  'launcher/QQAgent.vbs',
  'launcher/install-layout.js',
  PROGRAM_REL + '/package.json',
  PROGRAM_REL + '/electron/main.js',
  PROGRAM_REL + '/src/app.js',
  PROGRAM_REL + '/ui-console/index.html',
];
// 补丁包里**绝不能**出现的路径前缀 —— 出现就说明装配逻辑把整包内容漏进来了。
const PATCH_FORBID = ['runtime/', 'snowluma/', 'data/', 'Uninstall.exe'];

// 载荷签名（Ed25519）。私钥只在构建机 dsh-work/ 里，绝不进 STAGE / 仓库。
const UPDATE_PRIV = path.join(WORK, 'update-key.private.pem');
const MANIFEST_FILE = 'payload-manifest.json';
const MANIFEST_SIG_FILE = 'payload-manifest.json.sig';

const say = (s) => process.stdout.write((s === undefined ? '' : s) + '\n');
const mb = (n) => Math.round(n / 1048576);
const exists = (p) => { try { fs.accessSync(p); return true; } catch (e) { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } };
// 删构建暂存目录会撞上"文件被占用"：真发生过 —— 上一轮冒烟测试留下的 node src/server.js
// 还占着 dist-installer/app 里的句柄，fs.rmSync 直接 EPERM，而 force 只吞"路径不存在"不吞占用。
// 这里退避重试，并在失败时把下一步动作说清楚，别让整次构建以一个裸 EPERM 收场。
const RMF_DELAYS = [0, 250, 750, 2000];
function rmf(p) {
  let lastErr = null;
  for (const d of RMF_DELAYS) {
    if (d) {
      const until = Date.now() + d;
      while (Date.now() < until) { /* 同步退避：构建脚本单线程，先让出句柄 */ }
    }
    try {
      fs.rmSync(p, { recursive: true, force: true });
      return;
    } catch (e) {
      lastErr = e;
      if (e.code !== 'EPERM' && e.code !== 'EBUSY' && e.code !== 'ENOTEMPTY') break;
    }
  }
  const hint = [
    ' 无法清理：' + p,
    ' 原因：' + (lastErr && lastErr.message ? lastErr.message : String(lastErr)),
    ' 最可能是还开着的 QQ Agent 或 node src/server.js 占着这里的文件。',
    ' 排查：Get-Process node | Select-Object Id, Path',
    ' 处理：先关掉实例（或 Stop-Process -Id <pid>），再重跑构建。',
  ].join('\n');
  throw new Error(hint);
}

function walk(dir, fn, rel) {
  rel = rel || '';
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const full = path.join(dir, e.name);
    const r = rel ? rel + '/' + e.name : e.name;
    if (fn(full, r, e) === false) continue;
    if (e.isDirectory()) walk(full, fn, r);
  }
}

function dirStat(dir) {
  let bytes = 0;
  let files = 0;
  let maxRel = 0;
  walk(dir, (full, rel, e) => {
    if (e.isDirectory()) return;
    try { bytes += fs.statSync(full).size; } catch (err) { }
    files += 1;
    if (rel.length > maxRel) maxRel = rel.length;
  });
  return { bytes: bytes, files: files, maxRel: maxRel };
}

/* --------------------------------------------------------------- 外部工具 */

function firstExisting(list) {
  for (const p of list) if (p && exists(p)) return p;
  return '';
}

function download(url, dest, redirects) {
  redirects = redirects || 0;
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'user-agent': 'qqagent-installer-builder' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
        res.resume();
        download(res.headers.location, dest, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode + '：' + url)); return; }
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve(dest)));
      out.on('error', reject);
    }).on('error', reject);
  });
}

function extractTarGz(file, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const tar = firstExisting(['C:\\Windows\\System32\\tar.exe', '/usr/bin/tar', '/bin/tar']);
  if (!tar) throw new Error('系统里找不到 tar，解不开 makensis 压缩包');
  execFileSync(tar, ['-xzf', file, '-C', dest, '--strip-components=1'], { stdio: 'inherit' });
}

async function ensureMakensis() {
  const found = firstExisting([
    process.env.QQAGENT_MAKENSIS,
    path.join(WORK, 'nsis', 'makensis.exe'),
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
  ]);
  if (found) return found;

  const dest = path.join(WORK, 'nsis');
  const tgz = path.join(WORK, 'makensis.tgz');
  const url = 'https://registry.npmjs.org/@nsis-u/makensis/-/makensis-3.3.0.tgz';
  say('· 本机没有 makensis，从 npm registry 取一份：' + url);
  fs.mkdirSync(WORK, { recursive: true });
  await download(url, tgz);
  rmf(dest);
  extractTarGz(tgz, dest);
  rmf(tgz);
  const got = path.join(dest, 'makensis.exe');
  if (!exists(got)) throw new Error('解压后没看到 makensis.exe：' + got);
  return got;
}

async function ensureRcedit() {
  const found = firstExisting([
    process.env.QQAGENT_RCEDIT,
    path.join(WORK, 'rcedit', 'package', 'bin', 'rcedit-x64.exe'),
    path.join(WORK, 'rcedit', 'package', 'bin', 'rcedit.exe'),
  ]);
  if (found) return found;
  say('· 本机没有 rcedit，从 npm registry 取一份（失败就跳过品牌化，不影响出包）');
  try {
    const dest = path.join(WORK, 'rcedit');
    const tgz = path.join(WORK, 'rcedit.tgz');
    await download('https://registry.npmjs.org/rcedit/-/rcedit-5.0.2.tgz', tgz);
    rmf(dest);
    extractTarGz(tgz, dest);
    rmf(tgz);
    return firstExisting([
      path.join(dest, 'package', 'bin', 'rcedit-x64.exe'),
      path.join(dest, 'package', 'bin', 'rcedit.exe'),
    ]);
  } catch (err) {
    say('  ! rcedit 取不到（' + err.message + '），跳过图标与版本资源');
    return '';
  }
}

function sevenZip() {
  return firstExisting([
    process.env.QQAGENT_7Z,
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  ]);
}

/* ------------------------------------------------------------- 载荷：阶段一 */

function runPortable() {
  rmf(FLAT);
  fs.mkdirSync(FLAT, { recursive: true });
  const script = path.join(ROOT, 'tools', 'make-portable.mjs');
  say('== 阶段一：复用便携包流水线（脱敏 + 裁剪 + 泄露自检）==');
  execFileSync(process.execPath, [script, '--out', FLAT], { cwd: ROOT, stdio: 'inherit' });
}

/**
 * 阶段一·五：把便携流水线产出的平铺载荷拆成版本化安装根。
 *
 * 为什么不是"直接让 make-portable 生成版本化布局"：
 * 便携包还要继续给别人用（解压即跑的那种），两条流水线共用一个脱敏实现更安全 ——
 * 脱敏逻辑分叉两份，迟早有一份忘了改（真发生过：--reuse-app 跳过了脱敏）。
 *
 * 拆分规则：
 *   node_modules/electron/dist/**  → runtime/electron/**（每版共用，219MB 只留一份）
 *   其余 node_modules/**          → versions/<v>/app/node_modules/**（每个版本自己带）
 *   src、ui、ui-console、ui-mobile、electron、tools、scripts、skills、assets、docs 与根文件
 *                                 → versions/<v>/app/**（程序本体，约 10MB）
 *   snowluma/ data/ portable.flag   → 安装根（用户数据 + 协议端，升级保留）
 *   launcher/ launcher/install-layout.js ← src/install-layout.js（判据必须脱离版本目录）
 */
/**
 * 把启动器及其判据叶子刷进载荷 launcher/。
 * 判据必须自带一份：它是"版本目录坏了还要能判定并回退"的那把尺子，
 * 不能去 import 版本目录自己的代码（那份正好是坏的时候）。
 */
function refreshLauncher() {
  const launcherDir = path.join(STAGE, 'launcher');
  fs.mkdirSync(launcherDir, { recursive: true });
  for (const f of ['launcher.mjs', 'QQAgent.vbs']) {
    const src = path.join(ROOT, 'launcher', f);
    if (!exists(src)) throw new Error('找不到启动器文件：' + src);
    fs.copyFileSync(src, path.join(launcherDir, f));
  }
  fs.copyFileSync(path.join(ROOT, 'src', 'install-layout.js'), path.join(launcherDir, 'install-layout.js'));
  say('  + launcher/（启动器 2 个文件 + 判据 install-layout.js）');
}

function assembleVersioned() {
  say('');
  say('== 阶段一·五：拼版本化安装根 ==');
  rmf(STAGE);
  const prog = programRoot();
  const rt = path.join(STAGE, 'runtime', 'electron');
  fs.mkdirSync(prog, { recursive: true });
  // 只建 runtime/，不建 runtime/electron —— rename 一个目录到"已经存在的目录"上
  // 在 Windows 上是 EPERM（不是覆盖、也不是空目录就允许），建了就得先删，纯属自找。
  fs.mkdirSync(path.dirname(rt), { recursive: true });

  const moves = [
    ['node_modules/electron/dist', 'runtime/electron'],
  ];
  for (const [from, to] of moves) {
    const src = path.join(FLAT, from);
    if (!exists(src)) throw new Error('载荷里没有 ' + from + '，无法装配运行时');
    fs.renameSync(src, path.join(STAGE, to.split('/').join(path.sep)));
    say('  + ' + from + ' -> ' + to);
  }

  // 程序目录：除 electron/dist、snowluma、data 之外的全部内容
  // LICENSE 必须留在安装根：它是"这套东西是谁给的"的凭据，跟着版本目录走的话
  // 卸载/回滚后凭据就没了，自检也会（正确地）报缺。
  const KEEP_AT_ROOT = new Set(['snowluma', 'data', 'portable.flag', 'LICENSE']);
  let moved = 0;
  for (const ent of fs.readdirSync(FLAT)) {
    if (KEEP_AT_ROOT.has(ent)) continue;
    const src = path.join(FLAT, ent);
    const dst = path.join(prog, ent);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    moved += 1;
  }
  say('  + 程序目录 versions/' + VERSION + '/app：' + moved + ' 项');

  // npm 包壳（node_modules/electron 里除 dist 的部分：path.txt、index.js、install.js…）
  // 运行时用不到 —— Electron 里的 'electron' 是内置模块，不走 node_modules 解析。
  // 留着的话版本目录里就有第二份"electron"，自检会（正确地）判定"每版 10MB"是假的。
  // 注意顺序：必须在"程序目录已搬完"之后删，搬之前 prog 里还没有 node_modules。
  const electronWrapper = path.join(prog, 'node_modules', 'electron');
  if (exists(electronWrapper)) {
    rmf(electronWrapper);
    say('  - 删除 node_modules/electron 包壳（运行时只用 runtime/electron）');
  }

  // 用户数据与协议端留在安装根
  for (const ent of KEEP_AT_ROOT) {
    const src = path.join(FLAT, ent);
    if (!exists(src)) continue;
    fs.renameSync(src, path.join(STAGE, ent));
    say('  + ' + ent + ' 留在安装根');
  }

  refreshLauncher();

  // 指针文件：构建期先写一份自洽的，供 --stage-only 冒烟与本地验证。
  // 真正装机时由安装器**最后一步**重写（写指针最后写 = 半装完不会指到坏版本）。
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(STAGE, 'current.json'),
    JSON.stringify({ schema: 1, current: VERSION, previous: null, health: 'pending', failures: 0, updatedAt: now }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(STAGE, 'install.json'),
    JSON.stringify({ schema: 1, appId: APP_ID, layout: 'versioned', version: VERSION, installRoot: STAGE, installedAt: now }, null, 2) + '\n',
    'utf8'
  );
  say('  + current.json / install.json（构建期占位，装机时由安装器最后重写）');

  rmf(FLAT);
  say('  · 临时平铺目录已清理');
}

/* ------------------------------------------------------------- 载荷：阶段二 */

const PRUNE_PATHS = [
  'test',
  'tools/portable',
  'tools/copy-ai-bundle.mjs',
  '启动 QQagent.bat',
  'Start.bat',
  '首次使用必读.md',
  'node_modules/.cache',
  'node_modules/@electron',
  'node_modules/@electron-internal',
  'node_modules/@types',
  'node_modules/electron/dist/debug.log',
];

const KEEP_LOCALES = ['en-US.pak', 'zh-CN.pak'];

/**
 * 安装版配置的最后一刀：make-portable 已经清过密钥和身份白名单，
 * 这里再补三类「换了台电脑就是错值」的本机痕迹，以及密钥的兜底清零。
 *
 * 为什么必须补：便携包是给同一台机器用的，安装包是给别人用的。
 *   - net.proxyUrl 指向本机的 Clash（127.0.0.1:7897）。对方没开这个端口，
 *     所有走代理的海外域名会直接连接超时；留空才能让 src/net-proxy.js 自己探测
 *     （discoverProxy 会试 7897/7890/10809/10808/2080）。
 *   - snowluma.dir 是绝对路径时，对方机器上这个目录不存在 → 协议端永远找不到。
 *   - 任何 non-empty 的 apiKey / token / secret 都不该进别人的包。零命中是硬要求。
 */
function sanitizeStageConfig() {
  const f = path.join(STAGE, 'data', 'config.json');
  if (!exists(f)) return;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (err) {
    say('  ! data/config.json 解析失败，跳过配置兜底：' + err.message);
    return;
  }
  const notes = [];

  // 1) 本机代理地址（别人的 7897 不一定是代理，留空交给自动探测）
  if (cfg.net && cfg.net.proxyUrl) {
    notes.push('net.proxyUrl 清空（原值指向本机代理）');
    cfg.net.proxyUrl = '';
  }

  // 2) 协议端目录与账号
  if (cfg.snowluma) {
    if (cfg.snowluma.dir) { cfg.snowluma.dir = ''; notes.push('snowluma.dir 清空'); }
    if (cfg.snowluma.accountQQ) { cfg.snowluma.accountQQ = ''; notes.push('snowluma.accountQQ 清空'); }
  }

  // 3) 兜底：任何层级的密钥字段一律清零（make-portable 漏掉的这里收口）
  const SECRET = /^(apiKey|accessToken|httpAccessToken|token|secret|password|appSecret|authToken|masterQQ)$/i;
  let wiped = 0;
  (function walkObj(o) {
    if (!o || typeof o !== 'object') return;
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (v && typeof v === 'object') { walkObj(v); continue; }
      if (typeof v === 'string' && v.length > 0 && SECRET.test(k)) { o[k] = ''; wiped += 1; }
    }
  })(cfg);
  if (wiped) notes.push('密钥类字段清零 ' + wiped + ' 处');

  // 4) 手机访问：别人的包一律从回环开始，别带着"监听全网卡但没令牌"的状态出去
  if (cfg.server) {
    cfg.server.bindHost = '127.0.0.1';
    cfg.server.token = '';
    cfg.server.port = 3210;
  }

  fs.writeFileSync(f, JSON.stringify(cfg, null, 2), 'utf8');
  say('  · data/config.json 兜底：' + (notes.length ? notes.join('；') : '无需改动'));
}

/* ------------------------------------------------------------- 身份脱敏 */

// 本机真实身份：主人号、常用群号、账号昵称、开发机绝对路径。
// 这些串散落在四处——默认配置、人设文案、UI 的 mock 数据、历史文档与注释。
// 安装包是给别人用的：装完随手一搜就能看到号，所以只在载荷副本上换掉，
// 源码保持原样（源码里的实机事故记录本来就是给维护者看的）。
const REAL_IDS = [
  '10000001',            // 主人号
  '10000002',            // 账号自身号
  '10000003',            // 主群
  '10000004',            // 第二个群
  '10000005',             // 第三个群
  '10000006',            // 常用私聊
  '10000007',             // 事故记录里的群
  '小鲸鱼',                // 账号昵称
  'D:\\\\QQagent',            // 开发机路径（JSON 双反斜杠形式）
  'C:/QQAgent',            // 开发机路径（正斜杠形式）
];

const ID_SCRUB = [
  ['10000001', '10000001'],
  ['10000002', '10000002'],
  ['10000003', '10000003'],
  ['10000004', '10000004'],
  ['10000005', '10000005'],
  ['10000006', '10000006'],
  ['10000007', '10000007'],
  ['小鲸鱼', '小鲸鱼'],
  ['D:\\\\QQagent', 'C:\\\\QQAgent'],
  ['C:/QQAgent', 'C:/QQAgent'],
];

const TEXT_EXT = /\.(m?js|cjs|json|md|html|css|txt|ya?ml|nsi|ps1|bat|cmd|sh)$/i;
const SCRUB_MAX = 4 * 1024 * 1024;

/**
 * 遍历载荷里的文本文件（跳过 node_modules 与超大文件），fn 收到绝对路径与内容。
 * root 默认是安装根 STAGE；补丁线传 .patch 目录进去，脱敏与审计的判据同一套。
 */
function eachTextFile(fn, root) {
  walk(root || STAGE, (full, rel, e) => {
    if (!e.isFile() || !TEXT_EXT.test(e.name)) return;
    // 版本化之后 node_modules 在 versions/<v>/app/ 里，不再是从根开始的前缀，
    // 所以按"任意层级出现 node_modules"来跳 —— 只认根前缀的话，
    // 脱敏会把依赖包里的文本一起改写（改依赖 = 分不清事故是谁的）。
    if (/(^|\/)node_modules\//.test(rel)) return;
    let st;
    try { st = fs.statSync(full); } catch (err) { return; }
    if (st.size > SCRUB_MAX) return;
    let t;
    try { t = fs.readFileSync(full, 'utf8'); } catch (err) { return; }
    fn(full, rel, t);
  });
}

function scrubIdentifiers(root) {
  say('');
  say('== 阶段二·五：身份脱敏 ==');
  // 注意：这个文件自己也在载荷里（tools/ 进包），所以跑过一遍后 ID_SCRUB/REAL_IDS
  // 会变成 '10000001' -> '10000001' 的空转对。这不是 bug：脱敏是幂等的，
  // 而 auditIdentifiers 查的是原始真实号，脱敏后自然零命中。
  let files = 0;
  let hits = 0;
  eachTextFile((full, rel, t) => {
    const before = t;
    // 1) 出厂配置里的主人号本身清空：别人的主人是别人，README 让用户自己填
    t = t.replace(/(masterQQ["']?\s*[:=]\s*["'])10000001(["'])/g, '$1$2');
    // 2) 人设文案点名主人号没意义，模型只需要知道「主人」
    t = t.split('对主人可以稍软一点').join('对主人可以稍软一点');
    // 3) 其余（注释、mock 数据、示例路径）统一换等长示例值，便于肉眼辨认
    for (const pair of ID_SCRUB) t = t.split(pair[0]).join(pair[1]);
    if (t === before) return;
    fs.writeFileSync(full, t, 'utf8');
    files += 1;
    for (const id of REAL_IDS) if (before.indexOf(id) >= 0) { hits += 1; break; }
  }, root);
  say('  · 改写 ' + files + ' 个文件（真实号/昵称/本机路径 → 示例值）');
}

/** 出厂审计：真实身份零命中才算过。返回问题数。 */
function auditIdentifiers(root) {
  const hot = [];
  eachTextFile((full, rel, t) => {
    for (const id of REAL_IDS) {
      if (t.indexOf(id) >= 0) { hot.push(rel + ' ← ' + id); break; }
    }
  }, root);
  if (!hot.length) {
    say('  + 身份脱敏：真实 QQ 号 / 群号 / 昵称 / 本机路径零命中');
    return 0;
  }
  for (const h of hot) say('  x 身份残留 ' + h);
  return 1;
}

function pruneStage() {
  say('');
  say('== 阶段二：安装版专用裁剪 ==');
  // 版本化之后有两个根要裁：程序目录（versions/<v>/app）和安装根（runtime/launcher/…）。
  // PRUNE_PATHS 里全是程序目录内的相对路径。
  const prog = programRoot();
  for (const rel of PRUNE_PATHS) {
    const p = path.join(prog, rel);
    if (!exists(p)) continue;
    rmf(p);
    say('  - 删除 ' + rel);
  }

  const bakList = [];
  walk(prog, (full, rel, e) => {
    if (e.isFile() && /\.bak($|-|_)/i.test(e.name)) bakList.push(full);
  });
  for (const f of bakList) { try { fs.unlinkSync(f); } catch (err) { } }
  say('  - 删除编辑器备份 *.bak-*：' + bakList.length + ' 个');

  const locales = path.join(STAGE, 'runtime', 'electron', 'locales');
  let loc = 0;
  if (isDir(locales)) {
    for (const f of fs.readdirSync(locales)) {
      if (KEEP_LOCALES.indexOf(f) >= 0) continue;
      try { fs.unlinkSync(path.join(locales, f)); loc += 1; } catch (err) { }
    }
  }
  say('  - 精简 locales：删 ' + loc + ' 个，留 ' + KEEP_LOCALES.join(' / '));

  // snowluma 与 data 现在都在安装根，不在程序目录里
  for (const rel of ['snowluma/logs', 'snowluma/cache', 'data/electron']) {
    const p = path.join(STAGE, rel);
    if (!isDir(p)) continue;
    for (const f of fs.readdirSync(p)) rmf(path.join(p, f));
    say('  - 清空 ' + rel);
  }
  sanitizeStageConfig();
  scrubIdentifiers();

  // 安装根不该带便携标记：便携标记会让 Electron 把 userData 塞进 data/electron，
  // 而安装版的 userData 必须跟着 QQ_AGENT_DATA_DIR 走（启动器负责设）。
  const pf = path.join(STAGE, 'portable.flag');
  if (exists(pf)) { rmf(pf); say('  - 删除 portable.flag（安装版不吃便携分支）'); }

  const sl = path.join(STAGE, 'snowluma');
  if (isDir(sl)) {
    for (const f of fs.readdirSync(sl)) {
      if (/^guild\d+\.db(-shm|-wal)?$/i.test(f)) {
        rmf(path.join(sl, f));
        say('  - 删除 QQ 本地库残留 snowluma/' + f);
      }
    }
  }
}

/* --------------------------------------------------------------- 品牌化 exe */

async function brandExecutable() {
  say('');
  say('== 阶段三：把 Electron 改名成程序本体 ==');
  const distDir = path.join(STAGE, 'runtime', 'electron');
  const srcExe = path.join(distDir, 'electron.exe');
  const dstExe = path.join(distDir, APP_EXE);
  if (!exists(srcExe)) {
    if (exists(dstExe)) { say('  · 已经改过名：' + path.relative(STAGE, dstExe)); return; }
    throw new Error('载荷里没有 electron.exe：' + srcExe);
  }
  fs.renameSync(srcExe, dstExe);
  say('  + ' + path.relative(STAGE, srcExe) + '  ->  ' + path.relative(STAGE, dstExe));

  const ico = path.join(ROOT, 'tools', 'installer', 'qqagent.ico');
  const rcedit = await ensureRcedit();
  if (!rcedit) { say('  ! 没有 rcedit，exe 图标与版本资源保持 Electron 原样'); return; }
  try {
    execFileSync(rcedit, [
      dstExe,
      '--set-icon', ico,
      '--set-version-string', 'ProductName', APP_NAME,
      '--set-version-string', 'FileDescription', APP_NAME,
      '--set-version-string', 'CompanyName', PUBLISHER,
      '--set-version-string', 'LegalCopyright', COPYRIGHT,
      '--set-version-string', 'OriginalFilename', APP_EXE,
      '--set-file-version', VERSION + '.0',
      '--set-product-version', VERSION,
    ], { stdio: 'inherit' });
    say('  + 图标与版本资源已写入');
  } catch (err) {
    say('  ! rcedit 失败（' + err.message + '），exe 资源保持原样，安装包照出');
  }
}

/* ------------------------------------------------------- 说明文件 / 依赖清单 */

function collectRuntimeDeps(progRoot) {
  const seen = [];
  const index = new Map();
  const add = (dir, fallback) => {
    const pj = path.join(dir, 'package.json');
    if (!exists(pj)) return;
    let m;
    try { m = JSON.parse(fs.readFileSync(pj, 'utf8')); } catch (e) { return; }
    let lic = m.license || '';
    if (!lic && Array.isArray(m.licenses)) {
      lic = m.licenses.map((x) => (typeof x === 'string' ? x : x.type)).join(' OR ');
    }
    const name = m.name || fallback;
    if (index.has(name)) return;
    const row = { name: name, version: m.version || '', license: lic || '未声明' };
    index.set(name, row);
    seen.push(row);
  };
  const nm = path.join(progRoot || programRoot(), 'node_modules');
  if (isDir(nm)) {
    for (const d of fs.readdirSync(nm, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.charAt(0) === '.') continue;
      if (d.name.charAt(0) === '@') {
        for (const s of fs.readdirSync(path.join(nm, d.name), { withFileTypes: true })) {
          if (!s.isDirectory()) continue;
          add(path.join(nm, d.name, s.name), d.name + '/' + s.name);
        }
        continue;
      }
      add(path.join(nm, d.name), d.name);
    }
  }
  return seen.sort((a, b) => a.name.localeCompare(b.name));
}

function writeThirdPartyNotices(outRoot, progRoot) {
  const deps = collectRuntimeDeps(progRoot);
  const out = [];
  out.push('# QQ Agent — 第三方组件与许可');
  out.push('');
  out.push('本文件由 tools/make-installer.mjs 在构建时自动生成，对应 QQ Agent ' + VERSION + '。');
  out.push('QQ Agent 本体以 MIT 许可发布，完整条文见同目录 LICENSE。下面列出随包分发的第三方组件。');
  out.push('');
  out.push('## 一、运行时依赖（Node.js 侧，随包分发）');
  out.push('');
  out.push('| 组件 | 版本 | 许可 |');
  out.push('| --- | --- | --- |');
  for (const d of deps) out.push('| ' + d.name + ' | ' + (d.version || '-') + ' | ' + d.license + ' |');
  out.push('');
  out.push('## 二、Electron / Chromium');
  out.push('');
  out.push('- Electron 以 MIT 许可分发，许可证原文见 `runtime/electron/LICENSE`。');
  out.push('- Electron 内嵌 Chromium，其自带组件各自的许可原文见 `runtime/electron/LICENSES.chromium.html`（约 20 MB，请保留）。');
  out.push('- 程序本体 `runtime/electron/QQ Agent.exe` 就是 Electron 主程序，仅改名与写资源，未修改其代码。');
  out.push('- 版本化安装把这份运行时放在安装根共用：升级只替换 `versions/<版本>/app`，不再复制作业系统级运行时。');
  out.push('');
  out.push('## 三、协议端（NapCat / SnowLuma）');
  out.push('');
  out.push('`snowluma/` 下的 NapCat 相关文件（`napcat.mjs`、`NapCatWinBootMain.exe`、`NapCatWinBootHook.dll`、`qqnt.json` 等）');
  out.push('版权归各自项目作者所有，随包仅作为「连接 PC 版 QQ 的协议端」原样分发，未做修改。');
  out.push('再分发或商用前请先阅读上游项目的许可条款。');
  out.push('');
  out.push('## 四、图标与位图');
  out.push('');
  out.push('- `assets/` 下的图标与 `tools/installer/` 下的安装器位图由本项目自行绘制，随本项目 MIT 许可。');
  out.push('- 界面使用系统自带字体，未内嵌任何商用字库。');
  out.push('');
  out.push('## 五、说明');
  out.push('');
  out.push('- 上表许可取自各包 `package.json` 的 `license` 字段；如与上游仓库不一致，以上游仓库为准。');
  out.push('- 本文件随安装包分发；改依赖后请重新执行 `npm run build:installer` 让它自动更新。');
  out.push('');
  const p = path.join(outRoot || STAGE, 'THIRD-PARTY-NOTICES.md');
  fs.writeFileSync(p, out.join('\n'), 'utf8');
  say('  + THIRD-PARTY-NOTICES.md（' + deps.length + ' 个运行时依赖）');
}

function buildDate() {
  const d = new Date();
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function renderReadme(root, opts) {
  const o = opts || {};
  const target = root || STAGE;
  const tplPath = path.join(ROOT, 'tools', 'installer', 'readme.html');
  if (!exists(tplPath)) throw new Error('找不到说明模板：' + tplPath);
  let html = fs.readFileSync(tplPath, 'utf8');
  const map = [
    ['{{VERSION}}', VERSION],
    ['{{DATE}}', buildDate()],
    ['{{INSTALL_DIR}}', INSTALL_DIR_HINT],
    ['{{INSTALLER_PATH}}', o.setupName || SETUP_NAME],
  ];
  for (const pair of map) html = html.split(pair[0]).join(pair[1]);
  html = html.replace(/\{\{[A-Z_]+\}\}/g, '');
  fs.writeFileSync(o.outFile || README_OUT, html, 'utf8');
  fs.writeFileSync(path.join(target, 'README.html'), html, 'utf8');
  say('  + README.html（' + html.length + ' 字符）');
}

/* ------------------------------------------------------------------ 编译 */

/**
 * makensis 只认带 BOM 的 UTF-8 或 ANSI/UTF-16 脚本。
 * 不带 BOM 的中文脚本会当场报 "Bad text encoding: <file>:<line>"。
 * 编辑器、git 配置、甚至某些工具保存时都会把 BOM 吃掉，所以编译前强制补一次。
 */
function ensureNsiBom(nsi) {
  const buf = fs.readFileSync(nsi);
  // 先把多余的 BOM 全部剥掉再补一个：重复补 BOM 会让 makensis 报 Invalid command: "?;"
  let i = 0;
  while (i + 2 < buf.length && buf[i] === 0xef && buf[i + 1] === 0xbb && buf[i + 2] === 0xbf) i += 3;
  if (i === 3) return false;
  const body = buf.subarray(i);
  fs.writeFileSync(nsi, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]));
  return true;
}

function compileInstaller(makensis) {
  say('');
  say('== 阶段四：编译安装器 ==');
  const nsi = NSI_PATH;
  const assetDir = path.join(ROOT, 'tools', 'installer');
  if (ensureNsiBom(nsi)) say('  · 给 installer.nsi 补回 UTF-8 BOM（makensis 需要）');
  rmf(SETUP_PATH);
  const t0 = Date.now();
  say('  makensis：' + makensis);
  say('  载荷：' + STAGE);
  say('  输出：' + SETUP_PATH);
  say('  （几百 MB 载荷 + lzma 全压缩，几分钟内正常，别急着 Ctrl-C）');
  execFileSync(makensis, [
    '-V2',
    '-DAPP_VERSION=' + VERSION,
    // 写进指针文件的构建时刻：不传的话 current.json/install.json 的 updatedAt 是空串，
    // 启动器和 diag 都读不到"这套东西是什么时候装的"。
    '-DAPP_BUILD_AT=' + new Date().toISOString(),
    '-DAPP_SRC=' + STAGE,
    '-DOUT_FILE=' + SETUP_PATH,
    '-DASSET_DIR=' + assetDir,
    nsi,
  ], { stdio: 'inherit', maxBuffer: 64 * 1024 * 1024 });
  if (!exists(SETUP_PATH)) throw new Error('makensis 说成功了，但没看到输出文件');
  say('  + 编译完成 ' + ((Date.now() - t0) / 1000).toFixed(0) + 's，' + mb(fs.statSync(SETUP_PATH).size) + ' MB');
}

function makeZip() {
  say('');
  say('== 阶段五：免安装 zip ==');
  const sz = sevenZip();
  if (!sz) { say('  ! 没找到 7-Zip，跳过 zip'); return false; }
  rmf(ZIP_PATH);
  execFileSync(sz, ['a', '-tzip', '-mx=5', '-y', ZIP_PATH, '*'], { cwd: STAGE, stdio: 'inherit' });
  say('  + ' + ZIP_NAME + ' ' + mb(fs.statSync(ZIP_PATH).size) + ' MB');
  return true;
}

/**
 * 唱歌/语音引擎包（--with-ai）。
 *
 * 实现在 tools/ai-engines.mjs 里（打包逻辑只有一份，那边 --pack/--apply 成对维护，
 * 手工装配和构建产物才不会漂移）。这里只负责调用它，并把分卷名回报给校验和。
 */
function makeAiPack() {
  say('');
  say('== 唱歌/语音引擎包（--with-ai）==');
  const script = path.join(ROOT, 'tools', 'ai-engines.mjs');
  if (!exists(script)) { say('  ! 缺 tools/ai-engines.mjs，跳过引擎包'); return []; }
  try {
    // 从开发目录取引擎（INSTALL 版的同名目录可能只是 junction，绕一层没必要）
    execFileSync(process.execPath, [script, '--pack', '--src', ROOT, '--out', OUT_DIR, '--volume', AI_VOLUME, '--label', VERSION], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  } catch (err) {
    say('  ! 引擎包构建失败：' + (err && err.message ? err.message : err));
    return [];
  }
  const parts = fs.readdirSync(OUT_DIR).filter((f) => AI_PACK_GLOB.test(f)).sort();
  say('  · 对方用法：把分卷放同一目录 → node tools/ai-engines.mjs --apply --from <该目录>');
  say('  · 引擎解到 <安装根>/engines（共享目录，升级版本不会失效）');
  return parts;
}

function sha256(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

/**
 * 找 git 可执行文件。
 * ⚠️ 别直接 execFileSync('git')：从 pwsh/CMD 里跑构建时 git 常常不在 PATH 上
 *   （本机就是：bash 里的 /ucrt64/bin/git 存在，pwsh 里 "git 不是命令"）。
 *   拿不到 git 就 goto 文件系统兜底 —— 绝不能把"查不到"写成和"没有仓库"一样的空值，
 *   那是假绿灯：BUILD-INFO 里 sourceCommit= 后面空着，看起来像正常输出。
 */
const GIT_CANDIDATES = [
  process.env.QQAGENT_GIT,
  'git',
  // 常见侧装位置：Git for Windows / scoop / choco / msys2。
  // 用环境变量拼，别写死盘符 —— 别人的 Program Files 不一定在 C:。
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'cmd', 'git.exe'),
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Git', 'cmd', 'git.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe'),
  process.env.USERPROFILE && path.join(process.env.USERPROFILE, 'scoop', 'shims', 'git.exe'),
  process.env.ProgramData && path.join(process.env.ProgramData, 'chocolatey', 'bin', 'git.exe'),
  'C:/Program Files/Git/cmd/git.exe',
  'C:/msys64/ucrt64/bin/git.exe',
  '/ucrt64/bin/git.exe',
  '/usr/bin/git.exe'
].filter(Boolean);

function findGit() {
  for (const c of GIT_CANDIDATES) {
    if (c === 'git') {
      try {
        execFileSync('git', ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        return 'git';
      } catch { continue; }
    }
    if (exists(c)) return c;
  }
  return '';
}

/** 无 git 时的兜底：直接读 .git 目录，够回答"这是哪次提交"。 */
function readGitDir() {
  const out = { commit: '', ref: '', dirty: null, source: 'git-dir' };
  const gitDir = path.join(ROOT, '.git');
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (head.startsWith('ref: ')) {
      const ref = head.slice(5).trim();
      out.ref = ref.replace(/^refs\/heads\//, '');
      const refFile = path.join(gitDir, ...ref.split('/'));
      if (exists(refFile)) out.commit = fs.readFileSync(refFile, 'utf8').trim();
      else {
        // 打包后 ref 被折叠进 packed-refs
        const packed = path.join(gitDir, 'packed-refs');
        if (exists(packed)) {
          for (const line of fs.readFileSync(packed, 'utf8').split('\n')) {
            const m = line.trim().match(/^([0-9a-f]{40})\s+(.+)$/);
            if (m && m[2] === ref) { out.commit = m[1]; break; }
          }
        }
      }
    } else if (/^[0-9a-f]{40}$/.test(head)) {
      out.commit = head; // 分离 HEAD
      out.ref = 'HEAD';
    }
  } catch { /* 不是 git 仓库 */ }
  return out;
}

function gitInfo() {
  const git = findGit();
  if (!git) {
    const fb = readGitDir();
    if (fb.commit) {
      return { commit: fb.commit, short: fb.commit.slice(0, 8), ref: fb.ref, dirty: null, source: 'git-dir' };
    }
    return { commit: '', short: '', ref: '', dirty: null, source: 'none' };
  }
  const out = { commit: '', short: '', dirty: false, ref: '', source: 'git' };
  const run = (args) => {
    try {
      return execFileSync(git, args, { cwd: ROOT, encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
    } catch { return ''; }
  };
  out.commit = run(['rev-parse', 'HEAD']);
  out.short = out.commit ? out.commit.slice(0, 8) : '';
  out.ref = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  const status = run(['status', '--porcelain']);
  out.dirty = status.length > 0;
  return out;
}

/**
 * P2-8（2026-11-02，学 Estrella BUILD-INFO.txt）：
 * 载荷里带一份构建信息 —— 版本、git commit、构建时间、Node/Electron 版本、载荷规模。
 * 排障第一问永远是"你这包到底是哪次构建的"；没有它只能靠文件时间戳猜。
 * 同一份写两处：STAGE（进安装包，装机后可查）+ OUT_DIR（和 Setup 并排，发布时对照）。
 */
function writeBuildInfo(opts) {
  const o = opts || {};
  const root = o.root || STAGE;
  const kind = o.kind || 'full';
  const gi = gitInfo();
  const st = dirStat(root);
  const lines = [
    'QQ Agent · Windows 构建信息',
    '================================================================',
    'schema=1',
    'buildKind=' + kind,
    'version=' + VERSION,
    'sourceCommit=' + gi.commit,
    'sourceCommitShort=' + gi.short,
    'sourceRef=' + gi.ref,
    // dirty 是三态：true=有未提交改动，false=干净，null=查不到（没有 git 也没读到 .git）
    // "查不到"必须写成 unknown，不能伪装成 clean —— 假绿灯比没灯更贵。
    'sourceWorktree=' + (gi.dirty === null ? 'unknown' : gi.dirty ? 'dirty' : 'clean'),
    'sourceGitProbe=' + gi.source,
    'builtAt=' + new Date().toISOString(),
    'nodeRuntime=' + process.version,
    'electronRuntime=' + (PKG.devDependencies?.electron || ''),
    // 版本化安装（2026-11-03）：排障第二问是"这台机器上装的是哪一版、程序目录在哪"。
    'layout=versioned',
    'versionDir=' + VERSION_REL,
    'programDir=' + PROGRAM_REL,
    'electronRuntimeDir=runtime/electron',
    'appId=' + APP_ID,
    'payloadFiles=' + st.files,
    'payloadBytes=' + st.bytes,
    'signing=' + (exists(UPDATE_PRIV) ? 'ed25519-payload' : 'unsigned'),
  ];
  const text = lines.join('\n') + '\n';
  fs.writeFileSync(path.join(root, 'BUILD-INFO.txt'), text, 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, kind === 'full' ? 'BUILD-INFO.txt' : 'BUILD-INFO-patch.txt'), text, 'utf8');
  say(
    '  + BUILD-INFO.txt（' +
    (gi.short || '没有 git 信息') +
    (gi.dirty === true ? ' · 脏工作区' : gi.dirty === null ? ' · 工作区状态未知' : ' · 干净') +
    ' · ' + gi.source + ' · ' + kind + '）'
  );
}

/**
 * 生成载荷清单：对 STAGE 里每个文件记 path/size/sha256。
 * 排除清单与签名自身（清单不能签自己）。
 * 返回的对象会被 JSON.stringify 成 canonical 字符串 —— 签名与验签两端
 * 必须针对同一份字符串做 Ed25519，所以验签端直接读文件原文（去尾换行），
 * 不重新 stringify，杜绝 key 顺序 / 转义造成的 byte 不一致。
 */
// 不进清单的文件：
//   · 清单与签名自身（清单不能签自己）
//   · current.json / install.json —— 安装器与启动器会改写它们（指针天然带机器相关状态），
//     写进清单 = 装完第一次启动校验就报"哈希不一致"，假红灯比没灯还费时间。
const MANIFEST_EXCLUDE = new Set([MANIFEST_FILE, MANIFEST_SIG_FILE, 'current.json', 'install.json']);

// 清单只登记「程序与运行时」，不登记「用户数据区」。
// 这是踩出来的：一版把 snowluma/config/onebot11.json 与 snowluma/loadNapCat.js 收进清单，
// 装完第一次启动——app.js 的 repairOnebotConfigs() 会对齐端口、snowlumaDir 启动前会重写
// loadNapCat.js 里的 file:/// 绝对路径——两个文件立刻与清单里的哈希对不上，
// 于是 diag 的「⑨ 载荷完整性」在**每台装好的机器上**都报 2 个文件不一致。
// 真红灯被假红灯稀释 = 以后真出事故没人信这个灯（假绿灯的反面同样是假信号）。
// 判据：运行时会改写（用户能改）的一律不进清单；程序代码一律进清单。
const MANIFEST_USER_DATA_PREFIXES = ['data/', 'snowluma/config/', 'snowluma/logs/', 'snowluma/cache/'];
// 这几个是 NapCat 启动链的「装配产物」：snowlumaDir 每次启动都会按当前安装路径重写
// loadNapCat.js；onebot11.json 由 repairOnebotConfigs() 对齐端口；qqnt.json 由
// ensurePatchManifest() 对齐本机 QQ 的 main/version（换机器、QQ 升级都会重写它）。
// 它们属于配置，不属于代码。
//
// ★ 2026-11-17：qqnt.json 是补进来的。上一版清单收着它的哈希（size 550），
// 而启动把它对齐成本机 QQ 版本后变成 482 字节 —— 于是 verify-payload 在**每台装好的
// 机器上都报 1 个文件哈希不一致**，diag 的「⑨ 载荷完整性」永久红灯。实测于
// dsh-work/gate-test-root 克隆根：snowluma/qqnt.json，改动来自 napcat-manifest.js 的
// ensurePatchManifest（写之前会留 qqnt.json.bak-<时间戳>）。
const MANIFEST_RUNTIME_REWRITTEN = new Set([
  'snowluma/loadNapCat.js',
  'snowluma/config/onebot11.json',
  'snowluma/qqnt.json',
]);

/** 该路径是否属于「运行时会改写」的文件（判据只在这一处，别在别处再写一遍）。 */
function isRuntimeRewritten(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  if (MANIFEST_EXCLUDE.has(p)) return true;
  if (MANIFEST_RUNTIME_REWRITTEN.has(p)) return true;
  return MANIFEST_USER_DATA_PREFIXES.some((pre) => p.startsWith(pre));
}

function payloadManifest() {
  const files = [];
  walk(STAGE, (full, rel, e) => {
    if (e.isDirectory()) return;
    if (isRuntimeRewritten(rel)) return;
    files.push({ path: rel, size: fs.statSync(full).size, sha256: sha256(full) });
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { schema: 1, version: VERSION, generatedBy: 'tools/make-installer.mjs', files: files };
}

/**
 * 用 Ed25519 私钥签载荷清单，写 payload-manifest.json + payload-manifest.json.sig。
 * 私钥不在构建机就跳过并明确标注 unsigned（绝不静默放行成"已签名"的假绿灯）。
 * 返回是否已签名。
 */
function writePayloadSignature() {
  if (!exists(UPDATE_PRIV)) {
    say('  ! 未找到私钥 ' + UPDATE_PRIV + '，本次构建不签载荷（signing=unsigned）');
    return false;
  }
  const manifest = payloadManifest();
  const canonical = JSON.stringify(manifest);
  // Ed25519 内部自带哈希，不叠加外部摘要算法：crypto.sign(null, ...) 而非 createSign('SHA256')。
  const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), fs.readFileSync(UPDATE_PRIV, 'utf8'));
  fs.writeFileSync(path.join(STAGE, MANIFEST_FILE), canonical + '\n', 'utf8');
  fs.writeFileSync(path.join(STAGE, MANIFEST_SIG_FILE), sig.toString('base64') + '\n', 'utf8');
  say('  + 载荷已签名（ed25519-payload）：' + manifest.files.length + ' 个文件入清单');
  return true;
}

function writeChecksums(hasZip, aiParts = []) {
  say('');
  say('== 阶段六：校验和 ==');
  const targets = [SETUP_PATH, README_OUT];
  if (hasZip && exists(ZIP_PATH)) targets.push(ZIP_PATH);
  for (const p of aiParts) targets.push(path.join(OUT_DIR, p));
  const rows = targets.filter(exists).map((f) => sha256(f) + '  ' + path.basename(f));
  fs.writeFileSync(path.join(OUT_DIR, 'SHA256SUMS.txt'), rows.join('\n') + '\n', 'utf8');
  for (const r of rows) say('  ' + r);
}

/* ---------------------------------------------------------- 补丁线：装配 */

const PATCH_README_OUT = path.join(OUT_DIR, 'README-patch.html');

/**
 * 补丁载荷 = 安装根的一个子集：versions/<v>/app + launcher/ + 几份说明。
 * 装配逻辑跟 assembleVersioned 同源（都从 make-portable 的平铺树来），
 * 只是不搬 runtime/（219MB）、不搬 snowluma/（58MB）、不搬 data/（用户数据）。
 *
 * 为什么不直接拷 dist-installer/app/versions/<v>/app：
 *   那是上一轮的产物，改完 src/ 之后它就是旧代码 —— 正是这次要修的病。
 *   必须从源码重新走一遍 make-portable，才有资格叫"新版本"。
 */
function assemblePatchStage() {
  say('');
  say('== 补丁·阶段一：拼补丁载荷 ==');
  const t0 = Date.now();
  runPortable();

  rmf(PATCH_STAGE);
  const prog = path.join(PATCH_STAGE, 'versions', VERSION, 'app');
  fs.mkdirSync(prog, { recursive: true });

  // 与 assembleVersioned 同一套 KEEP_AT_ROOT 判据：这些留在安装根，不进版本目录。
  // 补丁里一个都不需要（runtime/snowluma/data 不重发，LICENSE 从源码目录单独拷）。
  const SKIP = new Set(['snowluma', 'data', 'portable.flag', 'LICENSE']);
  let moved = 0;
  for (const ent of fs.readdirSync(FLAT)) {
    if (SKIP.has(ent)) continue;
    const src = path.join(FLAT, ent);
    const dst = path.join(prog, ent);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    moved += 1;
  }
  say('  + 程序目录 versions/' + VERSION + '/app：' + moved + ' 项');

  // 运行时包壳：Electron 里的 'electron' 是内置模块，不走 node_modules 解析。
  // 留着就有第二份 219MB 的 dist（make-portable 会连 dist 一起拷过来）。
  const wrapper = path.join(prog, 'node_modules', 'electron');
  if (exists(wrapper)) {
    rmf(wrapper);
    say('  - 删除 node_modules/electron（含 dist，运行时由完整包提供）');
  }

  // 补丁也不带 data/ —— 但 make-portable 的 data 就在 FLAT 里，随 rmf(FLAT) 一起没了。
  rmf(FLAT);
  say('  · make-portable 平铺目录已清理（' + Math.round((Date.now() - t0) / 1000) + ' 秒）');
}

/** 把补丁里的程序目录按安装版判据裁一遍（PRUNE_PATHS / *.bak / 脱敏）。 */
function prunePatchProgram() {
  say('');
  say('== 补丁·阶段二：装载前裁剪 ==');
  const prog = path.join(PATCH_STAGE, 'versions', VERSION, 'app');
  for (const rel of PRUNE_PATHS) {
    const p = path.join(prog, rel);
    if (!exists(p)) continue;
    rmf(p);
    say('  - 删除 ' + rel);
  }
  const bakList = [];
  walk(prog, (full, rel, e) => {
    if (e.isFile() && /\.bak($|-|_)/i.test(e.name)) bakList.push(full);
  });
  for (const f of bakList) { try { fs.unlinkSync(f); } catch (err) { } }
  say('  - 删除编辑器备份 *.bak-*：' + bakList.length + ' 个');
  scrubIdentifiers(PATCH_STAGE);
}

/** 补丁里的 launcher/：启动器逻辑有改动时必须随补丁走，否则新版本遇上旧启动器。 */
function refreshLauncherAt(root) {
  const launcherDir = path.join(root, 'launcher');
  fs.mkdirSync(launcherDir, { recursive: true });
  for (const f of ['launcher.mjs', 'QQAgent.vbs']) {
    const src = path.join(ROOT, 'launcher', f);
    if (!exists(src)) throw new Error('找不到启动器文件：' + src);
    fs.copyFileSync(src, path.join(launcherDir, f));
  }
  fs.copyFileSync(path.join(ROOT, 'src', 'install-layout.js'), path.join(launcherDir, 'install-layout.js'));
  say('  + launcher/（启动器 2 个文件 + 判据 install-layout.js）');
}

/** 补丁载荷的根文件：LICENSE + 说明 + BUILD-INFO，全部按补丁口径重写。 */
function writePatchRootFiles() {
  const lic = path.join(ROOT, 'LICENSE');
  if (exists(lic)) fs.copyFileSync(lic, path.join(PATCH_STAGE, 'LICENSE'));
  renderReadme(PATCH_STAGE, { setupName: PATCH_NAME, outFile: PATCH_README_OUT });
  writeThirdPartyNotices(PATCH_STAGE, path.join(PATCH_STAGE, 'versions', VERSION, 'app'));
  writeBuildInfo({ root: PATCH_STAGE, kind: 'patch' });
}

/**
 * 补丁的载荷清单：**相对安装根的全量**，不是相对补丁包。
 *
 * 这是整个补丁线唯一真正 tricky 的地方。运行时的 verifyPayload(INSTALL_ROOT)
 * （scripts/diag.mjs 第⑨节）和 verifyCritical(installRoot, {prefix:'versions/<v>/app/'})
 * 都拿安装根下的 payload-manifest.json 逐条核对；清单里少一条 = 报"文件缺失"，
 * 多一条不存在的 = 报"哈希不一致"。补丁只发程序目录，runtime/ 与 snowluma/
 * 的文件在这台机器上明明存在且没变，所以它们的条目必须**原样继承**基线清单。
 *
 * 基线 = 完整包构建时留在 OUT_DIR/app 里的那份载荷（--patch 必须有它）。
 * 继承范围严格限定在 runtime/ 与 snowluma/ 两个前缀，其余一律以补丁内容为准 ——
 * 这样旧版本目录、旧 launcher 之类的历史残渣不会混进新清单。
 */
const PATCH_INHERIT_PREFIXES = ['runtime/', 'snowluma/'];

function patchPayloadManifest() {
  const baselinePath = path.join(STAGE, MANIFEST_FILE);
  if (!exists(baselinePath)) {
    throw new Error(
      '补丁线需要一份完整载荷作为运行时基线，但没找到：' + baselinePath + '\n' +
      '  先跑一次完整构建（node tools/make-installer.mjs --skip-zip），之后补丁线才有 runtime/ 与 snowluma/ 的清单条目可继承。'
    );
  }
  let baseline;
  try {
    baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  } catch (e) {
    throw new Error('基线清单不是合法 JSON：' + baselinePath + '（' + e.message + '）');
  }
  const inherited = (Array.isArray(baseline.files) ? baseline.files : []).filter((f) => {
    const p = String(f.path || '').replace(/\\/g, '/');
    return PATCH_INHERIT_PREFIXES.some((pre) => p.startsWith(pre)) && !isRuntimeRewritten(p);
  });
  if (!inherited.length) {
    throw new Error('基线清单里没有 runtime/ 或 snowluma/ 条目，无法拼出补丁清单：' + baselinePath);
  }

  const own = [];
  walk(PATCH_STAGE, (full, rel, e) => {
    if (e.isDirectory()) return;
    if (isRuntimeRewritten(rel)) return;
    own.push({ path: rel, size: fs.statSync(full).size, sha256: sha256(full) });
  });

  const merged = inherited.concat(own);
  merged.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { schema: 1, version: VERSION, generatedBy: 'tools/make-installer.mjs', files: merged };
}

function writePatchSignature() {
  if (!exists(UPDATE_PRIV)) {
    say('  ! 未找到私钥 ' + UPDATE_PRIV + '，补丁不签载荷（signing=unsigned）');
    return false;
  }
  const manifest = patchPayloadManifest();
  const canonical = JSON.stringify(manifest);
  const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), fs.readFileSync(UPDATE_PRIV, 'utf8'));
  fs.writeFileSync(path.join(PATCH_STAGE, MANIFEST_FILE), canonical + '\n', 'utf8');
  fs.writeFileSync(path.join(PATCH_STAGE, MANIFEST_SIG_FILE), sig.toString('base64') + '\n', 'utf8');
  const runtimeCount = manifest.files.filter((f) => String(f.path).startsWith('runtime/')).length;
  say('  + 补丁清单已签名：' + manifest.files.length + ' 个文件（其中继承 runtime/ ' + runtimeCount + ' 条）');
  return true;
}

function compilePatch(makensis) {
  say('');
  say('== 补丁·阶段四：编译补丁安装器 ==');
  const nsi = path.join(ROOT, 'tools', 'installer', 'patch.nsi');
  if (!exists(nsi)) throw new Error('找不到补丁安装器脚本：' + nsi);
  const assetDir = path.join(ROOT, 'tools', 'installer');
  if (ensureNsiBom(nsi)) say('  · 给 patch.nsi 补回 UTF-8 BOM（makensis 需要）');
  rmf(PATCH_PATH);
  const t0 = Date.now();
  say('  makensis：' + makensis);
  say('  载荷：' + PATCH_STAGE);
  say('  输出：' + PATCH_PATH);
  execFileSync(makensis, [
    '-V2',
    '-DAPP_VERSION=' + VERSION,
    '-DAPP_BUILD_AT=' + new Date().toISOString(),
    '-DAPP_SRC=' + PATCH_STAGE,
    '-DOUT_FILE=' + PATCH_PATH,
    '-DASSET_DIR=' + assetDir,
    nsi,
  ], { stdio: 'inherit', maxBuffer: 64 * 1024 * 1024 });
  if (!exists(PATCH_PATH)) throw new Error('makensis 说成功了，但没看到 ' + PATCH_NAME);
  const size = fs.statSync(PATCH_PATH).size;
  say('  + ' + PATCH_NAME + '  ' + mb(size) + ' MB（' + Math.round((Date.now() - t0) / 1000) + ' 秒）');
  return size;
}

/** 补丁的出厂自检：缺件、越界、清单口径、PE 头。expectArtifact=false 时（--stage-only）不查 exe。 */
function patchSelfCheck(expectArtifact) {
  const wantExe = expectArtifact !== false;
  say('');
  say('== 补丁·阶段五：出厂自检 ==');
  let bad = 0;

  for (const rel of PATCH_NEED) {
    const p = path.join(PATCH_STAGE, rel.split('/').join(path.sep));
    if (!exists(p)) { say('  x 补丁缺件 ' + rel); bad += 1; }
  }
  if (!bad) say('  + 补丁必需文件 ' + PATCH_NEED.length + ' 项齐全');

  let leak = 0;
  walk(PATCH_STAGE, (full, rel, e) => {
    if (e.isDirectory()) return;
    const p = rel.replace(/\\/g, '/');
    for (const pre of PATCH_FORBID) {
      const hit = pre.endsWith('/') ? p.startsWith(pre) : (p === pre || p.endsWith('/' + pre));
      if (hit) { say('  x 补丁里不该有 ' + rel); leak += 1; break; }
    }
  });
  if (!leak) say('  + 补丁不含 runtime/ snowluma/ data/ Uninstall.exe（省下的是 277MB）');
  bad += leak;

  const st = dirStat(PATCH_STAGE);
  say('  · 补丁载荷：' + st.files + ' 个文件，' + mb(st.bytes) + ' MB，最长相对路径 ' + st.maxRel + ' 字符');

  // 清单口径：runtime/ 与 snowluma/ 必须**整段**继承自基线，否则装完 diag 第⑨节会报一堆"缺失"。
  // 判据不是"条数够多"，而是"跟基线逐条对得上" —— Electron 的 dist 只有 20 个顶层文件
  // （大头是 resources/default_app.asar 与 locales 里的 pak），拍脑袋写个阈值就会误报。
  const mp = path.join(PATCH_STAGE, MANIFEST_FILE);
  if (exists(mp)) {
    try {
      const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
      const files = Array.isArray(m.files) ? m.files : [];
      const count = (list, pre) => list.filter((f) => String(f.path).startsWith(pre)).length;
      let baseCount = { rt: 0, sl: 0 };
      const bp = path.join(STAGE, MANIFEST_FILE);
      if (exists(bp)) {
        const b = JSON.parse(fs.readFileSync(bp, 'utf8'));
        const bf = Array.isArray(b.files) ? b.files : [];
        baseCount = { rt: count(bf, 'runtime/'), sl: count(bf, 'snowluma/') };
      }
      const rt = count(files, 'runtime/');
      const sl = count(files, 'snowluma/');
      const prog = count(files, PROGRAM_REL + '/');
      if (!baseCount.rt) {
        say('  x 找不到基线清单里的 runtime/ 条目，无法确认继承是否完整'); bad += 1;
      } else if (rt !== baseCount.rt || sl !== baseCount.sl) {
        say('  x 清单继承不完整：runtime/ ' + rt + '/' + baseCount.rt +
          '，snowluma/ ' + sl + '/' + baseCount.sl + '（装完会报运行时缺失）'); bad += 1;
      } else if (!prog) {
        say('  x 补丁清单里没有 ' + PROGRAM_REL + '/ 的条目'); bad += 1;
      } else {
        say('  + 清单口径正确：继承 runtime/ ' + rt + ' 条 + snowluma/ ' + sl + ' 条，本版 ' +
          PROGRAM_REL + '/ ' + prog + ' 条，共 ' + files.length + ' 条');
      }
    } catch (e) {
      say('  x 补丁清单不是合法 JSON：' + e.message); bad += 1;
    }
  }

  // 版本一致性：装完 current.json 指向的版本必须真有程序目录。
  const pkgPath = path.join(PATCH_STAGE, 'versions', VERSION, 'app', 'package.json');
  if (exists(pkgPath)) {
    try {
      const pj = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pj.version !== VERSION) { say('  x 程序目录 package.json 版本 ' + pj.version + ' ≠ ' + VERSION); bad += 1; }
      else say('  + 程序目录 package.json 版本一致：' + pj.version);
    } catch (e) { say('  x 程序目录 package.json 读不出来：' + e.message); bad += 1; }
  }
  // 补丁线同样要查自报版本：补丁只换 versions/<v>/app，HOST_VERSION 漏改就静默把旧号装回去。
  {
    const hv = readHostVersion(path.join(PATCH_STAGE, 'versions', VERSION, 'app', 'src', 'plugin-manifest.js'));
    if (!hv) { say('  x 补丁载荷里读不出 HOST_VERSION'); bad += 1; }
    else if (hv !== VERSION) { say('  x 补丁 HOST_VERSION ' + hv + ' ≠ ' + VERSION); bad += 1; }
    else say('  + 补丁 HOST_VERSION 与 package.json 一致：' + hv);
  }

  // 启动器判据同源：launcher/install-layout.js 必须与源码逐字节相同。
  const a = path.join(PATCH_STAGE, 'launcher', 'install-layout.js');
  const b = path.join(ROOT, 'src', 'install-layout.js');
  if (exists(a) && exists(b) && sha256(a) !== sha256(b)) {
    say('  x launcher/install-layout.js 与 src/install-layout.js 不同源'); bad += 1;
  } else if (exists(a)) {
    say('  + launcher/install-layout.js 与 src/ 同源');
  }

  bad += auditIdentifiers(PATCH_STAGE);

  if (wantExe) {
    if (exists(PATCH_PATH)) {
      const fd = fs.openSync(PATCH_PATH, 'r');
      const head = Buffer.alloc(2);
      fs.readSync(fd, head, 0, 2, 0);
      fs.closeSync(fd);
      if (head.toString('latin1') !== 'MZ') { say('  x 补丁不是 PE 文件'); bad += 1; }
      else say('  + ' + PATCH_NAME + '  ' + mb(fs.statSync(PATCH_PATH).size) + ' MB（PE，MZ 头正常）');
    } else {
      say('  x 没看到补丁产物 ' + PATCH_PATH); bad += 1;
    }
  } else {
    say('  · 没编译安装器（--stage-only），跳过 PE 头检查');
  }

  if (!bad) say('  + 补丁自检通过');
  return bad === 0;
}

function writePatchChecksums() {
  const rows = [PATCH_PATH, PATCH_README_OUT].filter(exists).map((f) => sha256(f) + '  ' + path.basename(f));
  fs.writeFileSync(path.join(OUT_DIR, PATCH_SUMS_NAME), rows.join('\n') + '\n', 'utf8');
  say('');
  say('== 补丁·阶段六：校验和 ==');
  for (const r of rows) say('  ' + r);
}

/* ------------------------------------------------- 用户数据保护：构建期断言 */

/**
 * 判据本体在 tools/installer/user-data-plan.js（纯函数、零依赖），
 * 这样 test/test-installer-user-data.mjs 可以直接造载荷目录来测它，
 * 不必为了验证一条闸而真跑一次 5 分钟的完整构建。
 */
function assertUserDataRefreshPlan() {
  say('');
  say('== 阶段六·五：用户数据保护自检 ==');
  const res = checkUserDataRefreshPlan({ stage: STAGE, root: ROOT, nsiPath: NSI_PATH });
  for (const n of res.notes) say('  + ' + n);
  for (const p of res.problems) say('  x ' + p);
  if (res.ok) say('  + 用户数据保护自检通过');
  else say('  x 用户数据保护自检未通过：' + res.problems.length + ' 项');
  return res.problems.length;
}

/* --------------------------------------------------------------- 出厂自检 */

function selfCheck() {
  say('');
  say('== 阶段七：出厂自检 ==');
  let bad = 0;
  const need = [
    // 安装根
    'BUILD-INFO.txt',
    MANIFEST_FILE,
    MANIFEST_SIG_FILE,
    'LICENSE',
    'README.html',
    'THIRD-PARTY-NOTICES.md',
    'runtime/electron/' + APP_EXE,
    'launcher/launcher.mjs',
    'launcher/QQAgent.vbs',
    // 启动器的判据必须自带一份（版本目录坏了也要能判能退）
    'launcher/install-layout.js',
    // 指针与布局
    'current.json',
    'install.json',
    // 用户数据与协议端
    'data/config.json',
    'snowluma/napcat.mjs',
    'snowluma/NapCatWinBootMain.exe',
    'snowluma/NapCatWinBootHook.dll',
    'snowluma/qqnt.json',
    // 版本程序目录
    programRel('package.json'),
    programRel('electron/main.js'),
    programRel('src/app.js'),
    programRel('src/config.js'),
    // P2-8：启动失败判定 + 一键取证 —— 排障工具不算载荷，装机后就没人能用它
    programRel('src/boot-rollback.js'),
    programRel('scripts/diag.mjs'),
    programRel('ui-console/index.html'),
    programRel('assets/icon.ico'),
  ];
  for (const rel of need) {
    if (exists(path.join(STAGE, rel))) continue;
    say('  x 缺文件 ' + rel);
    bad += 1;
  }

  // 🔴 控制台产物「内容」校验 —— 只查存在性放过了两次白屏事故（2026-11-12、2026-11-13）。
  //
  // 事故形态：ui-console 的构建基路径被写成别处的绝对路径
  //   /Users/<user>/.dsh/profiles/.../console/assets/index-xxx.js
  // 于是装机后 index.html 的 <script src> 指向一个不存在的地址 → 404 →
  // 模块永不执行 → #root 永远空 → 用户看到的就是「打开一片白」。
  // 文件全都在、大小也对，只有里面写错了 —— 存在性检查一点用都没有。
  //
  // 这里拦三种必坏形态，全都在打包前，不靠人记得跑测试：
  //   ① index.html 里出现外机绝对路径（/Users/… /home/… 盘符路径）
  //   ② index.html 的资源必须基于 /console/（或相对 ./）
  //   ③ bundle 内联的 modulepreload base 不能是外机路径
  {
    const idxPath = path.join(STAGE, programRel('ui-console/index.html'));
    if (exists(idxPath)) {
      const html = fs.readFileSync(idxPath, 'utf8');
      const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1])
        .filter((ref) => /(?:^|\/)assets\//.test(ref) || /\.(?:js|css)$/.test(ref));
      const foreign = refs.filter((ref) => {
        if (/^data:|^https?:\/\//.test(ref)) return false;
        if (ref.startsWith('./') || ref.startsWith('assets/')) return false;
        return !ref.startsWith('/console/');
      });
      if (foreign.length) {
        say('  x ui-console/index.html 资源引用不是基于 /console/（装上就是白屏）：');
        for (const f of foreign.slice(0, 3)) say('      ' + f);
        bad += 1;
      }
      // 入口脚本文件必须真的在产物里
      const entry = (html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/) || [])[1] || '';
      if (entry && entry.startsWith('/console/')) {
        const entryFile = entry.slice('/console/'.length);
        if (!exists(path.join(STAGE, programRel('ui-console'), entryFile))) {
          say('  x ui-console/index.html 指向的入口脚本不在包里：' + entryFile);
          bad += 1;
        }
      }
      if (!entry) {
        say('  x ui-console/index.html 没有 module 入口脚本（装上就是白屏）');
        bad += 1;
      }
    }
    // bundle 内联 base：懒加载分包全靠它拼路径，写歪了首屏之后点哪都是空
    const assetsDir = path.join(STAGE, programRel('ui-console'), 'assets');
    if (exists(assetsDir)) {
      const FOREIGN_BASE = /["'`](\/(?:Users|home|root|opt)\/[^"'`]*\/console\/)/;
      const WIN_BASE = /["'`]([A-Za-z]:[\\/][^"'`]*[\\/]console[\\/])/;
      for (const name of fs.readdirSync(assetsDir).filter((n) => n.endsWith('.js'))) {
        const text = fs.readFileSync(path.join(assetsDir, name), 'utf8');
        const hit = text.match(FOREIGN_BASE) || text.match(WIN_BASE);
        if (hit) {
          say(`  x ui-console/assets/${name} 内联 base 是外机绝对路径（懒加载会整片 404）：${hit[1].slice(0, 80)}`);
          bad += 1;
          break;
        }
      }
    }
  }

  // 反面断言：版本目录里不能有第二份 Electron 运行时，否则"每版只多 10MB"就是假的。
  for (const rel of [programRel('node_modules/electron'), programRel('node_modules/electron/dist')]) {
    if (!exists(path.join(STAGE, rel))) continue;
    say('  x 版本目录里还有 Electron 运行时：' + rel + '（运行时必须只在 runtime/electron 一份）');
    bad += 1;
  }
  // 安装根的指针必须是合法 JSON 且版本对得上 —— 指针坏了安装器白装。
  for (const rel of ['current.json', 'install.json']) {
    const p = path.join(STAGE, rel);
    if (!exists(p)) continue;
    let j = null;
    try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (err) { say('  x ' + rel + ' 不是合法 JSON：' + err.message); bad += 1; continue; }
    if (j.version !== VERSION && j.current !== VERSION) { say('  x ' + rel + ' 里的版本不是 ' + VERSION); bad += 1; }
  }
  // 程序目录的 package.json 版本必须是本版（否则启动器指针校验不过）
  {
    const pj = path.join(programRoot(), 'package.json');
    if (exists(pj)) {
      let v = '';
      try { v = JSON.parse(fs.readFileSync(pj, 'utf8')).version || ''; } catch (err) { /* 上面 need 已兜底 */ }
      if (v !== VERSION) { say('  x 程序目录 package.json 版本 ' + v + '，构建版本 ' + VERSION); bad += 1; }
    }
  }
  // 自报版本与 package.json 是两处，必须都对齐 —— 真踩过：
  // 只把 package.json 改到 1.2.2，装的确实是 1.2.2，/api/health 却回 1.2.1（HOST_VERSION 没跟），
  // 排障时「这一版到底起没起」直接看错。假绿灯比没灯贵。
  {
    const hv = readHostVersion(path.join(programRoot(), 'src', 'plugin-manifest.js'));
    if (!hv) { say('  x src/plugin-manifest.js 里读不出 HOST_VERSION'); bad += 1; }
    else if (hv !== VERSION) { say('  x src/plugin-manifest.js 的 HOST_VERSION ' + hv + ' ≠ 构建版本 ' + VERSION + '（/api/health 会自报旧号）'); bad += 1; }
    else say('  + HOST_VERSION 与 package.json 一致：' + hv);
  }

  // 载荷清单不许登记「运行时会改写」的文件 —— 这一条真踩过：
  // onebot11.json（repairOnebotConfigs 对齐端口）与 loadNapCat.js（按安装路径重写 file:///）
  // 进了清单，装完第一次启动 diag 就报 2 个文件不一致。假红灯和假绿灯一样费时间。
  {
    const mp = path.join(STAGE, MANIFEST_FILE);
    if (exists(mp)) {
      let listed = [];
      try { listed = (JSON.parse(fs.readFileSync(mp, 'utf8')).files || []).map((f) => String(f.path || '')); } catch (err) { /* 上面 need 已兜底 */ }
      const leaked = listed.filter((p) => isRuntimeRewritten(p));
      if (leaked.length) {
        say('  x 清单登记了运行时会被改写的文件（装机后必然报不一致）：' + leaked.slice(0, 5).join(', ') + (leaked.length > 5 ? ' 等 ' + leaked.length + ' 个' : ''));
        bad += 1;
      } else {
        say('  + 清单只收程序与运行时（' + listed.length + ' 个文件，未收用户数据区）');
      }
    }
  }

  // 启动器自带的判据不能和 src/ 里那份漂移：两份不一样 = 装机后判定逻辑与开发树不一致，
  // 而这种不一致在开发树里永远看不出来（开发树走的是 ../src 那份）。
  {
    const a = path.join(STAGE, 'launcher', 'install-layout.js');
    const b = path.join(ROOT, 'src', 'install-layout.js');
    if (exists(a) && exists(b)) {
      if (sha256(a) !== sha256(b)) { say('  x launcher/install-layout.js 与 src/install-layout.js 不一致（构建忘了同步）'); bad += 1; }
      else say('  + launcher/install-layout.js 与 src/ 同源');
    }
  }

  bad += auditIdentifiers();

  const st = dirStat(STAGE);
  // 预算 = 150 − 默认安装根长度（%LOCALAPPDATA% 会被展开成真实用户目录，这里按展开后估）
  const budget = MAX_PATH_LEN - INSTALL_DIR_HINT.length;
  if (st.maxRel > budget) {
    say('  ! 最长相对路径 ' + st.maxRel + ' 字符，超过安全预算 ' + budget);
    bad += 1;
  } else {
    say('  + 最长相对路径 ' + st.maxRel + ' 字符（预算 ' + budget + '）');
  }
  say('  + 载荷 ' + st.files + ' 个文件，' + mb(st.bytes) + ' MB');

  if (exists(SETUP_PATH)) {
    const head = Buffer.alloc(2);
    const fd = fs.openSync(SETUP_PATH, 'r');
    fs.readSync(fd, head, 0, 2, 0);
    fs.closeSync(fd);
    if (head.toString('latin1') !== 'MZ') { say('  x Setup 不是 PE 文件'); bad += 1; }
    else say('  + ' + SETUP_NAME + ' ' + mb(fs.statSync(SETUP_PATH).size) + ' MB（PE，MZ 头正常）');
  }

  if (bad) { say('  x 自检未通过：' + bad + ' 项问题'); return false; }
  say('  + 自检通过');
  return true;
}

/* -------------------------------------------------------------------- 主流程 */

async function main() {
  say('== QQ Agent 安装包生成 ==');
  say('工程根：' + ROOT);
  say('输出去：' + OUT_DIR);
  say('版本号：' + VERSION);
  say('模式：' + (PATCH ? '补丁包（只含程序目录 + 启动器）' : '完整包'));
  say('');
  fs.mkdirSync(OUT_DIR, { recursive: true });

  if (PATCH) {
    const t0 = Date.now();
    // 补丁线：从源码重装程序目录（不是拿旧产物），所以改完 src/ 立刻就是新代码。
    assemblePatchStage();
    prunePatchProgram();
    refreshLauncherAt(PATCH_STAGE);
    writePatchRootFiles();
    // 签名在 --stage-only 下也做：清单口径是补丁线最容易出错的一环，
    // 冒烟时就得能验，不能等到编译完才发现清单少了一千条 runtime。
    writePatchSignature();

    if (STAGE_ONLY) {
      say('');
      say('· --stage-only：补丁载荷就绪，跳过编译');
      const okOnly = patchSelfCheck(false);
      say('补丁载荷目录：' + PATCH_STAGE);
      if (!okOnly) process.exitCode = 1;
      return;
    }

    const makensis = await ensureMakensis();
    compilePatch(makensis);
    writePatchChecksums();
    const ok = patchSelfCheck();

    say('');
    say('== 产物（补丁）==');
    for (const f of [PATCH_NAME, 'README-patch.html', PATCH_SUMS_NAME]) {
      const p = path.join(OUT_DIR, f);
      if (exists(p)) say('  ' + f + '  ' + mb(fs.statSync(p).size) + ' MB');
    }
    say('');
    say('· 补丁全流程 ' + Math.round((Date.now() - t0) / 1000) + ' 秒');
    say('发给对方：对方机器上必须已经装过完整包（有 runtime\\electron 与 launcher\\）。');
    say('补丁只替换 versions\\' + VERSION + '\\app，运行时/协议端/配置/聊天记录都不动。');
    if (!ok) process.exitCode = 1;
    return;
  }

  if (REUSE_APP) {
    if (!isDir(STAGE)) throw new Error('--reuse-app 需要已存在的载荷：' + STAGE);
    if (!isDir(programRoot())) {
      throw new Error('--reuse-app 需要版本化载荷（缺 ' + PROGRAM_REL + '）：' + STAGE + '\n' +
        '  老布局（程序直接铺在 app/ 根）不能复用，请不带 --reuse-app 重跑一次。');
    }
    say('· 复用已有载荷：' + STAGE);
    // 脱敏必须跟着"载荷定稿"走，不是跟着"从源码构建"走。
    // 复用载荷时若少了这一步，往 STAGE 里补一个源文件就把真实号带回去了
    // （真发生过：补 tools/make-installer.mjs 让安装包里出现主人号，靠自检才发现）。
    scrubIdentifiers();
    // 复用分支也要重刷启动器：改了 launcher/ 或 src/install-layout.js 之后
    // 只重编安装器是很常见的动作，漏刷就会装出"启动器还是旧的"的包。
    refreshLauncher();
    await brandExecutable();
    writeThirdPartyNotices();
    renderReadme();
    writeBuildInfo();
    writePayloadSignature();
  } else {
    runPortable();
    assembleVersioned();
    pruneStage();
    await brandExecutable();
    writeThirdPartyNotices();
    renderReadme();
    writeBuildInfo();
    writePayloadSignature();
  }

  // 用户数据保护是安装器语义与载荷结构的联合约束，必须在编译前就校验 ——
  // 装完才发现等于又吃掉一次用户的配置，那时用户已经把 key 重填了。
  {
    const badUser = assertUserDataRefreshPlan();
    if (badUser) throw new Error('用户数据保护自检未通过（' + badUser + ' 项），拒绝编译安装器');
  }

  if (STAGE_ONLY) {
    say('');
    say('· --stage-only：载荷就绪，跳过编译与打包');
    selfCheck();
    say('载荷目录：' + STAGE);
    return;
  }

  const makensis = await ensureMakensis();
  compileInstaller(makensis);

  const hasZip = SKIP_ZIP ? false : makeZip();
  const aiParts = WITH_AI ? makeAiPack() : [];
  writeChecksums(hasZip, aiParts);
  const ok = selfCheck();

  say('');
  say('== 产物 ==');
  for (const f of [SETUP_NAME, 'README.html', ZIP_NAME, 'SHA256SUMS.txt']) {
    const p = path.join(OUT_DIR, f);
    if (exists(p)) say('  ' + f + '  ' + mb(fs.statSync(p).size) + ' MB');
  }
  if (aiParts.length) {
    let bytes = 0;
    for (const f of aiParts) bytes += fs.statSync(path.join(OUT_DIR, f)).size;
    say('  ' + aiParts[0] + (aiParts.length > 1 ? ' …等 ' + aiParts.length + ' 卷' : '') + '  ' + mb(bytes) + ' MB');
  }
  say('');
  say('给对方：把 Setup + README.html + SHA256SUMS.txt 三个文件发过去；');
  say('对方双击 Setup → 一路下一步 → 桌面图标启动 → 按 README.html 第一次使用三步走。');
  if (aiParts.length) {
    say('');
    say('唱歌/语音引擎包是单独的（Setup 里没有，几十 GB 塞不进安装器）：');
    for (const f of aiParts) say('  ' + f);
    say('对方装完 Setup 后，把引擎包分卷放同一目录，然后跑：');
    say('  node tools/ai-engines.mjs --apply --from <引擎包目录>');
    say('引擎会解到 <安装根>\\engines（共享目录，升级版本不会失效）。');
    say('（没有 Node 的机器：直接用 7z 把 app/ 解到 <安装根>\\engines，');
    say('  把 root/runtime/py312 解到 <安装根>\\runtime\\py312，再改 engines\\diffsinger-env\\pyvenv.cfg 的 home。）');
  }
  if (!ok) process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write('\n x 构建失败：' + (err && err.stack ? err.stack : err) + '\n');
  process.exit(1);
});
