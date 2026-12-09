// 通话 TTS 选择的测试。
// 这一层最容易出的错是「静默走错引擎」：用户听到声音变了，但配置和日志都说一切正常。
// 所以下面每条断言都在钉死「什么时候走哪条路」。
import assert from 'node:assert';
import fs from 'node:fs';
import { getConfig } from '../src/config.js';
import {
  synthesizeClip,
  callTtsEngine,
  callVoiceKey,
  gsvCallReady
} from '../src/voice-call-tts.js';

const cfg = getConfig();
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const TTS_SRC = read('../src/voice-call-tts.js');
const GW_SRC = read('../src/voice-gateway.js');

/** 取某个函数体（从 `export async function name` 到下一个顶格 `}`）。 */
function bodyOf(src, name) {
  const start = src.indexOf('export async function ' + name);
  assert.ok(start >= 0, `找不到函数 ${name}`);
  const rest = src.slice(start);
  const end = rest.indexOf('\n}\n');
  return end >= 0 ? rest.slice(0, end + 3) : rest;
}

// ── 1. 垫话合成绝不碰 GSV ────────────────────────────────────────
// 为什么：短音存在的意义是立刻填沉默。GSV 要 1~2 秒，走它就等于没有垫话。
// 用静态检查而不是打桩：GSV 的调用路径经过动态 import，打桩容易漏。
{
  const fn = bodyOf(TTS_SRC, 'synthesizeClip');
  assert.ok(!/gsvSpeak|ensureGsvService|gsvHealth/.test(fn),
    'synthesizeClip 里出现了 GSV 调用 —— 垫话会变慢，失去意义');
  assert.ok(/synthesizeSpeech/.test(fn),
    'synthesizeClip 应该直接走千问 synthesizeSpeech');
  assert.equal(typeof synthesizeClip, 'function', 'synthesizeClip 必须导出');
  console.log('  ✓ synthesizeClip 只走千问，不碰角色本音');
}

// ── 2. 语气标签映射到 GSV 真实存在的情绪档 ────────────────────────
// 不用 style 参数的原因：gsvSpeak 的 style 是拿正则猜中文关键词，
// 而 TONE_INSTRUCTIONS 写的是「语气轻柔、音量偏低」，一个词都不命中，等于没传。
{
  const start = TTS_SRC.indexOf('const TONE_TO_GSV');
  assert.ok(start >= 0, '找不到 TONE_TO_GSV');
  const block = TTS_SRC.slice(start, TTS_SRC.indexOf('});', start) + 3);
  const expected = [
    ['soft', '中立'], ['warm', '开心'], ['excited', '开心'],
    ['serious', '中立'], ['sigh', '难过'], ['whisper', '中立']
  ];
  for (const [tone, gsv] of expected) {
    const line = block.split('\n').find((l) => l.trim().startsWith(tone + ':'));
    assert.ok(line, `TONE_TO_GSV 缺 ${tone}`);
    assert.ok(line.includes(gsv), `${tone} 应映射到 ${gsv}，实际是 ${line.trim()}`);
  }
  // 映射出来的档位必须是 emotions 里真的存在的名字，否则等于没传。
  const legal = new Set(['中立', '开心', '难过', '生气', '吃惊', '恐惧']);
  for (const l of block.split('\n')) {
    const q = l.match(/'([^']+)'/);
    if (!q) continue;
    assert.ok(legal.has(q[1]), `映射目标 ${q[1]} 不是合法情绪档`);
  }
  console.log('  ✓ TONE_TO_GSV 六个语气都映射到真实情绪档');
}

// ── 3. gsvTts=false 时正文直接走千问，连服务都不探 ─────────────────
// 用户关掉它的动机通常是「GSV 老挂」，这时候还去探活只会多等 1.5 秒。
{
  const r = await callTtsEngine({ gsvTts: false });
  assert.equal(r.want, 'qwen');
  assert.equal(r.actual, 'qwen');
  assert.equal(r.gsv.ready, false);
  assert.ok(r.note.includes('gsvTts=false'), 'note 要说清为什么走千问');
  console.log('  ✓ gsvTts=false → 正文与垫话都走千问，且不探活');
}

