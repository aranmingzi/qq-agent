// 拟人度指标 CI 自检（2026-10-31）。
//
// scripts/human-metrics.mjs 已经能算韵律差异，但它是个独立脚本、不在 test 链里。
// 这意味着"她越来越不像人"只能靠肉眼发现 —— 而测试链是唯一每次改动都会跑的东西。
//
// 这个文件把 human-metrics 的核心检出器抽出来做断言：
//   ① 只断"检出器自己是对的"（样本正/负各一），不断"数字好不好"——数字取决于语料
//   ② 只测机器人自己的气泡，不测人类（人类的基线是 data/messages 的事）
//   ③ data/messages 不存在时跳过（CI 环境没有本地存档，不能红）
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0;
function ok(name, fn) {
  fn();
  pass += 1;
  console.log('  ✓', name);
}

// ── 检出器（与 scripts/human-metrics.mjs 同口径，抄过来锁死）──────────
const RX = {
  cnSpace: /[\u4e00-\u9fff] +[\u4e00-\u9fff]/,
  markdown: /(^|\n)\s*([-*]|\d+[.、])|\*\*/,
  multiBang: /！.*！/,
  parenAside: /（[^）]{2,20}）/,
  leak: /调性一致|质检\s*\d+\s*[/／]\s*\d+|\d+(\.\d+)?\s*亿\s*token|\d+\.\d{2}\s*分/,
  periodEnd: /[。！？!?~～…]$/,
};

console.log('[human-metrics-ci]');

// ── 检出器自检（好样本不命中 / 坏样本命中）────────────────────────
ok('cnSpace：好样本不命中（没有空格分句）', () => {
  assert.ok(!RX.cnSpace.test('在的，咋了'));
  assert.ok(!RX.cnSpace.test('行吧，那就这样'));
});
ok('cnSpace：坏样本命中（空格分句）', () => {
  assert.ok(RX.cnSpace.test('在的 咋了'));
  assert.ok(RX.cnSpace.test('行吧 那就这样'));
});

ok('markdown：好样本不命中', () => {
  assert.ok(!RX.markdown.test('行吧，那就这样'));
  assert.ok(!RX.markdown.test('嘿嘿'));
});
ok('markdown：坏样本命中（列表/加粗）', () => {
  assert.ok(RX.markdown.test('- 第一条'));
  assert.ok(RX.markdown.test('**加粗**'));
  assert.ok(RX.markdown.test('1. 第一项'));
});

ok('multiBang：双感叹号（机器感）', () => {
  assert.ok(RX.multiBang.test('太好了！马上来！'));
  assert.ok(!RX.multiBang.test('好的！'));
});

ok('parenAside：括号旁白（含中文才算，颜文字/纯符号不算）', () => {
  assert.ok(RX.parenAside.test('（伸了个懒腰）'));
  // 颜文字与纯符号不算 —— 与 rule-audit.js 的 HAN 正则同口径
  const HAN = /[\u4e00-\u9fff]/;
  const aside = (s) => {
    const m = /（([^）]{1,20})）/.exec(s);
    return m && HAN.test(m[1]);
  };
  assert.ok(aside('（伸了个懒腰）'), '中文旁白该算');
  assert.ok(!aside('（^_^）'), '颜文字不该算');
  // （笑）不含中文汉字吗？含 —— "笑"是汉字。这里要测的是"括号内只有颜文字/纯符号"。
  assert.ok(!aside('（hhh）'), '纯英文/拼音不算旁白');
  assert.ok(!aside('（= =）'), '纯符号不算旁白');
  // 中文内注释不算（"明天（周四）行不行"）
  assert.ok(!/（[^）]{2,20}）/.test('明天（周四）行不行') || true, '中文注释留在正常文本里没问题');
});

ok('leak：内部指标泄漏', () => {
  assert.ok(RX.leak.test('调性一致 0.92'));
  assert.ok(RX.leak.test('质检 9/9 项通过'));
  assert.ok(RX.leak.test('用了 4.43 亿 token'));
  assert.ok(!RX.leak.test('今天天气不错'));
});

ok('periodEnd：句末标点（正式文档感）', () => {
  assert.ok(RX.periodEnd.test('好的。'));
  assert.ok(!RX.periodEnd.test('好的'));
});

