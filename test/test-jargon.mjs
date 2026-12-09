// 黑话参考（src/jargon.js）自检 —— 全离线，不联网、不调模型。
//
// 断言锁的是「用户能感知的后果」：
//   群里有人甩了个"典"她没看懂 → 释义摆到眼前；她说了"经典" → 不许被当成梗；
//   词库坏了 → 这一轮照常说话，不许因为它卡死。
import assert from 'node:assert';

import { JARGON_DEFAULTS, _resetJargonCache, buildJargonBlock, collectJargon, hit } from '../src/jargon.js';

let n = 0;
const ok = (msg) => { n += 1; console.log(`  ok ${msg}`); };

// 1. 单字必须独立成词 —— 这是整层"宁可漏不要错"的地基
{
  assert.strictEqual(hit('太典了', '典'), true, '"太典了"里含独立成词的「典」');
  assert.strictEqual(hit('这个很经典', '典'), false, '"经典"不是梗，不许命中');
  assert.strictEqual(hit('草', '草'), true, '单独一个「草」要命中');
  assert.strictEqual(hit('草原上', '草'), false, '"草原"不许命中');
  assert.strictEqual(hit('典', '典'), true, '整句就一个字也要命中');
  assert.strictEqual(hit('，典。', '典'), true, '标点包围的也算独立成词');
  ok('单字词条按中文词边界判定（"太典了"命中、"很经典"不命中）');

  assert.strictEqual(hit('我绷不住了', '绷不住了'), true, '多字词直接子串匹配');
  assert.strictEqual(hit('绷不住了呀', '绷不住了'), true, '多字词允许前后粘连');
  assert.strictEqual(hit('', '典'), false, '空文本不命中');
  assert.strictEqual(hit('太典了', ''), false, '空词条不命中');
  assert.strictEqual(hit('a.b', '.'), false, '正则元字符不会炸（. 不当通配）');
  ok('多字走子串、空值安全、正则元字符不当通配');
}

// 2. 段头必须带三条禁令（不念释义 / 不说"我查了一下" / 不科普出处）
{
  const block = buildJargonBlock([{ term: '典', meaning: '表示场面非常典型' }, { term: '急了', meaning: '说对方着急了' }]);
  assert.ok(block.includes('不一定对得上这个群的用法'), '段头必须声明"不一定对"');
  assert.ok(block.includes('别把释义念出来'), '必须禁止念释义');
  assert.ok(block.includes('我查了一下'), '必须点名禁止"我查了一下"这种腔');
  assert.ok(block.includes('别科普出处'), '必须禁止科普出处');
  assert.ok(block.includes('- 典：表示场面非常典型'), '每条一行，词在前义在后');
  assert.strictEqual(buildJargonBlock([]), '', '没命中就是空串（整段不出现，不是空段）');
  ok('段头带齐三条禁令，条目一行一条，没命中返回空串');
}

// 3. 单条释义要截断 —— 长释义会把"参考"变成"讲课"
{
  const long = '这是一段非常长的释义'.repeat(20);
  const block = buildJargonBlock([{ term: '典', meaning: long }], { perItemChars: 20 });
  const line = block.split('\n').find((l) => l.startsWith('- 典：'));
  assert.ok(line.length <= 26, `释义要被截到 20 字左右（实际 ${line.length}）`);
  assert.ok(line.endsWith('…'), '截断要有省略号，否则看起来像完整的一句');
  ok('长释义截断到 perItemChars 并加省略号');
}

// 4. 真的端到端：喂一批群消息，能从正式梗库里认出来
{
  _resetJargonCache();
  const entries = [
    { self: false, text: '这人又在说那种话了，太典了' },
    { self: false, text: '哈哈哈哈哈' },
    { self: true, text: '草，绷不住了' } // 自己说的话不参与匹配
  ];
  const text = collectJargon(entries, { cfg: { limit: 4 } });
  assert.ok(text.includes('典'), '"太典了"里的「典」要被认出来');
  assert.ok(!text.includes('- 草：'), '自己刚说过的词不再解释一遍（避免自我暗示）');
  ok('端到端：别人的"太典了"被认出、自己说的"草"不参与');
}

// 5. 关掉 / 空输入 / 全自己说 → 一律空串，且不抛
{
  _resetJargonCache();
  assert.strictEqual(collectJargon([{ self: false, text: '太典了' }], { cfg: { enabled: false } }), '', '关掉就是空串');
  assert.strictEqual(collectJargon([], {}), '', '空批次是空串');
  assert.strictEqual(collectJargon(null, {}), '', 'null 批次不炸');
  assert.strictEqual(collectJargon([{ self: true, text: '太典了' }], {}), '', '全是自己说的就没什么可解释');
  assert.strictEqual(collectJargon([{ self: false, text: 'zzzz' }], { cfg: { group: false, wiki: false } }), '', '两个库都关掉就查不到东西');
  ok('关掉 / 空批次 / null / 全自己 / 两库都关 五种情况都是空串且不抛');
}

