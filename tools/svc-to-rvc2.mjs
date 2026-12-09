#!/usr/bin/env node
/**
 * 把翻唱引擎从 Seed-VC 切到 RVC 胡桃（hutao_rvc2）。
 *
 * 为什么需要这个脚本：安装包**故意不动 data/**（那里有 API Key、聊天记录、记忆库），
 * 所以补丁升级只换程序代码，`data/config.json` 里的 `audio.svc` 还是老值 ——
 * 表现就是「代码更新了，但唱歌还是走 Seed-VC + 知更鸟」。
 *
 * 改的就是三个字段（`model` 绝对不要动，见下）：
 *   coverEngine : seedvc → rvc
 *   voiceModel  : robin / hutao → hutao_rvc2
 *   vcEngine    : seedvc → rvc      （只在它原来是 seedvc 时改）
 *
 * ★ `audio.svc.model` 是唱歌服务（svc-voice.js）的 `--model` spk，取值只有
 *   hutao / hutao-alt，**不是**翻唱用的 RVC 文件名。填 hutao_rvc2 会让 SVC 起不来。
 *
 * 用法：
 *   node tools/svc-to-rvc2.mjs                      # 自动找安装根（默认位置）
 *   node tools/svc-to-rvc2.mjs --root "D:\some\root"
 *   node tools/svc-to-rvc2.mjs --dry-run            # 只打印，不写
 *   node tools/svc-to-rvc2.mjs --revert             # 改回 Seed-VC（coverEngine=seedvc / voiceModel=robin）
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d = '') => {
  const i = argv.indexOf(f);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const DRY = has('--dry-run');
const REVERT = has('--revert');

function candidateRoots() {
  const out = [];
  const explicit = val('--root', '');
  if (explicit) out.push(explicit);
  const local = process.env.LOCALAPPDATA;
  if (local) out.push(path.join(local, 'Programs', 'QQAgent'));
  out.push(path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'QQAgent'));
  // 从本脚本位置推断：<root>/versions/<v>/app/tools/ → 上溯 4 层
  try {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    out.push(path.resolve(here, '..', '..', '..', '..'));
  } catch { /* 忽略 */ }
  return out;
}

function findRoot() {
  for (const r of candidateRoots()) {
    if (r && fs.existsSync(path.join(r, 'data', 'config.json'))) return r;
  }
  return '';
}

const root = findRoot();
if (!root) {
  console.error('没找到安装根（需要 <root>/data/config.json）。用 --root 指定。');
  process.exit(2);
}

const cfgPath = path.join(root, 'data', 'config.json');
const raw = fs.readFileSync(cfgPath, 'utf8');
let cfg;
try {
  cfg = JSON.parse(raw);
} catch (e) {
  console.error('config.json 不是合法 JSON：' + e.message);
  process.exit(3);
}

const svc = cfg?.audio?.svc;
if (!svc || typeof svc !== 'object') {
  console.error('config.json 里没有 audio.svc 段');
  process.exit(4);
}

// 目标模型必须真的存在，否则切过去就是「唱歌直接失败」
const modelsDir = path.join(root, 'engines', 'rvc', 'models');
if (!REVERT && fs.existsSync(modelsDir)) {
  const pth = path.join(modelsDir, 'hutao_rvc2.pth');
  const idx = path.join(modelsDir, 'hutao_rvc2.index');
  if (!fs.existsSync(pth)) {
    console.error(`缺模型 ${pth} —— 先把 rvc-train\\exports\\hutao_rvc2.pth 放进 rvc\\models\\`);
    process.exit(5);
  }
  if (!fs.existsSync(idx)) {
    console.warn(`⚠ 缺索引 ${idx} —— 能跑，但 index_rate 不生效（换声会弱一截）`);
  }
}

const before = {
  coverEngine: svc.coverEngine,
  voiceModel: svc.voiceModel,
  vcEngine: svc.vcEngine,
  model: svc.model,
};

if (REVERT) {
  svc.coverEngine = 'seedvc';
  svc.voiceModel = 'robin';
  if (svc.vcEngine === 'rvc') svc.vcEngine = 'seedvc';
} else {
  svc.coverEngine = 'rvc';
  svc.voiceModel = 'hutao_rvc2';
  if (svc.vcEngine === 'seedvc') svc.vcEngine = 'rvc';
  // model 保持原样：它是 SVC 的 spk，不是翻唱模型名
  if (svc.model === 'hutao_rvc2') {
    console.warn('⚠ audio.svc.model 是 hutao_rvc2 —— 这是 SVC 的 spk，会被改回 hutao');
    svc.model = 'hutao';
  }
}

const after = {
  coverEngine: svc.coverEngine,
  voiceModel: svc.voiceModel,
  vcEngine: svc.vcEngine,
  model: svc.model,
};

const changed = Object.keys(after).filter((k) => before[k] !== after[k]);

console.log('安装根 ' + root);
console.log('配置   ' + cfgPath);
console.log('改前   ' + JSON.stringify(before));
console.log('改后   ' + JSON.stringify(after));

if (!changed.length) {
  console.log('\n已经是目标状态，不需要改。');
  process.exit(0);
}

if (DRY) {
  console.log('\n--dry-run：没写盘。');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
const bak = cfgPath + '.bak-' + stamp;
fs.copyFileSync(cfgPath, bak);
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

console.log('\n✅ 已写入（备份 ' + path.basename(bak) + '）');
console.log('改动 ' + changed.join(', '));
console.log('\n下一步：重启 QQ Agent 才生效（老进程还拿着旧 cfg）。');
console.log('   Get-Process "QQ Agent" -ErrorAction SilentlyContinue | Stop-Process -Force');
