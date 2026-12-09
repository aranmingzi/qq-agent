#!/usr/bin/env node
/**
 * 一键取证（学 Estrella diag.mjs，2026-11-02）—— 把"排查根因需要的全部证据"
 * 收进一个文本文件，让用户发一份文件代替十张截图。
 *
 * 收集什么（每节都对应真实排查场景）：
 *   ① 环境/版本 —— 排障第一问永远是"你跑的是哪个包、哪次构建"。BUILD-INFO.txt
 *      在就抄它（机器生成，权威）；不在只能报 package.json（可能是手工改过的）。
 *   ② 配置健康 —— loadConfig 的 integrity（损坏/备份恢复/身份闸），API Key 只报
 *      "配置了没有"，不抄正文。
 *   ③ 启动失败计数 —— boot-failures.json（P2-8）：连续失败是"新版回归"的信号。
 *   ④ 端口与进程 —— 3210-3219 有没有在听、锁文件里的 pid。
 *   ⑤ 数据面 —— data/ 顶层 JSON 的状态（ok/missing/corrupt/备份池），损坏的点名。
 *   ⑥ 备份池 —— config-backup-N.json 的时间与可用性（自动恢复依赖它）。
 *
 * ⚠️ 纪律（照搬 Estrella）：
 *   · **只读，不写任何运行态文件**：不改配置、不起停进程，只收集与打包。
 *     诊断工具自己不能成为新的故障源。
 *   · **不收集凭据正文**：apiKey/accessToken 只记"有没有、几位长"，不抄值。
 *   · 日志尾只取末 50 行（够看"最后发生了什么"，不会把整份日志倒进报告）。
 *
 * 用法：node scripts/diag.mjs [--out <文件>] [--tail <行数>]
 * 输出：默认 diag-report-<时间戳>.txt 写在安装根（开发树里就是工程根）；控制台同步打印。
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { verifyPayload } from '../src/verify-payload.js';
import {
  readPackageInfo, compareVersions, versionsDirOf, programRootOf, VERSIONS_DIR, PROGRAM_SUBDIR,
} from '../src/install-layout.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 版本化安装后，这份 diag.mjs 住在 <安装根>/versions/<v>/app/scripts/ 里。
 * 直接拿 ROOT 当安装根会得出三句假话：「指针读不到」「没有 versions/」「开发树运行」，
 * data/ 也会指到版本目录里那个不存在的 data/ —— 于是每台装好的机器都报一片红灯，
 * 真红灯反而被稀释。判据看结构，不看环境变量（用户手敲 node 跑 diag 时没人给他设 env）：
 *   ROOT 叫 app、它的祖父叫 versions、再上一层的 runtime/electron 真的在。
 */
function inferInstallRoot(programDir) {
  if (path.basename(programDir) !== PROGRAM_SUBDIR) return '';
  const versionDir = path.dirname(programDir);
  const versionsDir = path.dirname(versionDir);
  if (path.basename(versionsDir) !== VERSIONS_DIR) return '';
  // 版本目录名必须与程序目录里 package.json 的 version 对得上：只认结构会让任何
  // 恰好叫 app 的目录都可能被当成装机树，而"名字与内容一致"是安装器自己定的判据。
  const info = readPackageInfo(programDir);
  if (!info || compareVersions(info.version, path.basename(versionDir)) !== 0) return '';
  const installRoot = path.dirname(versionsDir);
  if (!fs.existsSync(path.join(installRoot, 'runtime', 'electron'))) return '';
  return installRoot;
}

const INSTALL_ROOT = process.env.QQAGENT_INSTALL_ROOT || inferInstallRoot(ROOT) || ROOT;
const INSTALL_ROOT_FROM = process.env.QQAGENT_INSTALL_ROOT
  ? 'QQAGENT_INSTALL_ROOT'
  : INSTALL_ROOT === ROOT ? '开发树（程序目录就是根）' : '按 versions/<v>/app 结构反推';
const DATA_DIR = process.env.QQ_AGENT_DATA_DIR || path.join(INSTALL_ROOT, 'data');

const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const TAIL_N = Math.max(10, Math.min(200, Number(argOf('--tail', 50)) || 50));
// 默认写到安装根而不是程序目录：装好之后程序目录是 versions/<v>/app，
// 往里丢文件等于污染"这一版"，而安装根才是人和报告该待的地方。
const OUT_FILE = argOf('--out', path.join(INSTALL_ROOT, `diag-report-${stamp()}.txt`));

const lines = [];
const say = (s = '') => { lines.push(s); console.log(s); };
const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function head(title) { say(''); say('═'.repeat(72)); say(title); say('═'.repeat(72)); }

