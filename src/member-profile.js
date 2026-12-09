// 群友人格画像 —— 心理学人格模型的本地降维版（学自 MaiBot 的"心理学人格模型 + 越相处越懂你"）。
//
// ── 它和已有四样东西的分工（别叠成五份互相打架）──────────────────────────
//   · style-profile.js  → **怎么说话**：中位字数、短句占比、口癖。量"节奏"，让机器人跟着对方走。
//   · memory.js 的 memberImpression → **按会话**、模型手写的自由印象（"这个群里我觉得他话痨"）。
//   · memory-facts.js 的 fact   → 客观属性（名字/城市/忌口），问答式的。
//   · memory-facts.js 的 relation → **按人跨群**的关系状态（"我该怎么和他相处"）。
//   · **本文件** → **他这人什么性子**：亲和 / 情绪外露 / 直来直去 / 爱互动。
//     它回答的不是"他是谁"、不是"我们什么关系"，而是"跟他说话该用什么火候"。
//
// ── 为什么是"本地统计"而不是喂给模型总结 ──────────────────────────────────
//   和 style-profile 同一条纪律：数字是确定性的 → 每一条判据都能写进断言，
//   这是它能进回归测试的前提。喂给模型"总结他是什么人"会漂、会带偏、还费 token。
//   这里只用词表 + 正则从真实消息里量四个粗粒度信号，零模型调用。
//
// ── 为什么按 QQ 持久化、而且做加权平均 ────────────────────────────────────
//   "越相处越懂你"靠的不是一次性画像，而是**跨会话、跨群**慢慢攒：
//   换一个群还认识他这个人（这点和 facts/relation 一致），
//   并且新观察和老观察按样本量加权平均 —— 一次反常不会推翻整个印象，但长期趋势会慢慢显出来。
//
// 存储：data/memory/profile/<qq>.json。纯文本、可手改、可删；一个 QQ 一份。

import path from 'node:path';
import { DATA_DIR } from './config.js';
import { readJsonDetailed } from './json-store.js';
import { writeJsonAtomic } from './atomic-write.js';

const DIR = path.join(DATA_DIR, 'memory', 'profile');

/** 一个 QQ 的画像最多累计多少条样本（再往上就老样本权重越来越小，不用记数字了）。 */
export const MAX_PROFILE_SAMPLES = 500;
/** 样本不足就不给画像（和 style-profile 的 minSamples 一个道理：宁可不说，也别带偏）。 */
export const DEFAULT_MIN_SAMPLES = 12;

// ── 四个维度的词表 / 判据（全部可背、可复算）──────────────────────────────
// 亲和：句子里出现"谢谢/抱抱/爱你"这类暖词 → 往 1 靠；出现"滚/傻/无语"这类刺词 → 往 0 靠。
const WARM_WORDS = [
  '谢谢', '多谢', '感谢', '辛苦', '麻烦', '抱抱', '贴贴', '爱你', '喜欢',
  '好耶', '太棒', '厉害', '牛批', '牛逼', '哈哈', '嘻嘻', '嘿嘿', '没事',
  '赞', '棒', '可爱', '乖', '么么', '亲亲'
];
const SHARP_WORDS = [
  '滚', '傻', '死', '垃圾', '恶心', '闭嘴', '菜', '无语', '有病', '神经',
  '废物', '蠢', '爬', '寄', '晦气', '晦气', '吐了', '服了'
];

// 情绪外露：一句话带感叹/emoji/语气词 → 算"外放"。粗信号，够分层就行。
const EXCLAIM_RE = /[!！~～]{1,}/u;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const KAOMOJI_RE = /[\^>_<oO0qQwWpP][\s\S]{0,8}[_\^<>~]/u;
const TONE_WORD_RE = /[啊呀哇哈呜嘤嗷诶哦嘛啦咯耶嘿]/u;

// 直接度：提问占比 + 短句占比，各占一半。"直来直去"的人爱发问、爱短句。
const ASK_RE = /[?？]/;

// 爱互动：@ 了别人 / 引用回复别人 / 直接 @ 到具体人。
const MENTION_RE = /@[^\s@]{1,24}/;