// ── 4. 开着 gsvTts 但服务没起 → 报 actual=qwen（不撒谎） ──────────
// 这是最关键的一条：配置写着「用角色本音」，实际却回落了千问。
// 状态接口必须报实际值，否则用户查到底也不知道声音为什么变了。
{
  const r = await callTtsEngine({ gsvTts: true });
  assert.equal(r.want, 'gpt-sovits');
  assert.ok(['gpt-sovits', 'qwen'].includes(r.actual), 'actual 只能是这两个值之一');
  if (!r.gsv.ready) {
    assert.equal(r.actual, 'qwen', 'GSV 没就绪时 actual 必须如实报 qwen');
    assert.ok(r.note.includes('回落'), 'note 要说明在回落');
  } else {
    assert.equal(r.actual, 'gpt-sovits');
  }
  console.log(`  ✓ 状态如实报告：want=${r.want} actual=${r.actual}（gsv.ready=${r.gsv.ready}）`);
}

// ── 5. gsvCallReady 与 callTtsEngine 的结论不能自相矛盾 ────────────
{
  const ready = await gsvCallReady();
  const r = await callTtsEngine({ gsvTts: true });
  assert.equal(r.gsv.ready, ready.ready, '两个接口对「服务是否就绪」必须给同一个答案');
  console.log(`  ✓ gsvCallReady 与 callTtsEngine 一致（ready=${ready.ready}）`);
}

// ── 6. 音色 key 跟「设置 → 语音音色」一致 ────────────────────────
{
  const key = callVoiceKey();
  assert.equal(key, String(cfg.audio?.gsvVoice || 'hutao').trim().toLowerCase());
  assert.ok(key.length > 0 && key === key.toLowerCase(), 'key 必须是小写非空');
  console.log(`  ✓ 通话音色跟随配置：${key}`);
}

// ── 7. 正文注入点确实把 tone 传给下游（GSV 靠它换参考音频） ────────
{
  const i = GW_SRC.indexOf('const speaker = createSpeaker({');
  assert.ok(i >= 0, '找不到 createSpeaker 调用');
  const seg = GW_SRC.slice(i, i + 800);
  const hasTone = /synthesize\(\{\s*text:\s*line,\s*tone,\s*instruction\s*\}\)/.test(seg)
    || /text: line,\s*tone,/.test(seg);
  assert.ok(hasTone, 'speaker 的 synthesize 必须把 tone 一起传下去');
  console.log('  ✓ 正文合成把 tone 传下去了（角色本音靠它换参考音频）');
}

// ── 8. 网关支持 synthesizeClip 且优先用它 ────────────────────────
{
  assert.ok(/synthesizeClip = null/.test(GW_SRC),
    'attachVoiceGateway 必须接受 synthesizeClip');
  const i = GW_SRC.indexOf('const clipBank = createClipBank({');
  assert.ok(i >= 0, '找不到 createClipBank 调用');
  const seg = GW_SRC.slice(i, i + 800);
  assert.ok(/if \(synthesizeClip\)/.test(seg), 'clipBank 必须优先走 synthesizeClip');
  assert.ok(/else if \(synthesize\)/.test(seg),
    '没注入 synthesizeClip 时要退回 synthesize（老行为不能变）');
  console.log('  ✓ 垫话优先走 synthesizeClip，没注入时退回 synthesize');
}

// ── 9. defaultSynthesize 仍然能吃 instruction（老调用方不炸） ──────
{
  const i = GW_SRC.indexOf('async function defaultSynthesize');
  assert.ok(i >= 0, '找不到 defaultSynthesize');
  const seg = GW_SRC.slice(i, i + 400);
  assert.ok(/instruction/.test(seg), 'defaultSynthesize 要把 instruction 透传给千问');
  console.log('  ✓ defaultSynthesize 透传 instruction');
}

console.log('\nvoice-call-tts: 9 项通过');