function tail(file, n = TAIL_N) {
  try {
    const txt = fs.readFileSync(file, 'utf8');
    const arr = txt.split(/\r?\n/);
    return arr.slice(Math.max(0, arr.length - n)).join('\n');
  } catch (e) {
    return `（读不到：${e.message}）`;
  }
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    const done = (v) => { try { s.destroy(); } catch { /* 已断 */ } resolve(v); };
    s.setTimeout(1500, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** 凭据字段的安全摘要：有/无 + 长度，永不抄正文。 */
function secretSummary(v) {
  const s = String(v ?? '');
  if (!s) return '未配置';
  return `已配置（${s.length} 字符）`;
}

async function main() {
  // ── ① 环境/版本 ──────────────────────────────────────────────────────
  head('① 环境 / 版本');
  say(`系统           ${process.platform} ${process.arch}`);
  say(`Node           ${process.version}`);
  say(`工程根         ${ROOT}`);
  say(`数据目录       ${DATA_DIR}${DATA_DIR === path.join(ROOT, 'data') ? '' : '（已重定向，不是程序目录里的 data/）'}`);
  if (INSTALL_ROOT !== ROOT) say(`安装根         ${INSTALL_ROOT}（版本化安装：程序目录只是其中一版）`);

  let version = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    version = String(pkg?.version || '');
    say(`package.json   v${version}`);
  } catch (e) { say(`package.json   **读不到**：${e.message}`); }

  // BUILD-INFO.txt 在安装根，不在版本程序目录里 —— 只认 ROOT 的话，
  // 每台装好的机器都会看到"这份包是旧构建"，又是一盏假红灯。
  const BUILD_INFO = [path.join(INSTALL_ROOT, 'BUILD-INFO.txt'), path.join(ROOT, 'BUILD-INFO.txt')]
    .find((p) => exists(p)) || '';
  if (BUILD_INFO) {
    say(`BUILD-INFO     在（装机包的权威构建信息）：${path.relative(INSTALL_ROOT, BUILD_INFO) || 'BUILD-INFO.txt'}`);
    say(tail(BUILD_INFO, 20));
  } else {
    say('BUILD-INFO     **不在** —— 开发树运行或旧版安装包（<2026-11-02 构建）。');
    say('  对外分发包一定带它；装机后没有它，说明这份包是旧构建。');
  }

  // ── ② 配置健康（不抄凭据正文）────────────────────────────────────────
  head('② 配置健康');
  const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
  const cfgStatus = { status: 'missing', identity: [], api: {}, persona: {} };
  try {
    const text = fs.readFileSync(CONFIG_FILE, 'utf8');
    const data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    cfgStatus.status = 'ok';
    cfgStatus.api = {
      baseUrl: data?.api?.baseUrl || '',
      apiKey: secretSummary(data?.api?.apiKey),
      model: data?.api?.model || '',
    };
    cfgStatus.persona = {
      botName: data?.persona?.botName || '',
      roleTextLen: String(data?.persona?.roleText || '').length,
      masterQQ: data?.persona?.masterQQ ? '已配置' : '未配置',
    };
    const allow = data?.allow || {};
    say(`config.json    ok`);
    say(`  api.baseUrl  ${cfgStatus.api.baseUrl || '(空)'}`);
    say(`  api.apiKey   ${cfgStatus.api.apiKey}`);
    say(`  api.model    ${cfgStatus.api.model || '(空)'}`);
    say(`  persona      ${cfgStatus.persona.botName || '(无名)'} · roleText ${cfgStatus.persona.roleTextLen} 字 · masterQQ ${cfgStatus.persona.masterQQ}`);
    say(`  白名单       groups=${(allow.groups || []).length} 个 · private=${(allow.private || []).length} 个 · ${allow.allowAllWhenEmpty ? '**allowAllWhenEmpty=true（全放行）**' : '空时拒绝'}`);
    if (String(data?.persona?.roleText || '').length < 40) say('  ⚠️ roleText 过短 —— 身份闸会报警（疑似被清空/截断）');
  } catch (e) {
    cfgStatus.status = fs.existsSync(CONFIG_FILE) ? 'corrupt' : 'missing';
    say(`config.json    **${cfgStatus.status}**：${e.message}`);
    say(`  损坏文件       ${fs.existsSync(CONFIG_FILE) ? '在原位（未隔离——进程没跑过）' : '不存在（首次启动？）'}`);
    const corrupts = exists(DATA_DIR) ? (fs.readdirSync(DATA_DIR).filter((f) => f.includes('.corrupt-'))) : [];
    if (corrupts.length) say(`  隔离档         ${corrupts.slice(-5).join('、')}`);
  }

  // ── ③ 启动失败计数（P2-8）────────────────────────────────────────────
  head('③ 启动失败计数（boot-failures.json）');
  const BOOT_STATE = path.join(DATA_DIR, 'boot-failures.json');
  try {
    const st = JSON.parse(fs.readFileSync(BOOT_STATE, 'utf8'));
    say(`failures       ${st.failures}`);
    say(`lastVersion    ${st.lastVersion || '(无)'}`);
    if (st.lastGoodVersion) say(`lastGood       ${st.lastGoodVersion}（${st.lastGoodAt || '?'}）`);
    if (Number(st.failures) >= 2) say('  ⚠️ **连续 2 次以上启动失败 —— 新版回归的典型信号，重启救不了。**');
  } catch {
    say(BOOT_STATE && exists(BOOT_STATE) ? '（读不了）' : '（无记录 —— 正常启动过，或旧版运行）');
  }

  // ── ④ 端口与实例锁 ───────────────────────────────────────────────────
  head('④ 端口（3210-3219）与实例锁');
  for (let port = 3210; port <= 3219; port += 1) {
    const open = await portOpen(port);
    if (open) say(`  :${port} 在听`);
  }
  say(exists(path.join(DATA_DIR, 'instance.lock'))
    ? `instance.lock  在（上/当前实例持有）`
    : 'instance.lock  无（当前没有实例活着）');
  const cur = version ? `（当前程序 v${version}）` : '';
  say(`对照           ${cur}`);

  // ── ⑤ 数据面状态扫描 ─────────────────────────────────────────────────
  head('⑤ data/ 顶层 JSON 状态');
  if (!exists(DATA_DIR)) { say('（data/ 不存在）'); }
  else {
    const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.json') && !f.startsWith('config-backup-'));
    let ok = 0, bad = 0;
    const badList = [];
    for (const f of files.slice(0, 200)) {
      try { JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8')); ok += 1; }
      catch { bad += 1; badList.push(f); }
    }
    say(`解析通过       ${ok} 个`);
    say(`解析失败       ${bad} 个${badList.length ? ` —— ${badList.slice(0, 10).join('、')}${badList.length > 10 ? ' …' : ''}` : ''}`);
    const corrupts = fs.readdirSync(DATA_DIR).filter((f) => f.includes('.corrupt-'));
    say(`隔离档         ${corrupts.length} 个${corrupts.length ? `（最近：${corrupts.slice(-3).join('、')}）` : ''}`);
  }

  // ── ⑥ 配置备份池（P2-8 自动恢复依赖它）───────────────────────────────
  head('⑥ 配置备份池（config-backup-N.json）');
  let backups = 0;
  for (let n = 0; n < 5; n += 1) {
    const p = path.join(DATA_DIR, `config-backup-${n}.json`);
    if (!exists(p)) continue;
    backups += 1;
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      const mtime = fs.statSync(p).mtime.toISOString();
      say(`  backup-${n}    ok · ${data?.persona?.botName || '(无人设)'} · ${mtime}`);
    } catch (e) {
      say(`  backup-${n}    **坏**（${e.message}）`);
    }
  }
  if (!backups) say('  （空 —— 旧版运行或从未成功保存过配置。损坏时将直接回落出厂默认）');

  // ── ⑦ 日志尾 ─────────────────────────────────────────────────────────
  head('⑦ 关键日志尾（' + TAIL_N + ' 行）');
  const eventLog = path.join(DATA_DIR, 'event-log.jsonl');
  say('— data/event-log.jsonl —');
  say(tail(eventLog));
  const changesLog = path.join(DATA_DIR, 'config-changes.jsonl');
  say('— data/config-changes.jsonl（白名单审计，末 20 行）—');
  say(tail(changesLog, 20));

  // ── ⑧ 安装布局（版本化：指针 / 版本目录 / 共享运行时）──────────────────
  // 版本化安装后，"你跑的是哪一版"不等于"安装根里放的是什么"：
  // current.json 指哪版、那一版还在不在、共享运行时在不在 —— 三件事分开看。
  head('⑧ 安装布局（current.json / versions / runtime）');
  const CURRENT_FILE = path.join(INSTALL_ROOT, 'current.json');
  const INSTALL_FILE = path.join(INSTALL_ROOT, 'install.json');
  say(`安装根         ${INSTALL_ROOT}`);
  say(`安装根来源     ${INSTALL_ROOT_FROM}`);
  const readJsonMaybe = (file) => {
    try { return { ok: true, data: JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }; }
    catch (error) { return { ok: false, error: error.code === 'ENOENT' ? '不存在' : error.message }; }
  };
  const curInfo = readJsonMaybe(CURRENT_FILE);
  if (!curInfo.ok) {
    say(`指针           **读不到**（${curInfo.error}）—— 开发树运行属正常；装机后出现这行 = 启动器会退回扫目录找版本`);
  } else {
    const c = curInfo.data || {};
    say(`指针           current=${c.current || '(空)'} previous=${c.previous || '(无)'} health=${c.health || '(空)'} failures=${c.failures ?? '(空)'}`);
    say(`指针时间       ${c.updatedAt || '(空)'}`);
  }
  const insInfo = readJsonMaybe(INSTALL_FILE);
  if (insInfo.ok) {
    const i = insInfo.data || {};
    say(`安装记录       appId=${i.appId || '(空)'} layout=${i.layout || '(空)'} version=${i.version || '(空)'} installedAt=${i.installedAt || '(空)'}`);
  } else {
    say(`安装记录       （${insInfo.error}）`);
  }
  const versionsDir = versionsDirOf(INSTALL_ROOT);
  if (exists(versionsDir)) {
    let dirs = [];
    try { dirs = fs.readdirSync(versionsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); }
    catch (error) { say(`版本目录       读不了：${error.message}`); }
    dirs.sort();
    say(`版本目录       ${dirs.length} 个${dirs.length ? '：' + dirs.join(', ') : ''}`);
    // 指针指的版本必须真的在盘上 —— 指针与目录不一致是"启动器会救你一次"的场景，
    // 但前提是上一版还在；两版都没了就只能重装。
    const watched = [curInfo.ok ? curInfo.data?.current : '', curInfo.ok ? curInfo.data?.previous : ''].filter(Boolean);
    for (const v of watched) {
      const okDir = exists(path.join(programRootOf(INSTALL_ROOT, v), 'package.json'));
      say(`  指针版本     ${v} —— ${okDir ? '目录在' : '**目录缺失**（回退会失败）'}`);
    }
    for (const v of dirs) {
      if (watched.includes(v)) continue;
      say(`  孤儿版本     ${v}（启动器启动成功后按 KEEP_VERSIONS 清理）`);
    }
  } else {
    say('版本目录       （没有 versions/ —— 开发树或旧式扁平安装）');
  }
  const installed = curInfo.ok || exists(versionsDir);
  const RUNTIME_EXE = path.join(INSTALL_ROOT, 'runtime', 'electron', 'QQ Agent.exe');
  // 开发树里 runtime/ 与 launcher/ 本来就不存在（那是装机后才有的东西），别拿它们报假红灯。
  say(`共享运行时     ${exists(RUNTIME_EXE) ? 'runtime/electron/QQ Agent.exe 在' : installed ? '**缺失** —— 装是装上了，起不来' : '（开发树没有 runtime/，正常）'}`);
  const LAUNCHER = path.join(INSTALL_ROOT, 'launcher', 'QQAgent.vbs');
  say(`启动器         ${exists(LAUNCHER) ? 'launcher/QQAgent.vbs 在' : installed ? '**缺失** —— 双击没有入口' : '（开发树直接 electron . 启动，不需要）'}`);
  const launchLog = path.join(INSTALL_ROOT, 'data', 'launcher-launch.log');
  if (exists(launchLog)) {
    say('— data/launcher-launch.log（末 15 行）—');
    say(tail(launchLog, 15));
  } else {
    say('启动日志       （没有 launcher-launch.log —— 还没从快捷方式启动过）');
  }

  // ── ⑨ 载荷完整性（Ed25519 + SHA256 清单）──────────────────────────────
  head('⑨ 载荷完整性（payload-manifest）');
  // 版本化安装时清单描述的是整个安装根（含 versions/<v>/app/），核的是根。
  // 装机包出现「无有效签名」= 载荷被动过；但开发树里没清单是正常的，
  // 所以判据不是"有没有清单"，而是"这棵树是不是装机树"。
  const vp = await verifyPayload(INSTALL_ROOT);
  if (!vp.signed) {
    say(`状态           **无有效签名** —— ${vp.reason || '未知原因'}`);
    say('  开发树运行（源码里没带清单）是正常现象；装机包出现这行 = 载荷被动过。');
  } else if (vp.ok) {
    say(`状态           ok（${vp.total} 个文件逐一核对通过）`);
  } else {
    say(`状态           **不一致** —— ${vp.reason || '哈希核对失败'}`);
    for (const m of (vp.mismatched || []).slice(0, 20)) say(`  被改文件       ${m}`);
    if ((vp.mismatched || []).length > 20) say(`  … 共 ${vp.mismatched.length} 个文件不一致`);
  }

  // ── 收尾 ─────────────────────────────────────────────────────────────
  head('报告结束');
  say(`生成时间       ${new Date().toISOString()}`);
  say(`这份报告       ${OUT_FILE}`);
  say('把它整个发给排障的人即可 —— 报告不含任何密钥正文。');

  fs.writeFileSync(OUT_FILE, lines.join('\n') + '\n', 'utf8');
  console.error(`\n报告已写出：${OUT_FILE}`);
}

main().catch((e) => {
  console.error('diag 失败：', e);
  process.exit(1);
});