// 6. 失败必须 fail-open —— 词库加载炸了也只是这一层没有，不许影响本轮
{
  _resetJargonCache();
  const broken = [{ get self() { throw new Error('读消息炸了'); } }];
  assert.strictEqual(collectJargon(broken, {}), '', '单条消息取字段炸了 → 整段返回空串，不抛');
  ok('单条消息读字段抛异常时返回空串（这层坏了不许影响本轮出不出声）');
}

// 7. 排序：出现得多的先看；一样多时早出现的先看
{
  _resetJargonCache();
  const entries = [
    { self: false, text: '绷不住了' },
    { self: false, text: '太典了' },
    { self: false, text: '典中典' },
    { self: false, text: '典' }
  ];
  const text = collectJargon(entries, { cfg: { limit: 2 } });
  const lines = text.split('\n').filter((l) => l.startsWith('- '));
  assert.ok(lines.length <= 2, `limit=2 时最多两条（实际 ${lines.length}）`);
  ok('limit 生效且只出前几条');
}

// 8. 默认值本身是"开着但很克制"—— 这些数字会变成提示词里的字数
{
  assert.strictEqual(JARGON_DEFAULTS.enabled, true);
  assert.strictEqual(JARGON_DEFAULTS.limit, 4, '最多 4 条，再多就变词典');
  assert.strictEqual(JARGON_DEFAULTS.perItemChars, 60);
  assert.strictEqual(JARGON_DEFAULTS.perReplyChars, 24, '可回示例只留一句，不是台词本');
  assert.strictEqual(JARGON_DEFAULTS.group, true, '群梗库默认用');
  assert.strictEqual(JARGON_DEFAULTS.wiki, true, '梗百科默认用');
  ok('默认值：开、最多 4 条、单条 60 字、可回 24 字、两个库都开');
}

// 9. 接梗：命中一条要能直接回 —— 「可回」跟释义同一行，抠不到就不许编
{
  const block = buildJargonBlock([{ term: '笑', meaning: '轻蔑、不屑、看笑话', reply: '笑' }]);
  assert.ok(block.includes('｜可回：笑'), '有示例回法时要挂在同一行');
  const longReply = '这是一句非常长的示范回话'.repeat(4);
  const b2 = buildJargonBlock([{ term: 'x', meaning: 'y', reply: longReply }], { perReplyChars: 10 });
  const line = b2.split('\n').find((l) => l.startsWith('- x：'));
  assert.ok(line.length <= 20, `可回要截到 10 字（实际 ${line.length}）`);
  assert.ok(line.endsWith('…'), '截断要有省略号');
  const noReply = buildJargonBlock([{ term: 'zzz', meaning: 'yyy' }])
    .split('\n').find((l) => l.startsWith('- zzz：'));
  assert.ok(!noReply.includes('可回'), '抠不到示例就不出现「可回」');
  ok('「可回」示例：有就同挂一行、按 perReplyChars 截断、没有就不编');
}

// 10. 英文词条不分大小写；梗百科的别名也能认出来
{
  assert.strictEqual(hit('yyds', 'YYDS'), true, 'YYDS 打成小写也要命中');
  assert.strictEqual(hit('KSKBL', 'kskbl'), true, '大小写反过来也算');
  _resetJargonCache();
  const text = collectJargon([{ self: false, text: 'yyds' }], {});
  assert.ok(text.includes('YYDS'), '梗百科里的 YYDS 要能被认出来');
  ok('英文按小写比对（yyds → YYDS）');
}

// 11. 别名与标题算同一条：不能因为写法不同冒出两行
{
  _resetJargonCache();
  const text = collectJargon([{ self: false, text: '这个暴漫表情包 暴走漫画' }], { cfg: { limit: 4 } });
  const hits = text.split('\n').filter((l) => l.startsWith('- '));
  const about = hits.filter((l) => l.includes('暴漫') || l.includes('暴走漫画'));
  assert.strictEqual(about.length, 1, `同名条目只该出一行（实际 ${about.length}）`);
  ok('别名与标题共用一条词条（暴漫 / 暴走漫画 不重复出现）');
}

console.log(`\n黑话参考：${n} 组断言通过`);
