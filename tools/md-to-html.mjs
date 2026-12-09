#!/usr/bin/env node
// Markdown → 单文件 HTML（自带样式，双击就能看，不用装任何东西）。
//
// 为什么写这个而不是用 pandoc / marked：
//   这台机器上两者都没有，而接手的人未必愿意为了看一份文档去装工具链。
//   这份文档只用到了标题 / 表格 / 代码块 / 引用 / 列表，转换器 200 行足够，
//   且能顺手做两件通用转换器不会替我们做的事：
//     ① 技术文档需要「可折叠目录 + 侧边导航」，否则 500 多行翻起来很痛苦；
//     ② 中文正文的行高/字号/表格折行需要单独调，默认样式读起来很累。
//
// 用法：
//   node tools/md-to-html.mjs docs/唱歌架构-交接-2026-10-31.md
//   node tools/md-to-html.mjs <输入.md> [-o 输出.html] [--title "标题"]
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const input = argv.find((a) => !a.startsWith('-') && !a.startsWith('--o=') && argv[argv.indexOf(a) - 1] !== '-o');
const outFlag = argv.includes('-o') ? argv[argv.indexOf('-o') + 1] : (argv.find((a) => a.startsWith('--o=')) || '').slice(4);
const titleFlag = argv.includes('--title') ? argv[argv.indexOf('--title') + 1] : '';

if (!input) {
  console.error('用法: node tools/md-to-html.mjs <输入.md> [-o 输出.html] [--title "标题"]');
  process.exit(1);
}
const srcPath = path.resolve(input);
if (!fs.existsSync(srcPath)) {
  console.error('找不到文件: ' + srcPath);
  process.exit(1);
}
const outPath = outFlag
  ? path.resolve(outFlag)
  : srcPath.replace(/\.md$/i, '.html');

const md = fs.readFileSync(srcPath, 'utf8');

// ── 转义 ────────────────────────────────────────────────────────────────
const esc = (s) => String(s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

// ── 行内标记：先保护代码，再处理其余，最后还原 ──────────────────────────
function inline(text) {
  const slots = [];
  let s = String(text);

  // ① 行内代码 `x`（最高优先级，里面的 * _ 不该被解析）
  s = s.replace(/`([^`]+)`/g, (_, code) => {
    slots.push(`<code>${esc(code)}</code>`);
    return `\u0000${slots.length - 1}\u0000`;
  });

  // ② 链接 [text](url) —— 外链要加 target，否则在 Electron 里点开会顶掉当前页
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => {
    const u = String(url).trim();
    const ext = /^https?:/i.test(u);
    slots.push(`<a href="${esc(u)}"${ext ? ' target="_blank" rel="noopener"' : ''}>${esc(label)}</a>`);
    return `\u0000${slots.length - 1}\u0000`;
  });

  s = esc(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[Number(i)] ?? '');
  return s;
}

// ── 块级解析 ────────────────────────────────────────────────────────────
const lines = md.split(/\r?\n/);
const html = [];
const toc = [];          // { level, text, id }
let i = 0;
let fence = null;        // 当前代码块的语言
let codeBuf = [];

function slug(text, used) {
  const base = String(text)
    .replace(/<[^>]+>/g, '')
    .replace(/[^\w\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase() || 'section';
  let id = base;
  let n = 2;
  while (used.has(id)) id = `${base}-${n++}`;
  used.add(id);
  return id;
}
const usedIds = new Set();

function flushCode() {
  if (fence === null) return;
  const lang = fence || '';
  const body = codeBuf.join('\n');
  html.push(`<pre class="code"${lang ? ` data-lang="${esc(lang)}"` : ''}><code>${esc(body)}</code></pre>`);
  codeBuf = [];
  fence = null;
}

while (i < lines.length) {
  const line = lines[i];

  // 代码围栏
  const fenceMatch = line.match(/^```(.*)$/);
  if (fenceMatch) {
    if (fence === null) { fence = fenceMatch[1].trim(); i += 1; continue; }
    flushCode(); i += 1; continue;
  }
  if (fence !== null) { codeBuf.push(line); i += 1; continue; }

  // 空行
  if (!line.trim()) { i += 1; continue; }

  // 标题
  const h = line.match(/^(#{1,6})\s+(.*)$/);
  if (h) {
    const level = h[1].length;
    const text = h[2].trim();
    const id = slug(text, usedIds);
    if (level <= 3) toc.push({ level, text: text.replace(/[*`]/g, ''), id });
    html.push(`<h${level} id="${id}">${inline(text)}<a class="anchor" href="#${id}" aria-label="锚点">#</a></h${level}>`);
    i += 1; continue;
  }

  // 水平线
  if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) { html.push('<hr>'); i += 1; continue; }

  // 引用块（连续 > 行合并；引用里可能嵌套列表，这里保持简单：整体当一个块）
  if (/^>\s?/.test(line)) {
    const buf = [];
    while (i < lines.length && /^>\s?/.test(lines[i])) {
      buf.push(lines[i].replace(/^>\s?/, ''));
      i += 1;
    }
    // 引用内部若有表格/列表，简单处理成段落拼接（本文档里没有这种嵌套）
    const inner = buf.map((l) => (l.trim() ? inline(l) : '')).join('<br>');
    html.push(`<blockquote>${inner}</blockquote>`);
    continue;
  }

  // 表格：| a | b |  + 分隔行 |---|---|
  if (/^\|.*\|/.test(line.trim()) && i + 1 < lines.length && /^\|[\s:|-]+\|?$/.test(lines[i + 1].trim())) {
    const cellsOf = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    const head = cellsOf(line);
    i += 2;                                  // 跳过表头和分隔行
    const body = [];
    while (i < lines.length && /^\|/.test(lines[i].trim())) {
      body.push(cellsOf(lines[i]));
      i += 1;
    }
    const th = head.map((c) => `<th>${inline(c)}</th>`).join('');
    const trs = body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('');
    html.push(`<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table></div>`);
    continue;
  }

  // 有序列表
  if (/^\d+\.\s+/.test(line)) {
    const items = [];
    while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
      items.push(lines[i].replace(/^\d+\.\s+/, ''));
      i += 1;
      // 续行（缩进两格以上）
      while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\d+\.\s+/.test(lines[i])) {
        items[items.length - 1] += ' ' + lines[i].trim();
        i += 1;
      }
    }
    html.push('<ol>' + items.map((t) => `<li>${inline(t)}</li>`).join('') + '</ol>');
    continue;
  }

  // 无序列表
  if (/^[-*+]\s+/.test(line)) {
    const items = [];
    while (i < lines.length && /^[-*+]\s+/.test(lines[i])) {
      items.push(lines[i].replace(/^[-*+]\s+/, ''));
      i += 1;
      while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^[-*+]\s+/.test(lines[i])) {
        items[items.length - 1] += ' ' + lines[i].trim();
        i += 1;
      }
    }
    html.push('<ul>' + items.map((t) => `<li>${inline(t)}</li>`).join('') + '</ul>');
    continue;
  }

  // 段落：连续非空行合并
  const para = [];
  while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|>|\||[-*+]\s|\d+\.\s|-{3,})/.test(lines[i])) {
    para.push(lines[i].trim());
    i += 1;
  }
  if (para.length) html.push(`<p>${para.map(inline).join('<br>')}</p>`);
  else i += 1;   // 兜底：避免死循环
}
flushCode();

