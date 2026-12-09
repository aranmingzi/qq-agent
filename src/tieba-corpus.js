// 贴吧语料库（tieba-corpus）——把"贴吧里的人怎么说话"压成一段可开关的语感参考。
//
// 为什么要有它（2026-11-08，主人的需求）：
//   她现在的口语化是**规则拼出来的**（humanVoice / colloquial.js），规则能防"播音腔"，
//   但防不了"AI 味"：句子太完整、逻辑连接词太多、每句都在解释和总结。
//   贴吧楼层的语感恰好相反 —— 短句、一句一停、反问多于陈述、先给态度再给理由、
//   句尾挂着"吧/呗/啊/咯"，而且**不解释**。这批东西靠人写规则写不出来，只能从真实语料里量。
//
// 做法（不训练模型，只喂画像 + 例句）：
//   1. tools/tieba-corpus.mjs 把抓到的楼层清洗成统计画像（句长分布、句尾语气词、开头词、
//      反问率、无标点率）+ 一批代表性短句，落成 src/data/tieba-corpus/corpus.json；
//   2. 这里把它渲染成**一段 300 字以内的语感参考**，每轮跟着提示词走；
//   3. 配置里 tiebaCorpus.enabled 一关，整段不出现 —— 提示词逐字回到没有它之前的样子。
//
// 四条纪律（和 jargon.js / expression-learner.js 同一套）：
//   ① **只给语感，不给台词**。段头明写"只学语气，别抄内容"，例句是"节奏示范"不是模板；
//   ② **绝不改变正确性**。正经问题正常回答；这段只在闲聊里生效，砍掉它只会少点味道；
//   ③ **失败即空**。文件缺失/损坏/超时一律返回 ''，绝不让这一层拖累整轮；
//   ④ **可复现**。corpus.json 里的统计与抽样都由 tools/tieba-corpus.mjs 用固定种子生成，
//      同样的原始语料永远得到同样的画像（不靠运行时随机）。
//
// 纯本地、零模型调用、零新存储。数据文件在 src/data/（随程序发布），不在 data/（用户数据，
// 安装包不带 —— 否则老用户升级后拿不到语料）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 出厂默认：语料在、开关开。文件不存在时 build 返回 ''，等于没装。 */
export const TIEBA_CORPUS_DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'both',        // hint（只给画像）| sample（只给例句）| both
  strength: 'medium',  // light | medium | strong —— 只改措辞强度，不改内容
  maxSamples: 4,       // 例句最多几条（再多就变成台词本，模型会逐条复述）
  chars: 420           // 整段硬上限（context-budget 那边还有一层配额）
});

/** 运行时读取的语料文件。path 参数只为测试留的口子。 */
export function corpusPath() {
  return path.join(HERE, 'data', 'tieba-corpus', 'corpus.json');
}

/** 语气词候选（语料里出现过、且确实在句尾的才算）。 */
const PARTICLES = ['吧', '呗', '啊', '呀', '咯', '哈', '嘛', '呢', '哦', '噢', '诶', '欸', '嗷', '捏', '了', '啦', '喽', '嗯'];

const MODES = new Set(['hint', 'sample', 'both']);
const STRENGTHS = new Set(['light', 'medium', 'strong']);

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 读一次、按 mtime 缓存。损坏时返回 null（不是抛错）。 */
let cache = { at: 0, file: '', corpus: null };

export function loadTiebaCorpus({ file = corpusPath() } = {}) {
  try {
    const stat = fs.statSync(file);
    if (cache.file === file && cache.at === stat.mtimeMs && cache.corpus) return cache.corpus;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.stats) throw new Error('corpus.json 结构不对');
    cache = { at: stat.mtimeMs, file, corpus: raw };
    return raw;
  } catch {
    return null;
  }
}

/** 测试用：清掉缓存，避免换了文件还拿旧画像。 */
export function resetTiebaCorpusCache() {
  cache = { at: 0, file: '', corpus: null };
}

/** 把数字说成人话（不要"平均长度 11.37"，模型读不出画面感）。 */
function lengthHint(stats) {
  const avg = Math.round(Number(stats?.avgLen) || 0);
  if (!avg) return '句子短，一句一停';
  const short = Math.round((Number(stats?.shortRatio) || 0) * 100);
  if (avg <= 10) return `句子很短：一般 ${Math.max(3, avg - 4)}–${avg + 5} 字，${short}% 不超过 14 字`;
  if (avg <= 16) return `句子偏短：一般 ${Math.max(4, avg - 6)}–${avg + 6} 字，能一句说完就别拆两句`;
  return `以短句为主：多数 ${Math.max(6, avg - 8)}–${avg + 6} 字，长句只在讲事情时用`;
}

/** 句尾语气词：取语料里真实排前几位的，不写死。 */
function particleHint(corpus) {
  const list = Array.isArray(corpus?.enders)
    ? corpus.enders.map((x) => String(x?.w || '').trim()).filter(Boolean).slice(0, 6)
    : [];
  const words = list.length ? list : PARTICLES.slice(0, 4);
  return `句尾常挂：${words.join(' / ')}`;
}

