#!/usr/bin/env node
/**
 * NapCat 协议端「自我保全」小工具。
 *
 * 背景：上游 NapNeko/NapCatQQ 把代码和 release 都撤了（仓库只剩一个 README），
 * 之后不可能再从官方拉到任何版本。所以本地这份 snowluma/ 从"依赖"变成"资产"，
 * 必须能自己封存、自己校验、自己还原，并且在 QQ 自动升级后自己重建注入清单。
 *
 *   node tools/napcat-vault.mjs --check            # 体检：文件齐不齐 / 清单跟 QQ 对不对得上
 *   node tools/napcat-vault.mjs --seal             # 封存成 _backup/napcat-<版本>-<日期>.tgz + sha256
 *   node tools/napcat-vault.mjs --restore <tgz>    # 从封存包还原（先备份现存的）
 *   node tools/napcat-vault.mjs --trim             # 清掉非 win32 的原生库（98MB → 17MB）
 *   node tools/napcat-vault.mjs --qqnt             # 按本机 QQ 重生成 qqnt.json（只打印，不改）
 *   node tools/napcat-vault.mjs --qqnt --apply     # 真写，旧文件留 .bak-<时间戳>
 *
 * 只碰 snowluma/ 目录与 _backup/，不碰 data/，不碰 QQ 安装目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { findQQExecutable } from '../src/napcat-process.js';
import { detectQQVersion, buildPatchManifest, ensurePatchManifest } from '../src/napcat-manifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGV = process.argv.slice(2);
const has = (f) => ARGV.includes(f);
const argOf = (name, dflt) => {
  const i = ARGV.indexOf(name);
  return i >= 0 && ARGV[i + 1] && !ARGV[i + 1].startsWith('--') ? ARGV[i + 1] : dflt;
};

const say = (s = '') => process.stdout.write(s + '\n');
const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').replace(/\..*$/, '');
/** git-bash 的 tar 遇到 "D:\" 会当成远端主机名，统一转正斜杠并配 --force-local。 */
const forward = (p) => String(p).replace(/\\/g, '/');

/** 协议端目录：安装版由 QQ_AGENT_SNOWLUMA_DIR 指过来，开发树就是 ROOT/snowluma。 */
function snowlumaDir() {
  const fromEnv = String(process.env.QQ_AGENT_SNOWLUMA_DIR || '').trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  return path.join(ROOT, 'snowluma');
}

const BACKUP_DIR = path.join(ROOT, '_backup');

/**
 * 封存时剔除的东西：cache/（登录缓存）、logs/、guild*.db*（QQ 本地库残留）、
 * config/webui.json（里面有 WebUI token）。它们不该进包 —— 见 SEAL_ARGS。
 */
const SEAL_ARGS = [
  '--exclude=./cache', '--exclude=./logs',
  '--exclude=./guild*.db', '--exclude=./guild*.db-shm', '--exclude=./guild*.db-wal',
  '--exclude=./config/webui.json'
];

/** 协议端能不能跑，取决于这几个文件在不在。少一个就是"面板说已启动、3003 没人听"。 */
const REQUIRED = [
  ['napcat.mjs', 'NapCat 主程序（打包后的单文件）'],
  ['NapCatWinBootMain.exe', '注入引导器'],
  ['NapCatWinBootHook.dll', '注入 hook'],
  ['qqnt.json', '注入用的补丁清单（必须与本机 QQ 版本对齐）'],
  ['loadNapCat.js', 'QQ 侧入口，指向 napcat.mjs'],
  ['config/onebot11.json', 'OneBot 端口与 token'],
  ['native/packet/MoeHoo.win32.x64.node', '抓包后端原生库'],
  ['native/napi2native/napi2native.win32.x64.node', 'N-API 桥'],
];