const clamp01 = (n) => Math.min(1, Math.max(0, n));
const round3 = (n) => Math.round(n * 1000) / 1000;

function senderIdOf(m) {
  const v = String(m?.senderId ?? '').trim();
  return /^\d{5,15}$/.test(v) ? v : '';
}

function plainOf(text) {
  return String(text ?? '')
    .replace(/\[[^\]]{1,200}\]/g, ' ')
    .replace(/@[^\s@]{1,24}/g, ' ')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function countHits(text, words) {
  const s = String(text ?? '');
  let n = 0;
  for (const w of words) {
    let i = 0;
    while ((i = s.indexOf(w, i)) !== -1) { n += 1; i += w.length; }
  }
  return n;
}

/**
 * 从一批消息里量出"这人什么性子"（纯函数、确定性、零模型）。
 * @param entries  store 的消息条目
 * @param limit    只看最近多少条
 * @param minSamples 样本不足就不给画像
 * @param senderId 只看某个 QQ（默认只看非自己，即该群最近说话的人）
 */
export function buildMemberProfile(entries, { limit = 80, minSamples = DEFAULT_MIN_SAMPLES, senderId = '' } = {}) {
  const target = String(senderId || '').trim();
  const msgs = (Array.isArray(entries) ? entries : [])
    .filter((m) => m && !m.self)
    .filter((m) => !target || senderIdOf(m) === target)
    .slice(-Math.max(1, limit));

  const samples = msgs.length;
  if (samples < Math.max(1, minSamples)) {
    return { samples, enough: false, warm: 0.5, lively: 0, direct: 0, engaged: 0 };
  }

  // 亲和度：暖词 / (暖词 + 刺词)。都没有 → 0.5（中性，信号不足）。
  let warmHits = 0, sharpHits = 0, livelyMsgs = 0, askMsgs = 0, shortMsgs = 0, engagedMsgs = 0;
  for (const m of msgs) {
    const raw = String(m.text || '');
    warmHits += countHits(raw, WARM_WORDS);
    sharpHits += countHits(raw, SHARP_WORDS);
    if (EXCLAIM_RE.test(raw) || EMOJI_RE.test(raw) || KAOMOJI_RE.test(raw) || TONE_WORD_RE.test(raw)) livelyMsgs += 1;
    if (ASK_RE.test(raw)) askMsgs += 1;
    if (plainOf(raw).length <= 6) shortMsgs += 1;
    if (MENTION_RE.test(raw) || (Array.isArray(m.atOthers) && m.atOthers.length) || m.reply) engagedMsgs += 1;
  }
  const warm = warmHits + sharpHits === 0 ? 0.5 : round3(warmHits / (warmHits + sharpHits));
  const total = samples || 1;
  return {
    samples,
    enough: true,
    warm,
    lively: round3(livelyMsgs / total),
    direct: round3(clamp01(0.5 * (askMsgs / total) + 0.5 * (shortMsgs / total))),
    engaged: round3(engagedMsgs / total)
  };
}

/** 维度 → 三个档的标签（阈值可背、可复算）。 */
function labelOf(key, v) {
  const n = Number(v);
  switch (key) {
    case 'warm': return n >= 0.66 ? '亲热' : (n <= 0.34 ? '带刺' : '普通');
    case 'lively': return n >= 0.55 ? '情绪外放' : (n <= 0.2 ? '内敛' : '适中');
    case 'direct': return n >= 0.6 ? '直来直去' : (n <= 0.35 ? '含蓄' : '适中');
    case 'engaged': return n >= 0.45 ? '爱接话互动' : (n <= 0.12 ? '潜水' : '随缘');
    default: return '';
  }
}

/**
 * 画像 → 提示词里的一段（样本不足返回空串，不占预算）。
 * 只挑最突出的两个维度点出来，其余用完整标签带过 —— 全列四行太吵。
 */