/** 开头词：先给态度再给理由，是贴吧语感最显眼的一处。 */
function openerHint(corpus) {
  const list = Array.isArray(corpus?.openers)
    ? corpus.openers.map((x) => String(x?.w || '').trim()).filter(Boolean).slice(0, 4)
    : [];
  const words = list.length ? list : ['不是', '说实话', '我寻思', '有一说一'];
  return `开口先给态度：${words.join(' / ')}`;
}

/** 例句：每条截短，去掉句末标点（贴吧常不写句号）。 */
function sampleList(corpus, limit) {
  const raw = Array.isArray(corpus?.samples) ? corpus.samples : [];
  const out = [];
  for (const item of raw) {
    const t = String(item || '').replace(/\s+/g, ' ').trim().replace(/[。.]+$/, '');
    if (!t) continue;
    if (t.length < 2 || t.length > 18) continue;
    if (out.includes(t)) continue;
    out.push(t);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 渲染语感段。**纯函数**：入参只有语料与选项，测试可直接断言。
 * @param {object|null} corpus loadTiebaCorpus() 的结果
 * @param {{mode?:string,strength?:string,maxSamples?:number,chars?:number}} [opts]
 * @returns {string} 段文本（空串 = 整段不出现）
 */
export function buildTiebaCorpusText(corpus, opts = {}) {
  if (!corpus || !corpus.stats) return '';
  const mode = MODES.has(String(opts.mode)) ? String(opts.mode) : 'both';
  const strength = STRENGTHS.has(String(opts.strength)) ? String(opts.strength) : 'medium';
  const maxSamples = clampInt(opts.maxSamples, 1, 8, TIEBA_CORPUS_DEFAULTS.maxSamples);
  const cap = clampInt(opts.chars, 160, 900, TIEBA_CORPUS_DEFAULTS.chars);

  const lines = [];
  lines.push('【贴吧的说话习惯（只学语气，别抄内容）】');
  lines.push(`- ${lengthHint(corpus.stats)}；逗号少，句尾常常不写句号`);
  if (mode !== 'sample') {
    lines.push(`- ${particleHint(corpus)}`);
    lines.push(`- ${openerHint(corpus)}`);
    lines.push('- 多用反问、自嘲、接梗；少用"首先/其次/总之"，别总结、别解释自己的话');
  }
  const samples = mode === 'hint' ? [] : sampleList(corpus, maxSamples);
  if (samples.length) lines.push(`- 例句（只感受节奏，不要原样搬）：${samples.join(' / ')}`);

  const tail = strength === 'light'
    ? '闲聊里带一点就行，正经问题照常说。'
    : (strength === 'strong'
      ? '能一句说完就别说两句；宁可糙一点，也别写成小作文。'
      : '只在闲聊里用；正经回答、办事、安慰的时候正常说。');
  lines.push(tail);

  let text = lines.join('\n');
  if (text.length > cap) text = text.slice(0, cap).replace(/[，、/]$/, '');
  return text;
}

/**
 * 给编排器用的入口：读配置 + 读语料，任何异常都返回 ''。
 * @param {object} cfg 完整配置（只看 cfg.tiebaCorpus）
 */
export function tiebaCorpusText(cfg) {
  try {
    if (cfg?.tiebaCorpus?.enabled === false) return '';
    const corpus = loadTiebaCorpus();
    if (!corpus) return '';
    const opts = cfg?.tiebaCorpus || {};
    return buildTiebaCorpusText(corpus, {
      mode: opts.mode,
      strength: opts.strength,
      maxSamples: opts.maxSamples ?? corpus?.stats?.sampleLimit,
      chars: opts.chars
    });
  } catch {
    return '';
  }
}

/** 给 /api/tieba-corpus 与控制台页面用的摘要（不把整个语料塞给浏览器）。 */
export function tiebaCorpusSummary(corpus = loadTiebaCorpus()) {
  if (!corpus) {
    return { installed: false, stats: null, sources: [], samples: [], patterns: [], builtAt: 0, text: '' };
  }
  return {
    installed: true,
    version: Number(corpus.version) || 1,
    builtAt: Number(corpus.builtAt) || 0,
    stats: corpus.stats || null,
    sources: Array.isArray(corpus.sources) ? corpus.sources : [],
    samples: (Array.isArray(corpus.samples) ? corpus.samples : []).slice(0, 24),
    patterns: Array.isArray(corpus.patterns) ? corpus.patterns.slice(0, 6) : [],
    // 句尾词/开口词在语料里是 {w,n}，给 UI 只留字面，省得前端再拆一层。
    enders: (Array.isArray(corpus.enders) ? corpus.enders : []).map((x) => (typeof x === 'string' ? x : x && x.w)).filter(Boolean),
    openers: (Array.isArray(corpus.openers) ? corpus.openers : []).map((x) => (typeof x === 'string' ? x : x && x.w)).filter(Boolean),
    text: buildTiebaCorpusText(corpus, { mode: 'both', strength: 'medium', maxSamples: 5 })
  };
}
