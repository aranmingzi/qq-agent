// self-rhythm.js 单测：量她自己的反问率/长条占比/连问。
//
// 最该钉住的是**沉默方向**：样本不足、没有可提醒的项目时必须返回空串 ——
// 一段"你又有毛病了"比不说更糟（模型会开始表演自我修正）。
import assert from 'node:assert/strict';
import { analyzeSelfRhythm, renderSelfRhythm, DEFAULTS } from '../src/self-rhythm.js';

let pass = 0;
const ok = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log('  ✓', name);
  } catch (error) {
    console.error('  ✗', name, '\n    ', error?.message ?? error);
    process.exitCode = 1;
  }
};

console.log('[self-rhythm]');

/** 造 n 条自己的发言。 */
function selfMsgs(texts) {
  return texts.map((t, i) => ({ self: true, text: t, ts: 1000 + i }));
}

// ── 反问率 ──────────────────────────────────────────────────────────────
ok('连问到底 → 命中 ask + streak，且有提醒文案', () => {
  const r = analyzeSelfRhythm(selfMsgs([
    '你不觉得这样很奇怪吗？',
    '那你说该怎么办？',
    '是不是应该换个思路？',
    '你有没有想过别人怎么想？',
    '这样真的好吗？',
    '你觉得呢？'
  ]), { config: { minSamples: 6 } });
  assert.equal(r.checked, 6);
  assert.equal(r.askCount, 6);
  assert.equal(r.askRatio, 1);
  assert.ok(r.warns.includes('ask'));
  assert.ok(r.warns.includes('streak'));
  assert.ok(r.text.includes('反问'));
});

ok('全是陈述 → 不提醒（空串）', () => {
  const r = analyzeSelfRhythm(selfMsgs([
    '今天好热。', '我去吃饭了。', '刚才在忙。', '这就来。', '嗯嗯。', '收到了。'
  ]), { config: { minSamples: 6 } });
  assert.equal(r.askCount, 0);
  assert.deepEqual(r.warns, []);
  assert.equal(r.text, '');
});

ok('反问占比在阈值下方 → 不提醒', () => {
  // 6 条里 2 条反问 = 33%，低于 45% 阈值
  const r = analyzeSelfRhythm(selfMsgs([
    '今天好热。', '你去哪了？', '我去吃饭了。', '刚才在忙。', '这好吃吗？', '嗯嗯。'
  ]), { config: { minSamples: 6, askRatioWarn: 0.45 } });
  assert.equal(r.askCount, 2);
  assert.equal(r.askRatio, 0.33);
  assert.ok(!r.warns.includes('ask'));
});

ok('句末"吗/呢/吧"不带问号也算反问', () => {
  const r = analyzeSelfRhythm(selfMsgs([
    '这样吧', '你说呢', '行吗', '好吧', '可以吧', '那就这样吧'
  ]), { config: { minSamples: 6 } });
  assert.equal(r.askCount, 6, `实际 ${r.askCount}`);
});

ok('长陈述句（句号收尾、无问号）不算反问 —— 不误伤正常说话', () => {
  const r = analyzeSelfRhythm(selfMsgs([
    '我昨天在楼下那家店吃了饭然后回家睡觉了。',
    '今天上班路上堵了半小时才到公司。',
    '刚才看完了那个剧的最后一集，结局有点仓促。',
    '晚上打算早点睡明天还要早起。',
    '天气转凉了记得加衣服别感冒。',
    '这周的事情基本都做完了。'
  ]), { config: { minSamples: 6 } });
  assert.equal(r.askCount, 0);
});

ok('连续反问从最近一条往回数（中间断开就归零）', () => {
  const r = analyzeSelfRhythm(selfMsgs([
    '你好吗？', '好的。', '在吗？', '走吗？', '真的？', '确定？'
  ]), { config: { minSamples: 6 } });
  assert.equal(r.streak, 4, `实际 ${r.streak}`);
});

// ── 长条占比 ────────────────────────────────────────────────────────────
ok('长条占比超阈值 → 命中 long', () => {
  const long = '这是一段很长的发言内容用来测试长条占比是否会被正确统计出来并且触发提醒'.repeat(2);
  const r = analyzeSelfRhythm(selfMsgs([long, long, long, long, '好', '嗯']), {
    config: { minSamples: 6, longRatioWarn: 0.5, softSplitAt: 60 }
  });
  assert.equal(r.longRatio, 0.67);
  assert.ok(r.warns.includes('long'));
  assert.ok(r.text.includes('长条'));
});

