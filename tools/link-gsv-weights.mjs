// 把 voice-state/gsv-registry.json 里登记的权重，硬链接进 GPT-SoVITS 引擎自己的
// GPT_weights_<版本>/ 和 SoVITS_weights_<版本>/ 目录。
//
// 为什么要这一步：
//   QQ Agent 侧（src/gpt-sovits.js）按注册表里的绝对路径喂 api_v2.py，权重放哪都行。
//   但 webui.py（:9874，训练/推理面板）的下拉框只扫引擎目录下的
//   GPT_weights_v2ProPlus/ 这类固定路径 —— 权重留在 gpt-sovits-models/ 下它就看不见，
//   于是「训练页里换个音色试听」这条路是断的。
//
// 为什么用硬链接而不是复制：
//   三个 v2ProPlus/v4 包合计 ~850MB。硬链接（NTFS，同一卷）零字节开销，
//   且引擎那边删文件不影响原型 —— 复制的话每次同步都要多占一份。
//   跨卷/非 NTFS 时才回退成复制。
//
// 用法：node tools/link-gsv-weights.mjs [--keys nahida,robin,sparkle] [--dry-run]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = path.join(ROOT, 'gpt-sovits-app', 'GPT-SoVITS-v2pro-20250604');
const REGISTRY = path.join(ROOT, 'voice-state', 'gsv-registry.json');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const keysArg = args.indexOf('--keys');
const onlyKeys = keysArg >= 0 && args[keysArg + 1] ? args[keysArg + 1].split(',').map((s) => s.trim()).filter(Boolean) : null;

if (!fs.existsSync(APP_DIR)) {
  console.error('找不到引擎目录：' + APP_DIR);
  process.exit(4);
}
if (!fs.existsSync(REGISTRY)) {
  console.error('找不到声库注册表：' + REGISTRY + '\n先跑 node tools/gen-voice-registry.mjs');
  process.exit(4);
}

const registry = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
const entries = Array.isArray(registry) ? registry : (registry.voices || []);
const targets = onlyKeys ? entries.filter((e) => onlyKeys.includes(e.key)) : entries;

let made = 0;
let skipped = 0;
let failed = 0;

for (const entry of targets) {
  const key = entry.key;
  const version = entry.version;
  if (!version) { console.log(`  - ${key}：注册表没有 version，跳过`); failed += 1; continue; }
  const pairs = [
    { rel: entry.gpt, dir: path.join(APP_DIR, `GPT_weights_${version}`), kind: 'GPT' },
    { rel: entry.sovits, dir: path.join(APP_DIR, `SoVITS_weights_${version}`), kind: 'SoVITS' },
  ];
  for (const { rel, dir, kind } of pairs) {
    if (!rel) { console.log(`  - ${key}/${kind}：注册表缺路径`); failed += 1; continue; }
    // 注册表里是 posix 风格的相对路径（gpt-sovits-models/xxx/yyy.ckpt）
    const src = path.join(ROOT, ...rel.split('/'));
    const dst = path.join(dir, path.basename(src));
    if (!fs.existsSync(src)) { console.log(`  ! ${key}/${kind}：源文件不存在 ${src}`); failed += 1; continue; }
    if (fs.existsSync(dst)) { skipped += 1; continue; }
    if (dryRun) { console.log(`  ~ 会建 ${version}/${path.basename(src)}`); continue; }
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.linkSync(src, dst);
      console.log(`  + ${version}/${path.basename(src)}`);
      made += 1;
    } catch (error) {
      // EXDEV（跨卷）/ EPERM（非 NTFS）：退回复制，功能优先
      try {
        fs.copyFileSync(src, dst);
        console.log(`  + ${version}/${path.basename(src)}（复制，硬链接不可用：${error.code}）`);
        made += 1;
      } catch (copyError) {
        console.log(`  ! ${key}/${kind}：建链和复制都失败 ${copyError.message}`);
        failed += 1;
      }
    }
  }
}

console.log('');
console.log(`链接 ${made} 个，已存在 ${skipped} 个，失败 ${failed} 个`);
console.log('目标目录：' + APP_DIR);
process.exit(failed > 0 ? 2 : 0);
