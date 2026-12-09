#!/usr/bin/env node
// 反馈 → 证据 → 晋升 CLI（2026-11-03，批次 D1）。
//
// 用法：
//   node scripts/promote-lessons.mjs                 # 扫描会话，自动提候选 + 打报告
//   node scripts/promote-lessons.mjs --json          # 只出 JSON（给面板/别的脚本吃）
//   node scripts/promote-lessons.mjs --days 30       # 只看最近 N 天的会话
//   node scripts/promote-lessons.mjs --list          # 看候选池现状（不动盘）
//   node scripts/promote-lessons.mjs --judge <id>    # 只看某一条差什么
//   node scripts/promote-lessons.mjs --promote <id>  # 晋升（判不过会明说差什么）
//   node scripts/promote-lessons.mjs --reject <id> --why "..."   # 否掉，以后不再提
//   node scripts/promote-lessons.mjs --retract <id>  # 撤回一条正式教训
//   node scripts/promote-lessons.mjs --dry           # 只扫描不写盘
//
// 为什么要有它（承接 docs/QQagent同类对标-2026-10-31.md 的「无行为评测集」那条，
// 以及 personagent 的 promotion.py）：
//   本仓已经有三个"候选池"（memes / expressions / report_feedback），
//   但没有一条统一的门槛回答「凭什么这条能改人设」。
//   这里的答案是三条：minEvents=2 次独立事件、至少 1 次强信号、30 天窗口、
//   且证据必须落在同一个 scope 里（跨群不合并）。
//
// 零 token：全流程确定性，不调模型。
//   自动发现的候选是**模板文本**（"别再这样说：「…」"），不是模型写的教训 ——
//   它的作用是让人一眼看出"这个说法被纠正过 N 次"，要不要留由人决定。
//
// 隐私：报告只打 20 字摘要；--json 里的事件只含 sessionId 与时间。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BEHAVIOR_LESSONS, GATE, PromotionBook, classifyReaction, isStrong, judgePromotion,
  pairFollowUps, personaFingerprint, scopeOf
} from '../src/promotion.js';
import { getConfig, resolvePersona } from '../src/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SESSION_DIR = path.join(ROOT, 'data', 'sessions');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = (name) => process.argv.includes('--' + name);
const Z = { json: has('json') };

const DAYS = Math.max(0, Number(arg('days', '0')) || 0);
const since = DAYS ? Date.now() - DAYS * 86400000 : 0;

// 人设指纹从 src/promotion.js 来（攒证据和注入校验必须同一个源）。

// ── 读会话 ────────────────────────────────────────────────────────────
function loadSessions() {
  let files = [];
  try { files = fs.readdirSync(SESSION_DIR).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const f of files) {
    let j = null;
    try { j = JSON.parse(fs.readFileSync(path.join(SESSION_DIR, f), 'utf8')); } catch { continue; }
    if (!j || !j.chatKey) continue;
    if (since && Number(j.startedAt) < since) continue;
    if (!Array.isArray(j.trigger) || !j.trigger.length) continue;
    out.push(j);
  }
  return out;
}

const sessions = loadSessions();
const book = new PromotionBook();

// ── 子命令：直接操作 ───────────────────────────────────────────────────
function printCounts(c) {
  if (!c) return '';
  return '事件 ' + c.events + ' / 强 ' + c.strong + ' / 会话 ' + c.sessions + (c.spanDays ? ' / 跨 ' + c.spanDays + ' 天' : '');
}

const cmdPromote = arg('promote', '');
const cmdReject = arg('reject', '');
const cmdRetract = arg('retract', '');
const cmdJudge = arg('judge', '');

