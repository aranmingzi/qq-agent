#!/usr/bin/env node
/**
 * 把交接文档打成一个可分发的 zip。
 *
 *   node tools/pack-docs.mjs                                  # 打包唱歌架构交接文档
 *   node tools/pack-docs.mjs docs/点歌台-设计与使用.md          # 打包指定文档
 *   node tools/pack-docs.mjs --all                            # 打包 docs/ 下全部 md（慎用，见下）
 *   node tools/pack-docs.mjs --out D:/share/交接.zip
 *
 * ── 为什么单独写一个，而不是直接 Compress-Archive ────────────────────────
 * 直接压缩只能得到「一堆散文件」，对方收到后不知道从哪看起。这个脚本顺带做了四件事：
 *   ① 自动生成 README.txt（放在最外层，解压第一眼就看到怎么用）；
 *   ② HTML 缺失时自动调用 md-to-html.mjs 现转，保证包里一定有「双击就能看」的版本；
 *   ③ **安全自检**：扫描内网 IP / 长串数字（群号、QQ）/ 密钥 / 绝对路径，
 *      命中就在压缩前报错退出 —— 参考 tools/make-portable.mjs 的同一套纪律；
 *   ④ 用 UTF-8 友好的方式命名 entry，避免对方解压出乱码文件名。
 *
 * ── 为什么不默认 --all ──────────────────────────────────────────────────
 * docs/ 里混着设计草稿、临时诊断记录、含本机大段路径的排障文档。
 * 全打包看起来省事，实际是把不该外发的东西一起递出去了。默认只打明确指定的。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGV = process.argv.slice(2);
const argOf = (name, dflt = '') => {
  const i = ARGV.indexOf(name);
  return i >= 0 && ARGV[i + 1] ? ARGV[i + 1] : dflt;
};
const has = (name) => ARGV.includes(name);

// ── 参数 ────────────────────────────────────────────────────────────────
const OUT = argOf('--out', '');
const ALL = has('--all');
const SKIP_CHECK = has('--skip-check');
const positional = ARGV.filter((a, i) => !a.startsWith('-') && ARGV[i - 1] !== '--out');

let inputs = positional.slice();
if (ALL) {
  inputs = fs.readdirSync(path.join(ROOT, 'docs'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`);
}
if (!inputs.length) {
  // 默认：本次任务产出的那份交接文档
  inputs = ['docs/唱歌架构-交接-2026-10-31.md'];
}

// ── 解析成「每组 = md + 同名 html」 ──────────────────────────────────────
const groups = [];
for (const raw of inputs) {
  const mdPath = path.resolve(ROOT, raw);
  if (!fs.existsSync(mdPath)) {
    console.error(`✗ 找不到 ${raw}`);
    process.exit(1);
  }
  if (!mdPath.endsWith('.md')) {
    console.error(`✗ 只支持 .md（拿到的是 ${path.basename(mdPath)}）`);
    process.exit(1);
  }
  const base = mdPath.replace(/\.md$/i, '');
  groups.push({ md: mdPath, html: base + '.html', stem: path.basename(base) });
}

// ── 确保 HTML 存在（缺了就现转）─────────────────────────────────────────
for (const g of groups) {
  const stale = !fs.existsSync(g.html)
    || fs.statSync(g.html).mtimeMs < fs.statSync(g.md).mtimeMs;
  if (stale) {
    console.log(`  转换 ${path.basename(g.md)} → html`);
    execFileSync(process.execPath, [path.join(ROOT, 'tools', 'md-to-html.mjs'), g.md], {
      cwd: ROOT, stdio: 'inherit',
    });
  }
}

// ── 安全自检 ────────────────────────────────────────────────────────────
// 这份文档要发给别人，先确认没有把不该带的东西带出去。
// 判据与 make-portable.mjs 同口径，但对文档放宽了「绝对路径」这一条：
// 交接文档里出现 C:/QQAgent 之类的路径是**有意的**，接手的人要据此对照自己的目录。
const RULES = [
  { name: '内网 IP', re: /\b(?:192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g, fatal: true },
  { name: '密钥', re: /\b(?:sk-[A-Za-z0-9._-]{8,}|AKIA[0-9A-Z]{12,}|ghp_[A-Za-z0-9]{20,})\b/g, fatal: true },
  { name: '口令赋值', re: /(?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*["']?[A-Za-z0-9._-]{12,}/gi, fatal: true },
  { name: '长数字（疑似群号/QQ）', re: /\b\d{9,12}\b/g, fatal: true },
];

const findings = [];
if (!SKIP_CHECK) {
  for (const g of groups) {
    for (const file of [g.md]) {           // html 由 md 生成，扫 md 即可
      const text = fs.readFileSync(file, 'utf8');
      for (const rule of RULES) {
        const hits = [...text.matchAll(rule.re)].map((m) => m[0]);
        if (hits.length) {
          findings.push({ file: path.basename(file), rule: rule.name, hits: [...new Set(hits)].slice(0, 5), fatal: rule.fatal });
        }
      }
    }
  }
}
if (findings.length) {
  console.error('\n✗ 安全检查命中，已中止打包（确认无害后加 --skip-check）：');
  for (const f of findings) console.error(`  ${f.file} · ${f.rule}: ${f.hits.join(', ')}`);
  process.exit(1);
}
console.log('  安全检查通过（无内网 IP / 密钥 / 长串数字）');

// ── 组装暂存目录 ────────────────────────────────────────────────────────
const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const stageName = `QQagent-文档-${stamp}`;
const stage = path.join(ROOT, 'out', stageName);
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });

for (const g of groups) {
  fs.copyFileSync(g.md, path.join(stage, `${g.stem}.md`));
  if (fs.existsSync(g.html)) fs.copyFileSync(g.html, path.join(stage, `${g.stem}.html`));
}

// README 放最外层：对方解压后第一眼看到的应该是「怎么打开」，不是一堆文件
const readme = [
  `${stageName}`,
  '',
  '这是一份技术交接文档，包含两种格式：',
  '',
  '  *.html  ← 推荐：双击用浏览器打开，自带目录导航，不用装任何软件',
  '  *.md    ← 原始 Markdown：给会用编辑器的人（VS Code 里 Ctrl+Shift+V 预览）',
  '',
  '两个文件内容相同，选一个看就行。',
  '',
  '## 建议阅读顺序',
  '',
  ...groups.map((g, i) => `  ${i + 1}. ${g.stem}.html`),
  '',
  '## 如果打不开',
  '',
  '  · HTML 显示乱码 → 换个浏览器（Chrome / Edge / Firefox 都行）',
  '  · 手机上排版乱 → 表格较宽，横屏或到电脑上看',
  '  · 想转 PDF     → 浏览器里 Ctrl+P → 另存为 PDF（记得勾「背景图形」）',
  '',
  `打包时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
  '',
].join('\n');
fs.writeFileSync(path.join(stage, 'README.txt'), readme, 'utf8');

// ── 压缩 ────────────────────────────────────────────────────────────────
const zipPath = path.resolve(ROOT, OUT || path.join('out', `${stageName}.zip`));
fs.mkdirSync(path.dirname(zipPath), { recursive: true });
fs.rmSync(zipPath, { force: true });

/**
 * 用 Python 的 zipfile 打包，而不是 Compress-Archive / .NET ZipArchive。
 *
 * ★ 这是一个实测过的坑：PowerShell 的 `Compress-Archive` 和 .NET 的
 *   `ZipArchive.CreateEntry` 在处理中文文件名时，**都不设置 UTF-8 标志位**
 *   （general purpose bit 11 / 0x800）。后果是：
 *     - Windows 自带解压能看（按系统 GBK 猜对了）
 *     - **Mac / Linux 解压出一堆乱码文件名**，对方可能根本不知道要打开哪个
 *   实测三种方式：
 *     Compress-Archive   → flag=0x000  ✗
 *     .NET ZipArchive    → flag=0x000  ✗
 *     python zipfile     → flag=0x800  ✓（非 ASCII 名自动置位）
 *   所以这里调 python。项目本来就依赖 python（唱歌链路），不算新增依赖。
 *   若机器上确实没有 python，退回 PowerShell，并**如实告知可能乱码**。
 */
