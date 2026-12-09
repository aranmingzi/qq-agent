#!/usr/bin/env node
// 贴吧语料库构建器：把 ego 浏览器抓下来的楼层洗成 corpus.json。
//
// 用法：
//   node tools/tieba-corpus.mjs                        自动找 _scratch/ego-tieba/raw-all.json
//   node tools/tieba-corpus.mjs --from <raw.json>      指定原始语料
//   node tools/tieba-corpus.mjs --out <corpus.json>    指定输出（默认 src/data/tieba-corpus/corpus.json）
//   node tools/tieba-corpus.mjs --check                只校验已构建的 corpus.json
//
// 为什么离线做：统计必须基于全量语料（运行时现算会让提示词随群消息漂移）；
// 广告/招嫖/地域黑必须离线洗掉（运行时没有第二次过滤机会）；固定种子抽样保证可复现。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DEFAULT_OUT = path.join(ROOT, 'src', 'data', 'tieba-corpus', 'corpus.json');
const DEFAULT_RAW = path.join(ROOT, '_scratch', 'ego-tieba', 'raw-all.json');

const AD_MARKERS = ['http', 'www.', '.com', '.bar', '.cn', '.net', '.top', '.xyz', '.vip', '加微信', '加薇', '薇信', '微信号', 'vx', '威信', '私聊我', '私我', '滴滴我', '代练', '博彩', '赌球', '返利', '兼职', '刷单', '日结', '裸聊', '约炮', '包夜', '上门', '嫩模', '少妇', '一夜情', '楼凤', '同城', '优惠券', '领券', '点击链接', '复制打开', '群号', '进群'];
const ABUSE_MARKERS = ['傻逼', '煞笔', '操你', '草你', '滚你', '杂种', '婊子', '死全家', '全家死'];
const UI_NOISE = ['回复', '展开', '收起', '点赞', '查看', '第1楼', '楼主', '正序', '倒序', '收藏', '分享', '举报'];

function hasAny(text, list) {
  return list.some((x) => text.includes(x));
}

function cleanLine(input) {
  if (typeof input !== 'string') return null;
  let t = input
    .replace(/\s+/g, ' ')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[a-zA-Z0-9-]+\.(com|cn|net|bar|top|xyz|vip)\b\S*/gi, '')
    .trim();
  t = t.replace(/[\u200b-\u200f\ufeff]/g, '').trim();
  if (t.length < 2 || t.length > 60) return null;
  if (!/[\u4e00-\u9fa5]/.test(t)) return null;
  if (hasAny(t, AD_MARKERS) || hasAny(t, ABUSE_MARKERS)) return null;
  if (UI_NOISE.includes(t)) return null;
  if (/^[\d\s.。,，!！?？~～、]+$/.test(t)) return null;
  if (t.length > 34 && /[。！？!?]/.test(t)) t = t.split(/[。！？!?]/)[0].trim();
  if (t.length < 2 || t.length > 60) return null;
  return t;
}

const PARTICLE_SET = new Set(['吧', '呗', '啊', '呀', '咯', '哈', '嘛', '呢', '哦', '噢', '诶', '欸', '嗷', '捏', '啦', '喽', '了']);
const OPENER_CANDIDATES = ['不是', '说实话', '说真的', '我寻思', '有一说一', '你别说', '确实', '问题是', '讲真', '不是吧', '不是哥们', '笑死', '属于是', '就这', '啊这', '逆天', '难绷', '话说', '讲道理', '我觉得', '反正', '说白了', '简单说', '老实说'];

function median(nums) {
  if (!nums.length) return 0;
  const a = [...nums].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}
function pct(part, total) {
  return total ? Math.round((part / total) * 1000) / 1000 : 0;
}
function topCounts(map, limit) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([w, n]) => ({ w, n }));
}
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildStats(lines) {
  const lens = lines.map((t) => t.length);
  const total = lines.length;
  let question = 0, ellipsis = 0, noEnd = 0, short = 0;
  for (const t of lines) {
    if (/[?？]$/.test(t) || /[吗呢]$/.test(t)) question += 1;
    if (/(\.{3,}|。{3,}|…)/.test(t)) ellipsis += 1;
    if (!/[。！？!?…~～]$/.test(t)) noEnd += 1;
    if (t.length <= 14) short += 1;
  }
  const sum = lens.reduce((a, b) => a + b, 0);
  return {
    total,
    avgLen: Math.round((sum / Math.max(1, total)) * 10) / 10,
    median: median(lens),
    shortRatio: pct(short, total),
    questionRatio: pct(question, total),
    ellipsisRatio: pct(ellipsis, total),
    noEndPunctRatio: pct(noEnd, total)
  };
}