export function formatMemberProfile(profile) {
  if (!profile || !profile.enough) return '';
  const bits = [
    `性子${labelOf('warm', profile.warm)}`,
    `情绪${labelOf('lively', profile.lively)}`,
    `说话${labelOf('direct', profile.direct)}`,
    `群里${labelOf('engaged', profile.engaged)}`
  ];
  return `【他这人（本地统计 · ${profile.samples} 条）】${bits.join('，')}。` +
    '（粗略画像，自然带着就行，别当事实背、也别当面念出来。）';
}

// ── 按 QQ 持久化 ─────────────────────────────────────────────────────────
const cache = new Map();

function fileOf(qq) {
  const safe = String(qq || '').replace(/[^0-9A-Za-z_-]/g, '').slice(0, 32);
  return safe ? path.join(DIR, `${safe}.json`) : '';
}

function load(qq) {
  const key = String(qq || '');
  if (cache.has(key)) return cache.get(key);
  const file = fileOf(key);
  let st = { qq: key, samples: 0, warm: 0.5, lively: 0, direct: 0, engaged: 0, updatedAt: 0 };
  if (file) {
    const { data: parsed } = readJsonDetailed(file, null, { tag: 'member-profile' });
    if (parsed && typeof parsed === 'object') {
      st = {
        qq: key,
        samples: Math.min(MAX_PROFILE_SAMPLES, Math.max(0, Number(parsed.samples) || 0)),
        warm: clamp01(Number.isFinite(Number(parsed.warm)) ? Number(parsed.warm) : 0.5),
        lively: clamp01(Number.isFinite(Number(parsed.lively)) ? Number(parsed.lively) : 0),
        direct: clamp01(Number.isFinite(Number(parsed.direct)) ? Number(parsed.direct) : 0),
        engaged: clamp01(Number.isFinite(Number(parsed.engaged)) ? Number(parsed.engaged) : 0),
        updatedAt: Number(parsed.updatedAt) || 0
      };
    }
  }
  cache.set(key, st);
  return st;
}

function save(st) {
  const file = fileOf(st.qq);
  if (!file) return;
  try {
    writeJsonAtomic(file, st, { pretty: 1 });
  } catch { /* 落盘失败不影响本轮对话 */ }
}

/**
 * 把一次新观察并进长期画像（按样本量加权平均，老样本不会被一次反常推翻）。
 * @returns {{ok:boolean, reason?:string, profile?:object, samples?:number}}
 */
export function observeProfile(qq, entries, { limit = 80, minSamples = DEFAULT_MIN_SAMPLES, now = Date.now() } = {}) {
  const key = String(qq || '').trim();
  if (!key) return { ok: false, reason: '没有 QQ，记不了' };
  const snap = buildMemberProfile(entries, { limit, minSamples, senderId: key });
  if (!snap.enough) return { ok: false, reason: `样本不足（${snap.samples} < ${minSamples}）`, samples: snap.samples };

  const st = load(key);
  const total = Math.min(MAX_PROFILE_SAMPLES, st.samples + snap.samples);
  // 按样本量加权：老画像权重 = 老样本数 / 总样本数。样本越多越稳定，符合"越相处越懂"。
  const wOld = total === 0 ? 0 : st.samples / total;
  const wNew = total === 0 ? 1 : snap.samples / total;
  st.warm = round3(st.warm * wOld + snap.warm * wNew);
  st.lively = round3(st.lively * wOld + snap.lively * wNew);
  st.direct = round3(st.direct * wOld + snap.direct * wNew);
  st.engaged = round3(st.engaged * wOld + snap.engaged * wNew);
  st.samples = total;
  st.updatedAt = now;
  save(st);
  return { ok: true, profile: { ...st }, samples: total };
}

/** 读某人的长期画像（没有 → 返回 enough:false 的占位，不硬给）。 */
export function getProfile(qq) {
  const st = load(String(qq || '').trim());
  if (!st || !st.samples) return { samples: 0, enough: false, warm: 0.5, lively: 0, direct: 0, engaged: 0 };
  return { samples: st.samples, enough: true, warm: st.warm, lively: st.lively, direct: st.direct, engaged: st.engaged };
}

/** 直接产出提示词段（orchestrator 用）。 */
export function formatProfileForPrompt(qq) {
  return formatMemberProfile(getProfile(qq));
}
