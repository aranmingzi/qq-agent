// 聊天参考音频池（人味层的数据侧）。
//
// 为什么要有这个文件
// -------------------
// GPT-SoVITS 的参考音频**同时**决定音色和韵律。项目里现成的参考音频全是游戏
// 台词：演员在演、字正腔圆、句子完整。拿它们合成，模型会把"念台词"的韵律一起
// 学过去 —— 换多贵的 TTS 都还是播音腔。
//
// 解法是给每个音色额外准备一批**真人聊天**音频（口语片段经 RVC 换成角色音色，
// 时长/停顿/语气起伏原样保留），合成时随机挑一条当参考。节奏来自真人，音色来自角色。
//
// pool.json 由 tools/dev/rank-chat-refs.py 生成：它对每条候选各合成一遍固定文本，
// 量输出的 f0 波动/能量起伏/字密度，挑离真人口语分布最近的那几条。**排序不能用
// 参考音频自身的指标代替** —— 实测有参考音频自己很正常、合成出来却拖成念经的。
//
// 这里只负责"读得稳、挑得对"：文件没了就跳过、JSON 坏了当没有、挑不出来返回 null
// 让调用方退回台词参考。任何异常都不许往外抛 —— 一条语音链不能因为一个配置文件挂掉。
import fs from 'node:fs';
import path from 'node:path';

/** 情绪 → 想要哪一类语气片段（按优先级）。 */
const CAT_BY_EMOTION = {
  难过: ['sigh', 'chat'],
  生气: ['chat', 'filler'],
  吃惊: ['question', 'chat'],
  恐惧: ['sigh', 'chat'],
  开心: ['laugh', 'chat'],
  中立: ['filler', 'chat'],
};

/** 没指定情绪时用哪些（日常闲聊最像"在跟你讲话"）。 */
const DEFAULT_CATS = ['filler', 'chat'];

const _cache = new Map();

/**
 * 读某音色的聊天参考池。
 * @param {string} voiceDir 音色目录（<ENGINE_ROOT>/gpt-sovits-models/<key>）
 * @returns {{enabled:boolean, voice:string, refs:Array, base:object|null, reason:string}}
 */
export function loadChatPool(voiceDir) {
  const dir = String(voiceDir || '');
  if (!dir) return emptyPool('没有音色目录');
  const file = path.join(dir, 'chat-refs', 'pool.json');
  let stamp = '';
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    _cache.delete(dir);
    return emptyPool('没有 pool.json');
  }
  const hit = _cache.get(dir);
  if (hit && hit.stamp === stamp) return hit.pool;

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    const pool = emptyPool('pool.json 读不了：' + String(error?.message ?? error).slice(0, 60));
    _cache.set(dir, { stamp, pool });
    return pool;
  }

  const refs = [];
  for (const item of Array.isArray(raw?.refs) ? raw.refs : []) {
    const name = String(item?.file || '').trim();
    const text = String(item?.text || '').trim();
    // 没有文本的条目不要：prompt_text 空着时引擎会自己对音频做人声识别，
    // 识出错字比不换参考更糟（它会照着错字的韵律去合成）。
    if (!name || !text) continue;
    const abs = path.isAbsolute(name) ? name : path.join(dir, 'chat-refs', name);
    try {
      if (!fs.statSync(abs).isFile()) continue;
    } catch { continue; }
    refs.push({
      file: name,
      path: abs,
      text,
      cat: String(item?.cat || 'chat'),
      dist: Number(item?.dist) || 0,
      dur: Number(item?.dur) || 0,
    });
  }

  // 文件被删光/全被跳过时，enabled 也必须是 false —— 否则调用方会以为"开了聊天腔"，
  // 实际每次都在退回台词参考，日志上看不出区别。
  const enabled = raw?.enabled !== false && refs.length > 0;
  const pool = {
    enabled,
    voice: String(raw?.voice || ''),
    base: raw?.base || null,
    refs,
    reason: enabled ? '' : (raw?.enabled === false ? 'pool 被显式关掉' : '池子是空的'),
  };
  _cache.set(dir, { stamp, pool });
  return pool;
}

function emptyPool(reason) {
  return { enabled: false, voice: '', base: null, refs: [], reason };
}

/**
 * 从池子里挑一条。挑不出返回 null（调用方退回台词参考）。
 * @param {object} pool loadChatPool 的返回值
 * @param {object} [opts]
 * @param {string} [opts.emotion] 情绪标签（难过/开心/…），决定优先哪一类片段
 * @param {() => number} [opts.random] 注入随机源（测试用）
 */
export function pickChatRef(pool, { emotion = '', random = Math.random } = {}) {
  if (!pool?.enabled || !pool.refs.length) return null;
  const want = CAT_BY_EMOTION[String(emotion || '').trim()] || DEFAULT_CATS;
  for (const cat of want) {
    const bucket = pool.refs.filter((r) => r.cat === cat);
    if (bucket.length) return bucket[pickIndex(bucket.length, random)];
  }
  // 情绪与分类对不上（比如池子里只有 question）：退回全体，总比不换强
  return pool.refs[pickIndex(pool.refs.length, random)] || null;
}

function pickIndex(n, random) {
  let r = 0;
  try { r = Number(random()); } catch { r = 0; }
  if (!Number.isFinite(r)) r = 0;
  const i = Math.floor(Math.max(0, Math.min(0.999999, r)) * n);
  return Math.max(0, Math.min(n - 1, i));
}

/** 测试用：清掉文件时间戳缓存。 */
export function _clearPoolCache() {
  _cache.clear();
}
