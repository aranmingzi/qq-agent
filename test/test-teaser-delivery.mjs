// 空交付拦截自测 —— 「拿去，不许嫌字多啊」后面什么都没有。
//
// 事故（2026-10-31 21:52，group:10000003）：
//   主人：「我要学习，你告诉我启示的知识就行了」
//   她  ：「行吧行吧，那就勉为其难给你上点干货」+「拿去，不许嫌字多啊」
//   然后 load_tools 装了 webRead，一次 web_fetch 都没调，直接 finish。
//   正文从头到尾没有生成过 —— 用户看到的就是一句"拿去"后面一片空白。
//
// 这一层就是那道闸：只要这一轮发的全是预告、一条实质内容都没有，就拦住收尾。

import assert from 'node:assert';
import { looksLikeTeaser, teaserOnlyDelivery } from '../src/monologue-guard.js';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass += 1; console.log('  ✓', name); }
  catch (e) { console.error('  ✗', name, '\n   ', e.message); process.exitCode = 1; }
}

console.log('\n[1] looksLikeTeaser：认得出预告');
ok('事故原文两条都算预告', () => {
  assert.equal(looksLikeTeaser('拿去，不许嫌字多啊'), true);
  assert.equal(looksLikeTeaser('行吧行吧，那就勉为其难给你上点干货'), true);
});
ok('常见预告口吻', () => {
  for (const t of ['拿去', '马上给你', '我这就写', '这就整理', '整理好就发你', '给你上点干货', '来点干货']) {
    assert.equal(looksLikeTeaser(t), true, t);
  }
});
ok('正常短句不是预告', () => {
  for (const t of ['行', '骂你啥了', '草 他有病吧', '今天好热啊', '在的', '等我看看']) {
    assert.equal(looksLikeTeaser(t), false, t);
  }
});
ok('超过 40 字的长文不算预告（那是正文）', () => {
  const long = '拿去，' + '这事得从三年前说起，'.repeat(6);
  assert.ok(long.length > 40);
  assert.equal(looksLikeTeaser(long), false);
});
ok('带换行的多行文本不算预告', () => {
  assert.equal(looksLikeTeaser('拿去\n第一段正文'), false);
});
ok('空值不炸', () => {
  assert.equal(looksLikeTeaser(''), false);
  assert.equal(looksLikeTeaser(null), false);
  assert.equal(looksLikeTeaser(undefined), false);
});

console.log('\n[2] teaserOnlyDelivery：只有预告 = 空交付');
ok('★ 事故原文（两条预告，无正文）→ 判为空交付', () => {
  const sent = [
    { type: 'text', text: '行吧行吧，那就勉为其难给你上点干货' },
    { type: 'text', text: '拿去，不许嫌字多啊' }
  ];
  const r = teaserOnlyDelivery(sent);
  assert.ok(r, '这两条必须被认成空交付');
  assert.equal(r.teasers.length, 2);
});
ok('预告 + 正文 → 不算空交付', () => {
  const sent = [
    { type: 'text', text: '拿去，不许嫌字多啊' },
    { type: 'text', text: '第一，得先看清楚谁是你的敌人。第二，农民问题是中国革命的基本问题，这一条得掰开说：' }
  ];
  assert.equal(teaserOnlyDelivery(sent), null);
});
ok('全程正经说话（无预告）→ null', () => {
  const sent = [{ type: 'text', text: '行' }, { type: 'text', text: '骂你啥了' }];
  assert.equal(teaserOnlyDelivery(sent), null);
});
ok('夹了非文本（表情/图片/文件）→ null：那已经算交付了', () => {
  const sent = [
    { type: 'text', text: '拿去' },
    { type: 'image', text: '' }
  ];
  assert.equal(teaserOnlyDelivery(sent), null);
});
ok('带换行的多行消息算正文', () => {
  const sent = [{ type: 'text', text: '拿去\n启示有三条：' }, { type: 'text', text: '马上给你' }];
  assert.equal(teaserOnlyDelivery(sent), null);
});
ok('空数组 / 非数组 → null（什么都没发是另一条路管的）', () => {
  assert.equal(teaserOnlyDelivery([]), null);
  assert.equal(teaserOnlyDelivery(null), null);
  assert.equal(teaserOnlyDelivery(undefined), null);
});
ok('只有空白文本 → null', () => {
  assert.equal(teaserOnlyDelivery([{ type: 'text', text: '   ' }]), null);
});

console.log(`\nteaser-delivery 空交付拦截自测通过 ✅ （${pass} 项）`);