function exists(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}
function sha256(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

/** 从 napcat.mjs 里抠版本号：它是打包产物，没有 package.json 可读。 */
function napcatVersion(dir) {
  const p = path.join(dir, 'napcat.mjs');
  if (!exists(p)) return '';
  const head = fs.readFileSync(p, 'utf8').slice(0, 400000);
  const m = /4\.\d+\.\d+/.exec(head) || /4\.\d+\.\d+/.exec(fs.readFileSync(p, 'utf8').slice(-400000));
  return m ? m[0] : '';
}

/**
 * 探测本机 QQ + 造清单：**共用 src/napcat-manifest.js**，不在这里另写一份。
 * 两份口径会漂：这里改对了、启动路径没改，就会出现"命令行说对齐了、面板起来还是哑的"。
 */
function detectQQ() {
  let qqExe = '';
  try { qqExe = findQQExecutable(process.env.QQ_PATH || ''); } catch { /* 忽略 */ }
  if (!qqExe) return { error: '找不到 QQ.exe（可设 QQ_PATH 环境变量指定）' };
  const d = detectQQVersion(qqExe);
  if (d.error) return { error: d.error };
  const built = buildPatchManifest(d);
  if (built.error) return { error: built.error };
  return { json: built.json, text: built.text, detected: d, qqExe };
}

function cmdCheck() {
  const dir = snowlumaDir();
  say('协议端目录：' + dir);
  if (!exists(dir)) { say('· 目录不存在'); return 2; }
  const ver = napcatVersion(dir);
  say('· NapCat 版本：' + (ver || '读不出来'));
  let bad = 0;
  for (const [rel, why] of REQUIRED) {
    const p = path.join(dir, rel);
    const ok = exists(p);
    if (!ok) bad++;
    say(`  ${ok ? '✓' : '✗'} ${rel}${ok ? '' : '  ← ' + why}`);
  }
  // qqnt.json 是否与本机 QQ 对齐
  const want = detectQQ();
  if (want.error) {
    say('· QQ 清单：' + want.error);
  } else {
    const cur = exists(path.join(dir, 'qqnt.json'))
      ? JSON.parse(fs.readFileSync(path.join(dir, 'qqnt.json'), 'utf8'))
      : {};
    const same = cur.main === want.json.main && cur.version === want.json.version;
    say(`· qqnt.json：当前 ${cur.version || '(缺)'} / 本机 QQ ${want.json.version} → ${same ? '对齐' : '不对齐（跑 --qqnt --apply）'}`);
    // 探测过程中发现的"还没装的更新包 / 账本落后"要摊出来：这两条都是
    // "今天对得上、明天 QQ 一重启就哑"的前兆。
    for (const note of want.detected.notes || []) say('  ⚠ ' + note);
    if (!same) bad++;
  }
  // 封存包
  const vaults = exists(BACKUP_DIR)
    ? fs.readdirSync(BACKUP_DIR).filter((f) => /^napcat-.*\.tgz$/.test(f))
    : [];
  say('· 封存包：' + (vaults.length ? vaults.join(', ') : '还没有（跑 --seal）'));
  if (!vaults.length) bad++;
  say(bad ? `结论：${bad} 项要处理` : '结论：齐了');
  return bad ? 1 : 0;
}

function cmdSeal() {
  const dir = snowlumaDir();
  if (!exists(dir)) { say('协议端目录不存在：' + dir); return 2; }
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const ver = napcatVersion(dir) || 'unknown';
  const out = path.join(BACKUP_DIR, `napcat-${ver}-${stamp().slice(0, 8)}.tgz`);
  say(`封存 ${dir} → ${out}`);
  // git-bash 的 GNU tar 会把 "D:\..." 当成远端主机（冒号），所以路径一律用正斜杠 + --force-local
  execFileSync('tar', [
    '--force-local',
    ...SEAL_ARGS,
    '-czf', forward(out), '-C', forward(dir), '.'
  ], { stdio: 'inherit' });
  const sum = sha256(out);
  fs.writeFileSync(out.replace(/\.tgz$/, '.sha256'), `${sum} *${path.basename(out)}\n`);
  say(`· sha256 ${sum}`);
  say(`· 体积 ${(fs.statSync(out).size / 1048576).toFixed(1)}MB`);
  say('还原：node tools/napcat-vault.mjs --restore ' + out);
  return 0;
}

function cmdRestore(tgz) {
  const dir = snowlumaDir();
  if (!tgz || !exists(tgz)) { say('用法：--restore <tgz 路径>'); return 2; }
  if (exists(dir)) {
    const keep = path.join(BACKUP_DIR, `snowluma-before-restore-${stamp()}`);
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    say(`先把现有目录挪走：${dir} → ${keep}`);
    try {
      fs.renameSync(dir, keep);
    } catch (e) {
      // 协议端还在跑时 QQ.exe 会锁着 native/*.node 与 napcat.mjs，rename 直接 EBUSY。
      say('挪不动：' + (e && e.message ? e.message : e));
      say('· 先把协议端关掉（面板 → 协议端 → 关闭，或关 QQ 进程），再重跑这条命令。');
      return 2;
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['--force-local', '-xzf', forward(tgz), '-C', forward(dir)], { stdio: 'inherit' });
  say('还原完成，接着跑 --check 复核');
  return 0;
}

/**
 * 非 win32 的原生库对本机毫无用处，但它们占了 51MB 里的 40MB+。
 * 逐个平台目录删（native/pty 下面还有 linux.x64/ 这种二级目录，必须递归）。
 */
function cmdTrim() {
  const dir = snowlumaDir();
  const nat = path.join(dir, 'native');
  if (!exists(nat)) { say('没有 native 目录'); return 2; }
  // 判据看整条相对路径：MoeHoo.win32.x64.node 里的 "win32" 在文件名上，
  // dpapi 的则在目录名上，两边都得算"要留"。
  const keepPath = /win32|\.dll$|\.exe$/i;
  let freed = 0;
  const gone = [];
  const walk = (p) => {
    for (const f of fs.readdirSync(p)) {
      const fp = path.join(p, f);
      const rel = path.relative(nat, fp).replace(/\\/g, '/');
      const st = fs.lstatSync(fp);
      if (st.isDirectory()) { walk(fp); continue; }
      if (keepPath.test(rel)) continue;
      freed += st.size;
      gone.push('native/' + rel);
      fs.rmSync(fp, { force: true });
    }
    // 删空的平台目录
    if (p !== nat && fs.readdirSync(p).length === 0) fs.rmdirSync(p);
  };
  walk(nat);
  for (const g of gone) say('  - ' + g);
  say(`回收 ${(freed / 1048576).toFixed(1)}MB（只删非 win32 的原生库；还原靠 --restore）`);
  return 0;
}

function cmdQqnt() {
  const dir = snowlumaDir();
  const got = detectQQ();
  if (got.error) { say(got.error); return 2; }
  const text = got.text;
  say('来源：' + got.detected.packageJson + `（判定依据：${got.detected.source}）`);
  say('目标：' + path.join(dir, 'qqnt.json'));
  for (const note of got.detected.notes || []) say('⚠ ' + note);
  say('--- 将要写入的内容 ---');
  say(text.trimEnd());
  if (!has('--apply')) {
    say('（只打印。确认无误加 --apply 真写；启动路径已会自动做这件事，这里只是手工复核用）');
    return 0;
  }
  // 写盘走共用函数：它已经处理了幂等、.bak 备份和失败返回，别在这里再写一遍。
  const r = ensurePatchManifest(dir, got.detected, { log: (line) => say(line), force: true });
  if (!r.ok) { say('写入失败：' + r.error); return 2; }
  say(r.changed ? `已写入（${r.from} → ${r.to}），旧文件留 ${path.basename(r.backup || '')}` : '已是最新，未改动');
  return 0;
}

const rc = has('--check') ? cmdCheck()
  : has('--seal') ? cmdSeal()
  : has('--restore') ? cmdRestore(argOf('--restore', ''))
  : has('--trim') ? cmdTrim()
  : has('--qqnt') ? cmdQqnt()
  : (say('用法：--check | --seal | --restore <tgz> | --trim | --qqnt [--apply]'), 0);
process.exit(rc);