// ── 文档标题：优先 --title，其次第一个 H1 ──────────────────────────────
const firstH1 = md.match(/^#\s+(.*)$/m);
const docTitle = titleFlag || (firstH1 ? firstH1[1].trim() : path.basename(srcPath, '.md'));

// ── 目录 ────────────────────────────────────────────────────────────────
const tocHtml = toc.map((t) => {
  const pad = (t.level - 1) * 14;
  return `<a class="toc-l${t.level}" style="padding-left:${14 + pad}px" href="#${t.id}">${esc(t.text)}</a>`;
}).join('\n');

const page = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(docTitle)}</title>
<style>
  :root {
    --fg: #1a1a1a; --fg-soft: #4a4a4a; --muted: #6b7280;
    --bg: #ffffff; --bg-soft: #f7f7f8; --border: #e3e4e8;
    --accent: #2563eb; --code-bg: #f6f7f9;
    --quote-bg: #fbfbfd; --quote-bar: #c9cbd2;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --fg: #e6e6e8; --fg-soft: #c2c3c8; --muted: #9aa0aa;
      --bg: #16171a; --bg-soft: #1d1f23; --border: #2e3138;
      --accent: #7aa2f7; --code-bg: #1b1d21;
      --quote-bg: #1a1c20; --quote-bar: #3a3e46;
    }
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font: 16px/1.75 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
          "Hiragino Sans GB", "Microsoft YaHei", "Source Han Sans SC", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .layout { display: flex; max-width: 1180px; margin: 0 auto; }

  /* 侧边目录 */
  .sidebar {
    width: 260px; flex: 0 0 260px; position: sticky; top: 0; align-self: flex-start;
    max-height: 100vh; overflow-y: auto; padding: 28px 12px 28px 20px;
    border-right: 1px solid var(--border);
    font-size: 13px;
  }
  .sidebar .sb-title {
    font-size: 11px; letter-spacing: .08em; text-transform: uppercase;
    color: var(--muted); margin: 0 0 12px 8px; font-weight: 600;
  }
  .sidebar a {
    display: block; color: var(--fg-soft); text-decoration: none;
    padding: 4px 8px; border-radius: 5px; line-height: 1.5;
    border-left: 2px solid transparent;
  }
  .sidebar a:hover { background: var(--bg-soft); color: var(--accent); }
  .sidebar a.toc-l1 { font-weight: 600; color: var(--fg); margin-top: 8px; }
  .sidebar a.toc-l3 { font-size: 12px; color: var(--muted); }

  /* 正文 */
  main { flex: 1 1 auto; min-width: 0; padding: 40px 44px 100px; }
  h1, h2, h3, h4 { line-height: 1.35; margin: 1.8em 0 .6em; font-weight: 650; }
  h1 { font-size: 1.9em; margin-top: 0; padding-bottom: .35em; border-bottom: 2px solid var(--border); }
  h2 { font-size: 1.42em; padding-bottom: .28em; border-bottom: 1px solid var(--border); }
  h3 { font-size: 1.15em; color: var(--fg); }
  h4 { font-size: 1em; color: var(--fg-soft); }
  .anchor {
    margin-left: .4em; color: var(--border); text-decoration: none;
    font-weight: 400; opacity: 0; transition: opacity .15s;
  }
  h1:hover .anchor, h2:hover .anchor, h3:hover .anchor, h4:hover .anchor { opacity: 1; }
  .anchor:hover { color: var(--accent); }

  p { margin: .75em 0; }
  strong { font-weight: 650; }
  em { font-style: normal; color: var(--accent); }   /* 中文下斜体难读，改成着色 */
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  hr { border: 0; border-top: 1px solid var(--border); margin: 2.2em 0; }

  ul, ol { padding-left: 1.5em; margin: .7em 0; }
  li { margin: .3em 0; }
  li > ul, li > ol { margin: .2em 0; }

  blockquote {
    margin: 1em 0; padding: .7em 1em; background: var(--quote-bg);
    border-left: 3px solid var(--quote-bar); border-radius: 0 6px 6px 0;
    color: var(--fg-soft);
  }
  blockquote p { margin: .3em 0; }

  code {
    font-family: "JetBrains Mono", "Cascadia Code", Consolas, "Courier New", monospace;
    font-size: .88em; background: var(--code-bg); padding: .15em .38em;
    border-radius: 4px; border: 1px solid var(--border);
    word-break: break-word;
  }
  pre.code {
    position: relative; background: var(--code-bg); border: 1px solid var(--border);
    border-radius: 8px; padding: 14px 16px; overflow-x: auto; margin: 1em 0;
    font-size: .86em; line-height: 1.6;
  }
  pre.code code {
    background: none; border: 0; padding: 0; font-size: 1em; white-space: pre;
  }
  pre.code[data-lang]::before {
    content: attr(data-lang);
    position: absolute; top: 6px; right: 10px;
    font-size: 10px; letter-spacing: .05em; text-transform: uppercase;
    color: var(--muted); opacity: .7;
  }

  /* 表格：宽了就横向滚动，别把中文挤成竖排 */
  .table-wrap { overflow-x: auto; margin: 1em 0; }
  table { border-collapse: collapse; width: 100%; font-size: .92em; }
  th, td {
    border: 1px solid var(--border); padding: 8px 12px;
    text-align: left; vertical-align: top;
  }
  th { background: var(--bg-soft); font-weight: 650; white-space: nowrap; }
  tbody tr:nth-child(even) { background: color-mix(in srgb, var(--bg-soft) 55%, transparent); }

  /* 窄屏：目录收起来 */
  @media (max-width: 860px) {
    .layout { display: block; }
    .sidebar {
      position: static; width: auto; flex: none; max-height: none;
      border-right: 0; border-bottom: 1px solid var(--border);
      padding: 18px 20px;
    }
    main { padding: 24px 20px 80px; }
    h1 { font-size: 1.6em; }
  }

  /* 打印 / 另存 PDF */
  @media print {
    .sidebar, .anchor { display: none; }
    main { padding: 0; max-width: none; }
    pre.code, blockquote, table { break-inside: avoid; }
    a { color: inherit; }
  }
</style>
</head>
<body>
<div class="layout">
  <nav class="sidebar">
    <p class="sb-title">目录</p>
    ${tocHtml}
  </nav>
  <main>
${html.join('\n')}
  </main>
</div>
</body>
</html>
`;

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, page, 'utf8');
const kb = (Buffer.byteLength(page, 'utf8') / 1024).toFixed(1);
console.log(`✓ ${path.relative(process.cwd(), outPath)}  (${kb} KB, ${html.length} 个块, 目录 ${toc.length} 项)`);
