#!/usr/bin/env node
// 行为评测集 CLI（2026-10-31）。
//
// 用法：
//   node scripts/behavior-eval.mjs                # 全量
//   node scripts/behavior-eval.mjs --days 7       # 最近 7 天
//   node scripts/behavior-eval.mjs --json         # 只出 JSON（给别的脚本吃）
//   node scripts/behavior-eval.mjs --save         # 写快照到 data/behavior-eval/<日>.json
//   node scripts/behavior-eval.mjs --human        # 顺带重算人类基线（慢，默认用冻结常量）
//   node scripts/behavior-eval.mjs --miss         # 只列"该说没说"的明细
//
// 为什么要有它（承接 docs/架构对标-市面顶尖agent-2026-10-31.md §5）：
//   闸门层的指标（named 94→2、tool-denied 次数）全是**输入侧**的。
//   一个只在"少说话"维度优化的系统，最后会安静到没人发现它坏了。
//   这个脚本给三个输出侧指标：轮到她说话时说不说得出、别人对别人说她闭不闭嘴、
//   没人叫她时她多爱插话 —— 每个都对着一个人类基线。
//
// 为什么零 token：
//   "该不该开口"这层判定是确定性代码（addressee.js / reply-gate.js），
//   真实 session 的 trigger 直接重放即可，不调模型。
//   表达层复用 rule-audit.js 的 21 条检出器，不另写一套。
//
// 隐私：只统计计数，明细最多打 60 字摘要；--save 的快照只含计数与 id。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, renderReport, BUCKET, SILENCE, HUMAN_BASELINE, MIN_SAMPLE } from '../src/behavior-eval.js';
import { auditRuns, selfTest as ruleSelfTest, shapeRun } from '../src/rule-audit.js';
import { addresseeOf, TARGET } from '../src/addressee.js';
import { getConfig } from '../src/config.js';
import { personaAliases } from '../src/personas.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SESSION_DIR = path.join(ROOT, 'data', 'sessions');
const MSG_DIR = path.join(ROOT, 'data', 'messages');
const OUT_DIR = path.join(ROOT, 'data', 'behavior-eval');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = (name) => process.argv.includes(`--${name}`);

const DAYS = Math.max(0, Number(arg('days', '0')) || 0);
const since = DAYS ? Date.now() - DAYS * 86400000 : 0;
const Z = { ok: [...process.argv].includes('--json') };

// ── 读历史 ────────────────────────────────────────────────────
let files = [];
try { files = fs.readdirSync(SESSION_DIR).filter((f) => f.endsWith('.json')); } catch { files = []; }
const sessions = [];
for (const f of files) {
  let j;
  try { j = JSON.parse(fs.readFileSync(path.join(SESSION_DIR, f), 'utf8')); } catch { continue; }
  if (!Array.isArray(j.trigger) || !j.trigger.length) continue;
  if (since && Number(j.startedAt) < since) continue;
  sessions.push(j);
}

// ── selfId：参数 → config → 从 reply.self 反推 ────────────────────
function inferSelfId(list) {
  for (const j of list) {
    for (const e of Array.isArray(j.trigger) ? j.trigger : []) {
      if (e?.reply?.self && e.reply.senderId) return String(e.reply.senderId);
    }
  }
  return '';
}
let selfId = String(arg('self-id', '')).trim();
if (!selfId) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'config.json'), 'utf8'));
    selfId = String(cfg?.onebot?.selfId || cfg?.selfId || '').trim();
  } catch { /* 没有 config 就往下走 */ }
}
if (!selfId) selfId = inferSelfId(sessions);

if (!sessions.length) {
  const msg = `data/sessions 里没有可用的会话（需要带 trigger 的）；先让她跑几轮再看。`;
  if (Z.ok) { console.log(JSON.stringify({ error: msg }, null, 1)); process.exit(0); }
  console.error(`\n没有数据：${msg}\n`);
  process.exit(0);
}

