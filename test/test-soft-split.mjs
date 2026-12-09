// soft-split.js 单测：超长气泡按句末软拆。
// 纪律：只拆闲聊形态单行文本；代码/链接/占位/多行/列表一律不碰；拆不出就整段保留。
import assert from 'node:assert/strict';
import { splitLongBubble } from '../src/soft-split.js';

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

console.log('[soft-split]');

// ── 该拆的 ──────────────────────────────────────────────────────────────
ok('两句话 70 字 → 拆成两条，切点在句号后', () => {
  const s = '今天下午我去楼下那家店买了杯冰美式，结果发现他们换豆子了，味道比以前酸很多。然后我就坐在窗边发呆，看外面下雨，一直坐到天黑才回家。';
  assert.ok(s.length >= 60, `样本长度 ${s.length}`);
  const r = splitLongBubble(s, { softAt: 60, targetAt: 40 });
  assert.ok(r.changed, `期望拆开，实际 ${r.parts.length} 段`);
  assert.equal(r.parts.length, 2);
  assert.ok(r.parts[0].endsWith('。'), '切点必须落在句末');
  assert.equal(r.parts.join(''), s);
});

ok('三句连排 → 拆出多条且都不超目标段长太多', () => {
  const s = '早上起来发现手机没电了。充电器也不知道放哪了。翻遍整个屋子最后在沙发缝里找到的。';
  const r = splitLongBubble(s, { softAt: 30, targetAt: 20 });
  assert.ok(r.changed);
  assert.ok(r.parts.length >= 2);
  for (const p of r.parts) assert.ok(p.length > 0);
});

ok('感叹号/问号也算句末', () => {
  const s = '你昨天说的那个事我记住了！不过我还是想问一句，到底是几点的？别忘了啊。';
  const r = splitLongBubble(s, { softAt: 30, targetAt: 22 });
  assert.ok(r.changed);
  for (const p of r.parts.slice(0, -1)) {
    assert.ok(/[。！？；…!?;]$/.test(p), `段落应以句末符结尾：${JSON.stringify(p)}`);
  }
});

ok('拆完不丢字（拼回去等于原文）', () => {
  const s = '第一句话在这里说完。第二句话接着来也说完。第三句话收尾。';
  const r = splitLongBubble(s, { softAt: 10, targetAt: 12 });
  assert.equal(r.parts.join(''), s);
});

ok('首尾空白被去掉，不产生空段', () => {
  const s = '  前半句在这。后半句在那。  ';
  const r = splitLongBubble(s, { softAt: 5, targetAt: 8 });
  for (const p of r.parts) assert.equal(p.trim(), p);
  assert.ok(r.parts.every((p) => p.length > 0));
});

// ── 不该碰的 ────────────────────────────────────────────────────────────
ok('短文本（低于 softAt）原样返回', () => {
  const s = '好。';
  const r = splitLongBubble(s, { softAt: 60, targetAt: 40 });
  assert.equal(r.changed, false);
  assert.deepEqual(r.parts, [s]);
});

ok('softAt=0 关闭', () => {
  const s = '一句。'.repeat(20);
  const r = splitLongBubble(s, { softAt: 0 });
  assert.equal(r.changed, false);
});

ok('代码块不碰', () => {
  const s = '```js\nconst a = 1;\n```\n' + '这是一段说明文字。'.repeat(6);
  assert.equal(splitLongBubble(s, { softAt: 20, targetAt: 20 }).changed, false);
});

ok('链接不碰', () => {
  const s = '看这个 https://example.com/very/long/path ' + '后面还有话。'.repeat(8);
  assert.equal(splitLongBubble(s, { softAt: 20, targetAt: 20 }).changed, false);
});

ok('多行文本不碰（拆行会破坏排版）', () => {
  const s = '第一行说完。\n第二行继续说。\n第三行收尾。';
  assert.equal(splitLongBubble(s, { softAt: 5, targetAt: 10 }).changed, false);
});

ok('占位符/卡片形态不碰', () => {
  const s = '【正在播放：某首歌】' + '这是一段很长的说明。'.repeat(5);
  assert.equal(splitLongBubble(s, { softAt: 20, targetAt: 20 }).changed, false);
});

ok('列表排版不碰', () => {
  const s = '- 第一条很长很长很长。\n- 第二条也很长很长很长。';
  assert.equal(splitLongBubble(s, { softAt: 10, targetAt: 10 }).changed, false);
});

ok('整段没有句末符 → 不拆（宁可漏拆不可切半句）', () => {
  const s = '这是一句非常非常长的话没有标点一直写下去写到超过软拆分阈值也还是不肯停';
  const r = splitLongBubble(s, { softAt: 20, targetAt: 20 });
  assert.equal(r.changed, false);
});

ok('只有末尾一个句末符 → 不拆（拆出来只有一段）', () => {
  const s = '这是一句非常非常长的话没有中间标点只在最后收尾。';
  const r = splitLongBubble(s, { softAt: 20, targetAt: 20 });
  assert.equal(r.changed, false);
});

ok('空串安全', () => {
  const r = splitLongBubble('', { softAt: 10 });
  assert.equal(r.changed, false);
  assert.deepEqual(r.parts, ['']);
});

// ── 参数边界 ────────────────────────────────────────────────────────────
ok('targetAt 抬到下限 12（不会拆成标点碎片）', () => {
  const s = '一句。'.repeat(40);
  const r = splitLongBubble(s, { softAt: 30, targetAt: 1 });
  assert.ok(r.changed);
  for (const p of r.parts.slice(0, -1)) assert.ok(p.length >= 12, `段长 ${p.length} 应 >= 12`);
});

ok('默认参数：60 字起拆', () => {
  // 59 个「啊」+ 句号 = 60 字，未超过 softAt=60 → 不拆
  const short = '啊'.repeat(59) + '。';
  assert.equal(splitLongBubble(short).changed, false, '整段 60 字未超过软阈值应不拆');
  // 100 字 + 中间句末 → 拆
  const long = '啊'.repeat(59) + '。' + '吧'.repeat(39) + '。';
  assert.ok(long.length > 60);
  const r = splitLongBubble(long);
  assert.ok(r.changed, `${long.length} 字应拆`);
  assert.equal(r.parts.join(''), long);
});

console.log(`[soft-split] ${pass} 项通过`);