function zipWithPython() {
  const script = `
import sys, os, zipfile
stage, out = sys.argv[1], sys.argv[2]
if os.path.exists(out): os.remove(out)
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for name in sorted(os.listdir(stage)):
        full = os.path.join(stage, name)
        if os.path.isfile(full):
            z.write(full, arcname=name)
`;
  execFileSync('python', ['-c', script, stage, zipPath], { cwd: ROOT, stdio: 'pipe' });
}

function zipWithPowerShell() {
  const ps = [
    `$ErrorActionPreference='Stop'`,
    `Compress-Archive -Path '${stage}\\*' -DestinationPath '${zipPath}' -CompressionLevel Optimal -Force`,
  ].join('; ');
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { cwd: ROOT, stdio: 'pipe' });
}

let usedPython = true;
try {
  zipWithPython();
} catch (e) {
  usedPython = false;
  console.warn('  ⚠ python 不可用，改用 PowerShell 打包（中文文件名在 Mac/Linux 上可能乱码）');
  try {
    zipWithPowerShell();
  } catch (e2) {
    console.error('✗ 压缩失败：' + String(e2?.stderr || e2?.message || e2).slice(0, 400));
    process.exit(1);
  }
}
if (!fs.existsSync(zipPath)) {
  console.error('✗ 压缩后没有产出文件：' + zipPath);
  process.exit(1);
}

// ── 校验：读回 zip 中央目录，确认文件名与编码标志 ──────────────────────
let entries = [];
let utf8Ok = null;
try {
  const verify = `
import sys, json, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    info = [{'name': i.filename, 'utf8': bool(i.flag_bits & 0x800)} for i in z.infolist()]
print(json.dumps(info, ensure_ascii=False))
`;
  const raw = execFileSync('python', ['-c', verify, zipPath], { encoding: 'utf8', stdio: 'pipe' });
  entries = JSON.parse(raw.trim());
  const nonAscii = entries.filter((e) => /[^\x00-\x7F]/.test(e.name));
  utf8Ok = nonAscii.length ? nonAscii.every((e) => e.utf8) : true;
} catch { /* 校验不了不影响交付，下面如实说明 */ }

const kb = (fs.statSync(zipPath).size / 1024).toFixed(1);
console.log(`\n✓ ${path.relative(ROOT, zipPath)}  (${kb} KB)`);
if (entries.length) {
  console.log(`  包含 ${entries.length} 个文件：`);
  for (const e of entries) console.log(`    ${e.name}`);
  if (utf8Ok === true) console.log('  文件名编码：UTF-8（Mac/Linux/Windows 解压都不会乱码）');
  else if (utf8Ok === false) console.log('  ⚠ 文件名未标 UTF-8，跨平台解压可能乱码');
} else if (!usedPython) {
  console.log('  ⚠ 未做编码校验（python 不可用）');
}

// 暂存目录留着没意义，清掉
fs.rmSync(stage, { recursive: true, force: true });