// ── 别名 ──────────────────────────────────────────────────────
let aliases = ['小鲸鱼', '小鲸鱼'];
try {
  const persona = getConfig().persona;
  aliases = [...new Set([...personaAliases(persona), ...aliases].filter(Boolean))];
} catch { /* 配置读不出来就用兜底 */ }
const selfNickname = aliases[0] || '';

const opts = { aliases, selfIds: selfId ? [selfId] : [], selfNickname };
const { labels, summary } = evaluate(sessions, opts);

// ── 表达层：直接借 rule-audit 的检出器 ───────────────────────────
const ruleSelf = ruleSelfTest();
const ruleReport = auditRuns(sessions.map((s) => ({ ...s, sent: Array.isArray(s.sent) ? s.sent : [] })));
const ruleFailed = new Set(ruleSelf.failures.map((x) => x.id));

// ── 人类基线（可选重算）─────────────────────────────────────────
function computeHuman() {
  const PH = /^\[(拍一拍|卡片|图片|表情|文件|语音|视频|合并转发|链接)/;
  let mfiles = [];
  try { mfiles = fs.readdirSync(MSG_DIR).filter((f) => f.endsWith('.json')); } catch { mfiles = []; }
  const ao = { aliases: [], selfIds: [], selfNickname: '' };
  let afterOther = 0, thirdParty = 0, afterNone = 0, thirdAfterNone = 0;
  let asked = 0, answered1 = 0, answered3 = 0;
  for (const f of mfiles) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(MSG_DIR, f), 'utf8')); } catch { continue; }
    const msgs = (j.messages || []).filter((m) => m && typeof m.text === 'string' && !m.self && !PH.test(m.text));
    for (let i = 0; i < msgs.length; i += 1) {
      const cur = msgs[i];
      const nx = msgs[i + 1];
      const info = addresseeOf(cur, ao);
      const curId = String(cur.senderId);
      if (nx) {
        const nxId = String(nx.senderId);
        if (info.target === TARGET.OTHER) {
          afterOther += 1;
          if (nxId !== curId) thirdParty += 1;
        } else if (info.target === TARGET.NONE) {
          afterNone += 1;
          if (nxId !== curId) thirdAfterNone += 1;
        }
      }
      // 真人被 @ 后回话率
      const ats = String(cur.text || '').match(/@([^\s@，。、；;：:！!？?~～"'“”‘’（）()【】\[\]]{1,24})/g) || [];
      const names = ats.map((x) => x.slice(1).trim()).filter((x) => x && x !== 'all');
      if (!names.length) continue;
      asked += 1;
      for (let k = 1; k <= 3 && i + k < msgs.length; k += 1) {
        const t = String(msgs[i + k].senderName || '').trim();
        if (names.includes(t)) { answered3 += 1; if (k === 1) answered1 += 1; break; }
      }
    }
  }
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
  return {
    answeredWithin1: pct(answered1, asked),
    answeredWithin3: pct(answered3, asked),
    thirdPartyAfterOther: pct(thirdParty, afterOther),
    thirdPartyAfterNone: pct(thirdAfterNone, afterNone),
    sampleOf: { atRealPerson: asked, afterOther, afterNone }
  };
}

const human = has('human') ? computeHuman() : HUMAN_BASELINE;

// ── 输出 ──────────────────────────────────────────────────────
if (Z.ok) {
  console.log(JSON.stringify({
    generatedFor: new Date().toISOString(),
    selfId, aliases, days: DAYS || 'all',
    summary,
    human,
    rules: ruleReport.rules.map((r) => ({ id: r.id, rate: r.rate, target: r.target, ok: r.ok, gauge: r.gauge, selfTestFailed: ruleFailed.has(r.id) })),
    misses: labels.filter((l) => l.countAsMiss).map((l) => l.id)
  }, null, 1));
  process.exit(0);
}

console.log('\n' + renderReport(summary, { title: '行为评测集' }));
console.log(`\n样本：${sessions.length} 份会话（${DAYS ? `最近 ${DAYS} 天` : '全量'}）· selfId ${selfId || '(未识别)'} · 别名 ${aliases.join('/')}`);

// 人类基线
console.log('\n人类基线（data/messages 真人消息）');
const hb = (k, label) => {
  const v = human[k];
  if (v == null) return;
  console.log(`  ${label}：${v}%`);
};
hb('answeredWithin1', '被 @ 后 1 条内回话');
hb('answeredWithin3', '被 @ 后 3 条内回话');
hb('thirdPartyAfterOther', 'A 对 B 说话后第三方插话');
hb('thirdPartyAfterNone', '没人被点名时换人说话');
if (human.sampleOf) {
  console.log(`  样本：@真人 ${human.sampleOf.atRealPerson} / 对别人说 ${human.sampleOf.afterOther} / 无人点名 ${human.sampleOf.afterNone}`);
}

// 一句话结论
const m = summary.metrics;
const line = [];
if (m.speakRate.value != null) line.push(`轮到她说话时应答 ${m.speakRate.value}%（${m.speakRate.hit}/${m.speakRate.total}，已扣除配额/报错/中断）`);
if (m.proactiveRate.value != null && human.thirdPartyAfterNone != null) {
  const d = Math.round((m.proactiveRate.value - human.thirdPartyAfterNone) * 10) / 10;
  line.push(`没人叫她时插话 ${m.proactiveRate.value}%，比真人 ${d >= 0 ? '高' : '低'} ${Math.abs(d)} 个点`);
}
if (m.overreachRate.value != null && human.thirdPartyAfterOther != null) {
  const d = Math.round((m.overreachRate.value - human.thirdPartyAfterOther) * 10) / 10;
  line.push(`别人对别人说她接了 ${m.overreachRate.value}%，比真人 ${d >= 0 ? '高' : '低'} ${Math.abs(d)} 个点`);
}
if (line.length) console.log('\n结论：' + line.join('；') + '。');

// 漏回明细
const misses = labels.filter((l) => l.countAsMiss);
if (misses.length || has('miss')) {
  console.log(`\n该说没说（${misses.length} 条，最多列 10）`);
  const byId = new Map(sessions.map((s) => [String(s.id || ''), s]));
  for (const l of misses.slice(0, 10)) {
    const s = byId.get(l.id) || {};
    const first = (Array.isArray(s.trigger) ? s.trigger : [])[0];
    const head = first ? `${first.senderName}：${String(first.text || '').slice(0, 60)}` : '(无 trigger)';
    console.log(`  ${l.id}  ${l.silenceKind}  ${head}`);
  }
}

// 表达层
const shown = ruleReport.rules.filter((r) => r.total > 0);
if (shown.length) {
  console.log('\n表达层（复用 rule-audit 的检出器，只看实际发出的气泡）');
  for (const r of shown) {
    const flag = ruleFailed.has(r.id) ? ' ?' : '';
    console.log(`  ${String(r.rate).padStart(5)}%  ${r.id.padEnd(18)} ${r.hits}/${r.total}（目标 ${r.target}%）${flag}`);
  }
  if (ruleFailed.size) console.log(`  ? = 检出器自检没过（样本对不上），它的 0% 不能当"规则有效"`);
}

const weak = summary.unreliable.filter((u) => u.total > 0);
if (weak.length) {
  console.log(`\n⚠ 样本不足 ${MIN_SAMPLE} 的指标（别当真）：${weak.map((u) => `${u.metric}=${u.total}`).join('、')}`);
}

// 快照
if (has('save')) {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const dayKey = new Date().toISOString().slice(0, 10);
    const file = path.join(OUT_DIR, `${dayKey}.json`);
    fs.writeFileSync(file, JSON.stringify({
      dayKey, generatedFor: new Date().toISOString(), selfId, days: DAYS || 'all',
      summary, human,
      rules: Object.fromEntries(ruleReport.rules.map((r) => [r.id, { rate: r.rate, target: r.target, total: r.total }])),
      missIds: misses.map((l) => l.id)
    }, null, 1), 'utf8');
    console.log(`\n已写快照：${path.relative(ROOT, file)}`);
  } catch (error) {
    console.warn('[behavior-eval] 快照写入失败（不影响本次结果）：', error?.message ?? error);
  }
}
console.log('');