// 贴吧味最重的那些词：例句里带得越多，越像「人在说话」而不是「在写句子」。
const FLAVOR_WORDS = ['确实', '不是', '咋', '啥', '整', '搁这', '离谱', '笑死', '哥们', '属于是', '难绷', '啊这', '麻了', '绝了', '行吧', '你别说', '有一说一', '我寻思', '就这', '可还行', '好家伙', '服了', '无语', '逆天', '绷不住', '寄了', '典', '急了', '乐', '真服了', '不至于', '你猜', '别急', '反正', '说白了'];

// 书面/新闻腔：这类词一出现，句子基本是「转述」而不是「搭话」，例句里最伤味道。
const BOOKISH_WORDS = ['清查', '整治', '规定', '通知', '公告', '新闻', '记者', '官方', '通报', '曝光', '判决', '拘留', '罚款', '政策', '条例', '会议', '审批', '部门', '领导', '情况', '历史', '文化', '经济', '法律', '责任', '相关', '管理', '制度', '发展', '建设'];

function pickSamples(lines, limit, seed = 20261108) {
  const rand = rng(seed);
  const scored = [];
  for (const t of lines) {
    if (t.length < 4 || t.length > 16) continue;
    if (/回复|楼主|\d{3,}/.test(t)) continue;
    let score = 0;
    if (t.length >= 4 && t.length <= 10) score += 3;
    if (PARTICLE_SET.has(t[t.length - 1])) score += 2;
    if (/[?？]$/.test(t)) score += 1;
    if (/(我|俺|你)/.test(t)) score += 1;
    const flavor = FLAVOR_WORDS.filter((w) => t.includes(w)).length;
    score += Math.min(6, flavor * 3);
    // 带拉丁字母/英文缩写的基本是圈内梗或搬运标题，学不来也不该学。
    if (/[a-zA-Z]/.test(t)) score -= 4;
    const bookish = BOOKISH_WORDS.filter((w) => t.includes(w)).length;
    score -= Math.min(3, bookish * 2);
    if (/[，,、]/.test(t)) score -= 2;
    if (/[。！!]$/.test(t)) score -= 1;
    score += rand() * 1.2;
    scored.push({ t, score });
  }
  const seen = new Set();
  const out = [];
  for (const item of scored.sort((a, b) => b.score - a.score)) {
    if (seen.has(item.t)) continue;
    seen.add(item.t);
    out.push(item.t);
    if (out.length >= limit) break;
  }
  return out;
}

function pickPatterns(samples) {
  const rules = [
    { label: '反问', test: (t) => /[?？]$/.test(t) || /(怎么|咋|凭啥|凭什么|不是吗|你信)/.test(t) },
    { label: '短接话', test: (t) => t.length <= 6 },
    { label: '自嘲', test: (t) => /(我(真|好|太|就)?(菜|废|麻|裂|裂开|完了|不行|不会|穷|丑|胖)|寄了|我输了)/.test(t) },
    { label: '先接一句', test: (t) => /(哈哈|笑死|乐了|属实|确实|也是|懂了|行吧)/.test(t) },
    { label: '摆烂', test: (t) => /(算了|摆了|爱咋咋|随便|不想|懒得|无所谓|随便吧)/.test(t) },
    { label: '怼人不带脏字', test: (t) => /你/.test(t) && !hasAny(t, ABUSE_MARKERS) }
  ];
  const out = [];
  for (const rule of rules) {
    const examples = samples.filter(rule.test).slice(0, 3);
    if (examples.length >= 2) out.push({ label: rule.label, examples });
  }
  return out;
}

const SEED_LINES = ['啊这', '确实', '笑死', '逆天', '难绷', '不是吧', '你别说还真是', '我寻思也没毛病', '有一说一确实', '过于真实了属于是', '这也能怪我？', '不然呢', '你说得对但是', '我先润了', '别急', '慢慢来呗', '你搁这复读呢', '我说两句啊', '就这啊', '行吧行吧', '懂了懂了', '确实有点那啥', '不是哥们', '我真服了', '麻了', '给我整不会了', '好好好这么玩是吧', '你猜怎么着', '还真别说', '倒也正常', '这波不亏', '那我走？', '你先别急', '问题不大', '我就说嘛', '离谱', '有点东西', '绝了', '好家伙', '整挺好', '可还行'];