if (cmdPromote) {
  const r = book.promote(cmdPromote, { by: 'cli' });
  console.log(r.ok ? '已晋升：' + cmdPromote + '（' + printCounts(r.counts) + '）' : '没晋升：' + r.reason + (r.counts ? '（' + printCounts(r.counts) + '）' : ''));
  process.exit(r.ok ? 0 : 1);
}
if (cmdReject) {
  const r = book.reject(cmdReject, { reason: arg('why', ''), by: 'cli' });
  console.log(r.ok ? '已否掉：' + cmdReject + '（以后不再自动提）' : '没否成：' + r.reason);
  process.exit(r.ok ? 0 : 1);
}
if (cmdRetract) {
  const r = book.retract(cmdRetract, { reason: arg('why', ''), by: 'cli' });
  console.log(r.ok ? '已撤回：' + cmdRetract : '没撤回成：' + r.reason);
  process.exit(r.ok ? 0 : 1);
}
if (cmdJudge) {
  const lesson = book.get(cmdJudge);
  if (!lesson) { console.log('没有这条教训：' + cmdJudge); process.exit(1); }
  const v = book.judge(cmdJudge);
  console.log('「' + lesson.text + '」');
  console.log('  状态：' + lesson.status + '　scope：' + lesson.scope);
  console.log('  ' + (v.ok ? '✓ ' : '✗ ') + v.reason);
  console.log('  ' + printCounts(v.counts));
  process.exit(0);
}
if (has('list')) {
  const st = book.stats();
  const all = book.list();
  if (Z.json) { console.log(JSON.stringify({ stats: st, lessons: all }, null, 1)); process.exit(0); }
  console.log('候选池：' + st.total + ' 条（' + Object.entries(st.byStatus).map(([k, v]) => k + ' ' + v).join('、') + '）');
  for (const x of all.slice(0, 40)) {
    const v = book.judge(x.id);
    console.log('  [' + x.status + '] ' + x.id + '  ' + x.text.slice(0, 30) + (x.text.length > 30 ? '…' : ''));
    console.log('      ' + x.scope + '　' + (v.ok ? '可晋升' : v.reason) + '　' + printCounts(v.counts));
  }
  process.exit(0);
}

// ── 扫描：配对"她说了什么 → 对方接着说了什么" ──────────────────────────
const pairs = pairFollowUps(sessions);
const byScope = new Map();
const kinds = {};

let cfg = null;
try { cfg = getConfig(); } catch { cfg = null; }
void cfg;

// 两类候选分开攒：
//   ① 行为级（behavior）—— 「这种场合我怎么应对」。证据是场合，不是某句话，
//      所以能跨句累积，是 QQ 群里唯一攒得起来的规律。
//   ② 文本级（text）—— 「这句话别说」。同一句话很难被同一个人纠正两次，
//      攒到就算，攒不到不硬凑。
for (const p of pairs) {
  const verdict = classifyReaction({
    replyText: p.replyText,
    botText: p.botText,
    direct: p.direct,
    repeated: p.repeated
  });
  kinds[verdict.kind] = (kinds[verdict.kind] || 0) + 1;
  if (verdict.kind === 'neutral') continue;
  let persona = null;
  try { persona = resolvePersona(p.chatKey)?.persona || null; } catch { persona = null; }
  const scope = scopeOf({
    lang: 'zh',
    platform: 'qq',
    persona: persona?.botName || '',
    personaVersion: persona ? personaFingerprint(persona) : '',
    chatKey: p.chatKey
  });
  const ev = { kind: verdict.kind, at: Number(p.startedAt) || 0, sessionId: p.sessionId, note: p.firstText.slice(0, 60) };

  // ① 行为级
  const behaviorText = BEHAVIOR_LESSONS[verdict.kind] || '';
  if (behaviorText) {
    const key = scope + '\u0000behavior\u0000' + behaviorText;
    const cur = byScope.get(key) || { scope, text: behaviorText, kind: verdict.kind, level: 'behavior', events: [] };
    cur.events.push(ev);
    byScope.set(key, cur);
  }

  // ② 文本级：只对她自己说过的话里最短的那条取指纹（一句话一个意思）。
  const botLine = String(p.botText).split('\n').filter(Boolean).pop() || '';
  const head = botLine.replace(/\s+/g, ' ').trim().slice(0, 20);
  if (!head) continue;
  const text = verdict.kind === 'correction'
    ? '别再这样说：「' + head + '」'
    : verdict.kind === 'rejection'
      ? '这个话头他不接：「' + head + '」'
      : '';
  if (!text) continue;   // 正向证据只进统计，不生成"要改"的候选
  const key = scope + '\u0000' + text;
  const cur = byScope.get(key) || { scope, text, kind: verdict.kind, level: 'text', events: [] };
  cur.events.push(ev);
  byScope.set(key, cur);
}

