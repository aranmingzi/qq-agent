// 从开发树的 data/config.json 取密钥，填回"已安装实例"的 data/config.json。
//
// 背景：补丁/完整包的 data/config.json 是脱敏出厂种子（apiKey 全清空），
// 安装器对已存在的 data 目录保护得很好；但只要走到"恢复出厂配置"或
// sanitizeStageConfig 那条路，真实实例的密钥就会被清成空串。
// 密钥真身一直在开发树 C:\QQAgent\data\config.json 里，所以补回来是确定性的。
//
// 用法：
//   node tools/restore-api-keys.mjs                       # 默认：开发树 → 默认安装根
//   node tools/restore-api-keys.mjs --to <安装根>
//   node tools/restore-api-keys.mjs --from <源config.json> --to <安装根> --dry-run
//
// 只碰「密钥类字段」，其余配置一个字不动；写入前自动备份成
// data/config-before-keyfill-<时间戳>.json。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const args = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const has = (name) => args.includes(name);

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const FROM = path.resolve(argOf('--from', path.join(ROOT, 'data', 'config.json')));
const TO_ROOT = path.resolve(
  argOf('--to', path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'QQAgent'))
);
const TO = path.join(TO_ROOT, 'data', 'config.json');
const DRY = has('--dry-run');

const SECRET = /^(apiKey|accessToken|httpAccessToken|token|secret|password|appSecret|authToken)$/i;
const mask = (v) =>
  typeof v === 'string' ? (v ? `${v.slice(0, 4)}…${v.slice(-4)} len=${v.length}` : '空') : JSON.stringify(v);

for (const [label, p] of [['源', FROM], ['目标', TO]]) {
  if (!fs.existsSync(p)) {
    console.error(`x ${label}不存在：${p}`);
    process.exit(1);
  }
}

const src = JSON.parse(fs.readFileSync(FROM, 'utf8'));
const dst = JSON.parse(fs.readFileSync(TO, 'utf8'));

const filled = [];
const alreadySame = [];
const stillEmpty = [];
const conflicts = [];

/**
 * 只沿 dst 的结构走，不使用 src 的额外节点 ——
 * 这样源里多出来的字段（比如开发树专有的 masterQQ）不会被带进目标。
 */
function fillInPlace(dstNode, srcNode, trail) {
  if (dstNode === null || typeof dstNode !== 'object' || srcNode === null || typeof srcNode !== 'object') return;
  for (const key of Object.keys(dstNode)) {
    const here = trail ? `${trail}.${key}` : key;
    const dv = dstNode[key];
    const sv = srcNode?.[key];
    if (Array.isArray(dv)) {
      if (!Array.isArray(sv)) continue;
      // providers 这类数组按 id 对齐，对不上再退回同索引
      const srcById = new Map(
        sv.filter((x) => x && typeof x === 'object' && x.id).map((x) => [x.id, x])
      );
      dv.forEach((item, i) => {
        const mate = (item && item.id && srcById.get(item.id)) || sv[i];
        fillInPlace(item, mate, `${here}[${i}${item?.id ? ' ' + item.id : ''}]`);
      });
      continue;
    }
    if (SECRET.test(key)) {
      if (typeof dv === 'string' && dv && dv === sv) { alreadySame.push(here); continue; }
      if (typeof sv !== 'string' || !sv) { stillEmpty.push(here); continue; }
      if (typeof dv === 'string' && dv && dv !== sv) {
        // 目标已经有值且和源不同：不静默覆盖，列出来让人决定
        conflicts.push(`${here}  目标=${mask(dv)}  源=${mask(sv)}`);
        continue;
      }
      dstNode[key] = sv;
      filled.push(`${here}  ${mask(sv)}`);
      continue;
    }
    fillInPlace(dv, sv, here);
  }
}

fillInPlace(dst, src, '');

console.log(`源：${FROM}`);
console.log(`目标：${TO}`);
console.log(`\n已填入 ${filled.length} 项：`);
for (const f of filled) console.log('  + ' + f);
if (alreadySame.length) {
  console.log(`\n本来就是对的 ${alreadySame.length} 项：`);
  for (const f of alreadySame) console.log('  = ' + f);
}
if (stillEmpty.length) {
  console.log(`\n源里也是空、跳过的 ${stillEmpty.length} 项：`);
  for (const f of stillEmpty) console.log('  · ' + f);
}
if (conflicts.length) {
  console.log(`\n⚠ 目标已有不同的值，未覆盖 ${conflicts.length} 项（确要覆盖就先把目标那项清空）：`);
  for (const f of conflicts) console.log('  ! ' + f);
}

if (DRY) {
  console.log('\n--dry-run：没有写文件。');
  process.exit(conflicts.length ? 2 : 0);
}

if (!filled.length) {
  console.log('\n没有需要改的字段，文件保持原样。');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = path.join(path.dirname(TO), `config-before-keyfill-${stamp}.json`);
fs.copyFileSync(TO, backup);
fs.writeFileSync(TO, JSON.stringify(dst, null, 2) + '\n', 'utf8');

console.log(`\n备份：${backup}`);
console.log(`+ 已写回 ${TO}`);
console.log('\n下一步：重启实例让新配置生效（老进程还拿着旧 cfg）：');
console.log('  Get-Process "QQ Agent" | Stop-Process -Force');
console.log(`  wscript "${path.join(TO_ROOT, 'launcher', 'QQAgent.vbs')}"`);
console.log('  然后 POST http://127.0.0.1:3210/api/providers/test-all 复核（脚本会打印 okCount）');
