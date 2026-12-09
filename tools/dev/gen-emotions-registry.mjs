/**
 * 从磁盘实际 emotions 目录反推 emotions 表写回 src/gpt-sovits.js。
 *
 * 为什么需要它：三个 v4 角色包官方只带一条【默认】参考音频，我们用真人语料
 * 补了情绪参考（见 docs/语音包资产保护.md）。这些文件名里就写着情绪标签和原文，
 * 与其手写注册表，不如每次从磁盘反推，保证两边永不失同步。
 *
 * 幂等：先剥掉旧 emotions 块再按磁盘内容重新插入，跑多少遍结果都一样。
 * 注意 src/gpt-sovits.js 是 CRLF 行尾，所有拼接都必须用 CRLF。
 *
 * 用法：
 *   node tools/dev/gen-emotions-registry.mjs          # 写入
 *   node tools/dev/gen-emotions-registry.mjs --dry    # 只打印，不改文件
 *
 * 实现说明：本文件刻意不出现任何反斜杠字面量（改用 BSLASH 与 CR + LF 拼），
 * 因为在 Windows 上通过多层 shell 传 heredoc 时反斜杠会被吃掉一次。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILE = path.join(ROOT, 'src', 'gpt-sovits.js');
const BSLASH = String.fromCharCode(92);
const NL = String.fromCharCode(13) + String.fromCharCode(10);
const dry = process.argv.includes('--dry');

const { GSV_VOICES } = await import('file:///' + FILE.split(BSLASH).join('/'));
let text = fs.readFileSync(FILE, 'utf8');

const EMOTION_ORDER = ['中立', '开心', '难过', '生气', '吃惊', '恐惧', '厌恶'];
const rank = (t) => {
  const i = EMOTION_ORDER.indexOf(t);
  return i < 0 ? 99 : i;
};
const slash = (p) => p.split(BSLASH).join('/');

/** 找到某音色条目在注册表里的 [start, end) 区间 */
function voiceBlock(key) {
  const head = NL + '  ' + key + ': {';
  let i = text.indexOf(head);
  if (i < 0) return null;
  i += 1; // 跳过第一个换行，从行首算起
  const tail = NL + '  },';
  const j = text.indexOf(tail, i);
  if (j < 0) return null;
  return { start: i, end: j + tail.length };
}

/** 读 emotions 目录，返回按固定顺序排好的条目（跳过【默认】） */
function scanEmotions(dir) {
  let ents = [];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const items = [];
  for (const e of ents) {
    if (!e.isFile()) continue;
    const name = e.name;
    if (!name.toLowerCase().endsWith('.wav')) continue;
    const open = name.indexOf('【');
    const close = name.indexOf('】');
    if (open !== 0 || close < 0) continue;
    const tag = name.slice(1, close);
    if (tag === '默认') continue;
    const prompt = name.slice(close + 1, name.length - 4);
    items.push({ tag, file: path.join(dir, name), prompt });
  }
  if (!items.length) return null;
  items.sort((a, b) => rank(a.tag) - rank(b.tag));
  // 同一个标签可能有多份官方参考，JS 对象里只能留一个键：留第一份，其余记日志
  const seen = new Map();
  const uniq = [];
  for (const it of items) {
    if (seen.has(it.tag)) {
      console.log('  跳过重复标签 ' + it.tag + ': ' + it.prompt.slice(0, 18));
      continue;
    }
    seen.set(it.tag, true);
    uniq.push(it);
  }
  return uniq;
}

/**
 * 从注册表的 gpt 路径反推角色包目录，再广度优先找 emotions。
 * 不能靠目录名白名单：v4 包是 <角色>_ZH，v2ProPlus 包是纯角色名，结构不统一。
 */
function emotionsDirOf(key, v) {
  const rel = slash(String(v.gpt || ''));
  const parts = rel.split('/');
  const pkg = parts[0] === 'gpt-sovits-models' && parts[1] ? parts[1] : key;
  const base = path.join(ROOT, 'gpt-sovits-models', pkg);
  const found = [];
  const queue = [{ dir: base, depth: 0 }];
  while (queue.length) {
    const cur = queue.shift();
    if (cur.depth > 6) continue;
    let ents = [];
    try {
      ents = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const full = path.join(cur.dir, e.name);
      if (e.name === 'emotions') {
        found.push(full);
        continue;
      }
      queue.push({ dir: full, depth: cur.depth + 1 });
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => {
    const ra = a.indexOf('reference_audios') >= 0 ? 0 : 1;
    const rb = b.indexOf('reference_audios') >= 0 ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return a.length - b.length;
  });
  return found[0];
}

/** 单引号字符串的安全转义 */
function q(str) {
  return String(str).split(BSLASH).join(BSLASH + BSLASH).split("'").join(BSLASH + "'");
}

/**
 * 剥掉 body 里的旧 emotions 块，并返回它原来的位置。
 * 插入时回到同一个位置，这样紧跟在 prompt 后面的注释不会被挤到情绪表后面去。
 */
function stripEmotions(body) {
  let out = body.split(NL + '    emotions: {},').join('');
  let where = -1;
  for (;;) {
    const at = out.indexOf(NL + '    emotions: {');
    if (at < 0) break;
    const close = out.indexOf(NL + '    },', at);
    if (close < 0) break;
    if (where < 0) where = at;
    // 整行是 CRLF + 4 空格 + "}," = 8 个字符，少删一个就留下多余的逗号
    out = out.slice(0, at) + out.slice(close + NL.length + 6);
  }
  return { body: out, where };
}

let count = 0;
for (const key of Object.keys(GSV_VOICES)) {
  const v = GSV_VOICES[key];
  const blk = voiceBlock(key);
  if (!blk) {
    console.log(key + ': 未找到条目');
    continue;
  }
  const stripped = stripEmotions(text.slice(blk.start, blk.end));
  let body = stripped.body;

  const dir = emotionsDirOf(key, v);
  const items = dir ? scanEmotions(dir) : null;

  if (items && items.length) {
    const lines = items
      .map((it) => {
        const ref = slash(path.relative(ROOT, it.file));
        return NL + "      '" + q(it.tag) + "': { ref: '" + q(ref) + "', prompt: '" + q(it.prompt) + "' },";
      })
      .join('');
    const block = NL + '    emotions: {' + lines + NL + '    },';
    // 优先插回旧 emotions 原来的位置（保住紧跟 prompt 的注释）
    let at = stripped.where;
    if (at < 0 || at > body.length) {
      const idx = body.lastIndexOf('prompt:');
      if (idx < 0) {
        console.log(key + ': 无 prompt 字段，跳过');
        continue;
      }
      const LF = String.fromCharCode(10);
      const CR = String.fromCharCode(13);
      const lineEnd = body.indexOf(LF, idx);
      at = body[lineEnd - 1] === CR ? lineEnd - 1 : lineEnd;
    }
    body = body.slice(0, at) + block + body.slice(at);
    console.log(
      key + ': ' + items.length + ' 条情绪 (' + items.map((i) => i.tag).join('/') + ') <- ' + slash(path.relative(ROOT, dir)),
    );
  } else {
    console.log(key + ': 无情绪参考');
  }

  text = text.slice(0, blk.start) + body + text.slice(blk.end);
  count++;
}

if (!dry) fs.writeFileSync(FILE, text, 'utf8');
console.log((dry ? '[dry] ' : '') + '处理 ' + count + ' 个音色' + (dry ? '（未写盘）' : ''));