function loadRaw(file) {
  if (!file || !fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function build(rawFile, outFile) {
  const raw = loadRaw(rawFile);
  const sources = [];
  const collected = [];
  if (raw && raw.forums && typeof raw.forums === 'object') {
    for (const [forum, items] of Object.entries(raw.forums)) {
      if (!Array.isArray(items)) continue;
      let kept = 0;
      for (const item of items) {
        const t = cleanLine(item);
        if (!t) continue;
        collected.push(t);
        kept += 1;
      }
      if (kept) sources.push({ forum, count: kept });
    }
  }
  const uniq = [...new Set(collected)];
  let lines = uniq;
  if (lines.length < 120) {
    const seed = SEED_LINES.map(cleanLine).filter(Boolean);
    if (seed.length) {
      lines = [...new Set([...uniq, ...seed])];
      sources.push({ forum: 'seed（内置样例）', count: seed.length });
    }
  }
  const stats = buildStats(lines);
  const samples = pickSamples(lines, 80);
  const enders = topCounts(lines.reduce((m, t) => {
    const last = t[t.length - 1];
    if (PARTICLE_SET.has(last)) m.set(last, (m.get(last) || 0) + 1);
    return m;
  }, new Map()), 6);
  // 开口词：先用手写候选命中（语义准），不够 3 条就用「前两字」高频兜底（数据自己说话）。
  const openerHits = lines.reduce((m, t) => {
    for (const w of OPENER_CANDIDATES) {
      if (t.startsWith(w)) { m.set(w, (m.get(w) || 0) + 1); break; }
    }
    return m;
  }, new Map());
  const OPENER_STOP = ['回复', '我们', '你们', '他们', '这个', '那个', '就是', '然后', '所以', '但是', '因为', '如果', '现在', '今天', '昨天', '明天', '一个', '什么', '怎么', '可以', '没有', '感觉', '真的', '其实', '还是', '不是吧'];
  const bigram = lines.reduce((m, t) => {
    const w = t.slice(0, 2);
    if (w.length === 2 && !OPENER_STOP.includes(w) && /[\u4e00-\u9fa5]{2}/.test(w)) {
      m.set(w, (m.get(w) || 0) + 1);
    }
    return m;
  }, new Map());
  const openers = topCounts(openerHits, 5);
  if (openers.length < 3) {
    // 兜底也要有门槛：只出现一两次的前两字是噪声，n≥4 才配叫「开口词」。
    for (const item of topCounts(bigram, 8)) {
      if (item.n < 4) continue;
      if (openers.some((x) => x.w === item.w)) continue;
      openers.push(item);
      if (openers.length >= 5) break;
    }
  }
  const corpus = {
    version: 1,
    builtAt: Date.now(),
    sources,
    stats: { ...stats, sampleLimit: 80 },
    enders,
    openers,
    samples,
    patterns: pickPatterns(samples)
  };
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(corpus, null, 2) + '\n', 'utf8');
  return corpus;
}

function check(file) {
  const problems = [];
  const c = loadRaw(file);
  if (!c) return ['读不到或不是 JSON：' + file];
  if (!c.stats || typeof c.stats !== 'object') problems.push('缺少 stats');
  else {
    for (const k of ['total', 'avgLen', 'shortRatio', 'questionRatio', 'noEndPunctRatio']) {
      if (typeof c.stats[k] !== 'number') problems.push('stats.' + k + ' 不是数字');
    }
    if (c.stats.total < 60) problems.push('语料太少 total=' + c.stats.total + '（≥60 才像画像）');
  }
  if (!Array.isArray(c.samples) || c.samples.length < 20) problems.push('samples 少于 20 条');
  if (Array.isArray(c.samples)) {
    for (const s of c.samples) {
      if (typeof s !== 'string' || !s.trim()) problems.push('samples 里有空串');
      else if (s.length > 24) problems.push('例句过长：' + s);
      else if (hasAny(s, AD_MARKERS)) problems.push('例句含广告词：' + s);
    }
  }
  if (!Array.isArray(c.sources) || !c.sources.length) problems.push('sources 为空');
  if (!Array.isArray(c.enders) || !c.enders.length) problems.push('enders 为空');
  return problems;
}

const argv = process.argv.slice(2);
function arg(name, fallback = '') {
  const i = argv.indexOf(name);
  return i >= 0 ? String(argv[i + 1] || '') : fallback;
}

if (argv.includes('--check')) {
  const file = arg('--out', DEFAULT_OUT);
  const problems = check(file);
  if (problems.length) {
    console.error('✗ ' + file);
    for (const p of problems) console.error('  - ' + p);
    process.exit(1);
  }
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log('✓ ' + file);
  console.log('  语料 ' + c.stats.total + ' 条，均长 ' + c.stats.avgLen + ' 字，短句占比 ' + Math.round(c.stats.shortRatio * 100) + '%，例句 ' + c.samples.length + ' 条');
  console.log('  来源：' + c.sources.map((s) => s.forum + '(' + s.count + ')').join('、'));
  process.exit(0);
}

const from = arg('--from', DEFAULT_RAW);
const out = arg('--out', DEFAULT_OUT);
const corpus = build(from, out);
console.log('✓ 写好了 ' + path.relative(ROOT, out));
console.log('  语料 ' + corpus.stats.total + ' 条，均长 ' + corpus.stats.avgLen + ' 字，中位 ' + corpus.stats.median + ' 字');
console.log('  句尾语气词：' + (corpus.enders.map((x) => x.w).join(' ') || '（无）'));
console.log('  开口词：' + (corpus.openers.map((x) => x.w).join(' ') || '（无）'));
console.log('  来源：' + corpus.sources.map((s) => s.forum + '(' + s.count + ')').join('、'));