ok('softSplitAt 可覆盖（跟 send.softSplitAt 对齐）', () => {
  const s40 = '啊'.repeat(40);
  const r = analyzeSelfRhythm(selfMsgs([s40, s40, s40, '好', '嗯', '行']), {
    config: { minSamples: 6, softSplitAt: 30, longRatioWarn: 0.5 }
  });
  assert.ok(r.longRatio > 0, `softSplitAt=30 时 40 字应算长条，实际 ${r.longRatio}`);
});

// ── 沉默方向（最重要）─────────────────────────────────────────────────
ok('样本不足 → enough=false 且不产出文案', () => {
  const r = analyzeSelfRhythm(selfMsgs(['在吗？', '真的？']), { config: { minSamples: 6 } });
  assert.equal(r.enough, false);
  assert.equal(r.text, '');
  assert.deepEqual(r.warns, []);
});

ok('enabled=false → 整段不出现', () => {
  const r = analyzeSelfRhythm(selfMsgs(['在吗？', '真的？', '走吗？', '好吗？', '是吗？', '对吧？']), {
    config: { enabled: false }
  });
  assert.equal(r.enabled, false);
  assert.equal(r.text, '');
});

ok('对方的消息不参与统计（只量自己）', () => {
  const entries = [
    ...selfMsgs(['好的。', '嗯嗯。', '收到。', '这就来。', '在忙。', '马上。']),
    ...Array.from({ length: 10 }, (_, i) => ({ self: false, text: '你为什么不理我？', ts: i }))
  ];
  const r = analyzeSelfRhythm(entries, { config: { minSamples: 6 } });
  assert.equal(r.checked, 6, `只该数自己的 6 条，实际 ${r.checked}`);
  assert.equal(r.askCount, 0);
});

ok('纯占位符（[表情]）不算一次"说话"', () => {
  const entries = [
    ...selfMsgs(['好的。', '嗯嗯。', '收到。']),
    { self: true, text: '[表情:微笑]', ts: 9 },
    { self: true, text: '[图片]', ts: 10 }
  ];
  const r = analyzeSelfRhythm(entries, { config: { minSamples: 3 } });
  assert.equal(r.checked, 3, `占位符应被剔除，实际 ${r.checked}`);
});

ok('limit 只取最近 N 条', () => {
  const many = selfMsgs(Array.from({ length: 50 }, (_, i) => (i < 44 ? '好的。' : '真的吗？')));
  const r = analyzeSelfRhythm(many, { config: { minSamples: 6 }, limit: 6 });
  assert.equal(r.checked, 6);
  assert.equal(r.askCount, 6, '最近 6 条应该全是反问');
});

// ── 渲染 ────────────────────────────────────────────────────────────────
ok('renderSelfRhythm 空输入返回空串', () => {
  assert.equal(renderSelfRhythm({}), '');
  assert.equal(renderSelfRhythm({ warns: [] }), '');
});

ok('ask 命中时文案里带具体数字，不是空泛的"少问点"', () => {
  const text = renderSelfRhythm({ checked: 10, askCount: 6, askRatio: 0.6, streak: 3, longRatio: 0, warns: ['ask', 'streak'] });
  assert.ok(text.includes('10'), '要带样本数');
  assert.ok(text.includes('6'), '要带命中数');
  assert.ok(text.includes('60%'), '要带占比');
});

ok('只有 streak 没有 ask 时单独给一句（不长篇大论）', () => {
  const text = renderSelfRhythm({ checked: 10, askCount: 2, askRatio: 0.2, streak: 2, longRatio: 0, warns: ['streak'] });
  assert.ok(text.includes('连着 2 条'));
  assert.ok(!text.includes('60%'));
});

ok('medians 是确定性的（同输入同输出，可断言）', () => {
  const entries = selfMsgs(['啊啊', '啊啊啊啊', '啊啊啊啊啊啊', '啊啊啊啊啊啊啊啊', '好', '好']);
  const a = analyzeSelfRhythm(entries, { config: { minSamples: 6 } });
  const b = analyzeSelfRhythm(entries, { config: { minSamples: 6 } });
  assert.deepEqual(a, b);
});

ok('DEFAULTS 里的阈值是"真人闲聊"量级（不是 0.1 这种过敏值）', () => {
  assert.ok(DEFAULTS.askRatioWarn >= 0.35 && DEFAULTS.askRatioWarn <= 0.6);
  assert.ok(DEFAULTS.minSamples >= 4);
});

console.log(`[self-rhythm] ${pass} 项通过`);