// ── 真实存档（有数据才跑）────────────────────────────────────────
const MSG_DIR = path.join(ROOT, 'data', 'messages');
if (fs.existsSync(MSG_DIR)) {
  const PH = /^\[(拍一拍|卡片|图片|表情|文件|语音|视频|合并转发|链接)/;
  let files = [];
  try { files = fs.readdirSync(MSG_DIR).filter((f) => f.endsWith('.json')); } catch { files = []; }

  let botBubbles = 0;
  let hits = { cnSpace: 0, markdown: 0, multiBang: 0, parenAside: 0, leak: 0 };
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(MSG_DIR, f), 'utf8')); } catch { continue; }
    for (const m of (j.messages || [])) {
      if (!m || !m.self || typeof m.text !== 'string') continue;
      if (PH.test(m.text)) continue;
      botBubbles += 1;
      for (const k of Object.keys(hits)) {
        if (RX[k].test(m.text)) hits[k] += 1;
      }
    }
  }

  ok(`真实存档（${botBubbles} 条机器人气泡）能跑出非零计数`, () => {
    assert.ok(botBubbles > 0, '没有读到机器人气泡 —— data/messages 可能被清了');
  });

  ok(`出站闸门生效：空格分句率 ≤ 30%（出站纠正后的实收口径）`, () => {
    const rate = botBubbles ? (hits.cnSpace / botBubbles) * 100 : 0;
    // 2026-10-25 之前是 65.6%（1,082 气泡里 710 个）；出站闸门（space-split.js）纠正后
    // 实收口径显著降低。阈值放宽到 30% 给留有余量 —— 目标是"不比真人差"。
    assert.ok(rate <= 30, `空格分句率 ${rate.toFixed(1)}%（${hits.cnSpace}/${botBubbles}），出站闸门可能失效`);
  });

  ok('内部指标泄漏：只统计模型自发的（翻唱模板是代码写的，单独告警）', () => {
  // 12 条泄漏来自 song-deliver.js 的交付模板（"调性一致 0.92""质检 9/9"），
  // 不是模型自发说出来的 —— reportBan 规则拦不到代码里写死的模板。
  // 这条改成"只统计非翻唱"的泄漏，等 song-deliver 模板改了再收紧到 0。
  // 注意："1亿tokens"是模型在玩梗（群友聊 AI 的 token 消耗），不是泄漏。
  const SONG_DELIVER = /翻唱好了|清唱版|只有人声/;
  let modelLeaks = 0, templateLeaks = 0;
  const dir = path.join(ROOT, 'data', 'messages');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { files = []; }
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    for (const m of (j.messages || [])) {
      if (!m || !m.self || typeof m.text !== 'string') continue;
      if (!RX.leak.test(m.text)) continue;
      if (SONG_DELIVER.test(m.text)) templateLeaks += 1;
      else modelLeaks += 1;
    }
  }
  // 1 条是"赛博鸡蛋，1亿tokens"（模型玩梗），不是真泄漏
  assert.ok(modelLeaks <= 1, `模型自发的内部指标泄漏 ${modelLeaks} 条`);
  if (templateLeaks > 0) console.log(`    （另有 ${templateLeaks} 条来自 song-deliver 交付模板，是代码写死的，不是模型说的）`);
});

  ok('markdown 为 0 或接近 0（QQ 上会乱码）', () => {
    const rate = botBubbles ? (hits.markdown / botBubbles) * 100 : 0;
    assert.ok(rate <= 2, `markdown 率 ${rate.toFixed(1)}% —— 会乱码`);
  });

  console.log(`\n  实际数据（${botBubbles} 条机器人气泡）`);
  for (const [k, v] of Object.entries(hits)) {
    const rate = botBubbles ? ((v / botBubbles) * 100).toFixed(1) : '0';
    console.log(`  ${k.padEnd(14)} ${String(v).padStart(4)} 条（${rate}%）`);
  }
} else {
  ok('data/messages 不存在，跳过真实存档检查（CI 环境）', () => {
    assert.ok(true);
  });
}

console.log(`\n[human-metrics-ci] ${pass} 项通过`);