// ── 写盘 + 报告 ───────────────────────────────────────────────────────
const dry = has('dry');
const summary = { scanned: sessions.length, pairs: pairs.length, kinds, proposals: 0, new: 0, existing: 0, skipped: 0, promotable: [] };
const rows = [];

for (const cand of byScope.values()) {
  const ids = new Set(cand.events.map((e) => e.sessionId));
  const strong = cand.events.filter((e) => isStrong(e.kind)).length;
  // 扫描阶段只提"已经像规律"的：同 scope 内至少 2 次、来自 2 个会话。
  // 剩下的留在会话里，等下次攒够 —— 候选池不该被一次口误塞满。
  if (cand.events.length < GATE.minEvents || ids.size < 2 || strong < 1) { summary.skipped += 1; continue; }
  summary.proposals += 1;
  let id = '';
  if (!dry) {
    const r = book.propose({ text: cand.text, scope: cand.scope, source: 'scan', reason: cand.kind + '×' + cand.events.length });
    id = r.id || '';
    if (r.status === 'new') summary.new += 1;
    else if (r.status === 'existing') summary.existing += 1;
    if (r.ok && id) {
      for (const ev of cand.events) {
        book.addEvidence(id, { kind: ev.kind, at: ev.at, sessionId: ev.sessionId, note: ev.note });
      }
    }
  }
  // dry 也要给出真实判定 —— 否则 --dry 永远显示"待攒"，看不出哪些其实已经够格。
  const v = id
    ? book.judge(id)
    : judgePromotion(
      { events: cand.events },
      { now: Date.now(), gate: GATE }
    );
  if (v.ok) summary.promotable.push({ id, text: cand.text, scope: cand.scope });
  rows.push({ id, text: cand.text, scope: cand.scope, kind: cand.kind, level: cand.level, counts: v.counts, ok: v.ok, reason: v.reason });
}

if (Z.json) {
  console.log(JSON.stringify({ summary, rows }, null, 1));
  process.exit(0);
}

console.log('扫描：' + summary.scanned + ' 次会话，配出 ' + summary.pairs + ' 组「她说完 → 对方接着说」');
console.log('判别：' + Object.entries(summary.kinds).map(([k, v]) => k + ' ' + v).join('、'));
if (!summary.pairs) {
  console.log('没有可配对的轮次：需要同一会话里她真的发过话，且之后对方在同一会话又说了话。');
}
console.log('候选：' + summary.proposals + ' 条够门槛（新增 ' + summary.new + '，已存在 ' + summary.existing + '），' + summary.skipped + ' 条证据还不够');
console.log('');
if (!rows.length) {
  console.log('这一批没有新候选。门是：≥' + GATE.minEvents + ' 次事件、≥' + GATE.minStrong + ' 次强信号、≥2 次独立会话、' + GATE.windowDays + ' 天窗口。');
} else {
  for (const r of rows.slice(0, 30)) {
    console.log('  ' + (r.ok ? '✓ 可晋升' : '· 待攒') + '  [' + r.level + ']  ' + (r.id || '(dry)'));
    console.log('      ' + r.text);
    console.log('      ' + r.scope);
    console.log('      ' + printCounts(r.counts) + '　' + r.reason);
  }
}
const st = book.stats();
console.log('');
console.log('候选池现状：' + st.total + ' 条（' + Object.entries(st.byStatus).map(([k, v]) => k + ' ' + v).join('、') + '）');
if (summary.promotable.length) {
  const ids = summary.promotable.map((x) => x.id).filter(Boolean);
  if (ids.length) {
    console.log('可以晋升：' + ids.join('、'));
    console.log('  晋升：node scripts/promote-lessons.mjs --promote <id>');
  } else {
    console.log('这次是 dry-run，上面 ✓ 的条目去掉 --dry 再跑一次就会进候选池。');
  }
}
