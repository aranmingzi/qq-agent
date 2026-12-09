// 反馈 → 证据 → 晋升（src/promotion.js）自检 —— 全离线，文件走临时目录。
//
// 断言锁的是「这条教训凭什么改人设」，不是实现细节。每条都对应一个用户看得出来
// 的坏结果：一句玩笑改了人设 / 一次口误攒成年鉴 / 别的群的证据跑到这个群 /
// 说对了反被当错 / 被否掉的教训天天重新冒出来。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BEHAVIOR_LESSONS, EVIDENCE_KINDS, GATE, LESSONS_HEADER, PromotionBook, STRONG_KINDS,
  baseChatKeyOf, classifyReaction, cleanForJudge, formatLessonsForPrompt, isStrong,
  judgePromotion, lessonId, pairFollowUps, personaFingerprint, scopeFields, scopeOf,
  structuralSignals, textSimilarity
} from '../src/promotion.js';

const NOW = 1792500000000;
const HOUR = 3600000;
let n = 0;
const ok = (msg) => { n += 1; console.log('  ok ' + msg); };
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'promotion-')), 'lessons.json');

// 1. 噪声清洗
assert.strictEqual(cleanForJudge('[图片] 你好 [表情:捂脸]'), '你好');
assert.strictEqual(cleanForJudge(''), '');
assert.strictEqual(cleanForJudge(null), '');
ok('图片/表情占位在判定前被剥掉');

// 2. 相似度：改一个字算同一句，换个人说算不同句
assert.ok(textSimilarity('钟king来总指挥', '钟king来指挥') >= 0.6, '改个字还是同一诉求');
assert.ok(textSimilarity('长一根就差一根', '长一根就拔一根') >= 0.6, '改个字还是同一诉求');
assert.ok(textSimilarity('今天吃啥', '明天吃啥') >= 0.6, '同句式同长度也算像');
assert.ok(textSimilarity('今天吃啥', '这个模型的上下文窗口多大') < 0.3, '不相干的句子不该像');
assert.strictEqual(textSimilarity('', '哈哈'), 0);
assert.strictEqual(textSimilarity('哈哈哈哈', '哈哈哈哈'), 1, '完全相同且够长就是 1');
assert.strictEqual(textSimilarity('好的', '好的'), 0, '太短的一模一样不算证据（谁都说得出来）');
ok('相似度：改写认得出来，噪声不误伤，短句不冒充证据');

// 3. 结构判据：被 @ 后一句极短的话 = 这次插手多余
{
  const r = structuralSignals({ replyText: '谁问你了', direct: true });
  assert.strictEqual(r.kind, 'rejection');
  assert.ok(r.markers[0].includes('谁问'));
}
{
  const r = structuralSignals({ replyText: '🐷叫谁呢', direct: true });
  assert.strictEqual(r.kind, 'rejection', 'emoji 攻击词也要抓到');
}
{
  const r = structuralSignals({ replyText: '？', direct: true });
  assert.strictEqual(r.kind, 'rejection', '只回一个问号也是不满');
}
assert.strictEqual(structuralSignals({ replyText: '谁问你了', direct: false }), null, '不是冲她来的不算');
assert.strictEqual(
  structuralSignals({ replyText: '我今天在写一个很长的评测脚本，你别打扰我', direct: true }),
  null, '正常长度的回话不算顶回来'
);
{
  const r = structuralSignals({ replyText: '', direct: true, repeated: true });
  assert.strictEqual(r.kind, 'correction', '同一诉求又问一遍 = 上一轮没答到点上');
  assert.ok(r.markers[0].includes('又问'));
}
ok('结构判据：短话顶回来 / 单个问号 / 重复诉求，都归到强信号');

// 4. classifyReaction：结构优先，词表兜底，顺序不能把纠正读成表扬
assert.strictEqual(classifyReaction({ replyText: '不是这个意思', direct: false }).kind, 'correction');
assert.strictEqual(classifyReaction({ replyText: '算了别说了' }).kind, 'rejection');
assert.strictEqual(classifyReaction({ replyText: '哈哈笑死' }).kind, 'positive');
assert.strictEqual(classifyReaction({ replyText: '哦' }).kind, 'neutral');
// 否定词里含正向字：先判正向就全错了
assert.strictEqual(classifyReaction({ replyText: '不对吧' }).kind, 'neutral', '「不对吧」不含纠正词，别硬判成表扬');
assert.strictEqual(classifyReaction({ replyText: '不好笑' }).kind, 'neutral');
// 结构压过词表：一边骂一边还带个「哈哈」，也不能算正向
assert.strictEqual(classifyReaction({ replyText: '傻比哈哈', direct: true }).kind, 'rejection');
ok('分类：纠正 > 拒绝 > 认可 > 没反应，结构判据优先');

// 5. 强信号集合与教训文案是一一对应的
for (const k of STRONG_KINDS) assert.ok(BEHAVIOR_LESSONS[k], k + ' 必须有对应的行为级教训文案');
assert.strictEqual(BEHAVIOR_LESSONS.positive, undefined, '正向不生成"要改"的教训');
assert.ok(isStrong('correction') && isStrong('rejection'));
assert.ok(!isStrong('positive') && !isStrong('neutral'));
ok('强信号才有行为级教训，正向只进统计');

// 6. scope：五段全等才算同一个作用域
{
  const a = scopeOf({ lang: 'zh', platform: 'qq', persona: '小鲸鱼', personaVersion: 'abc', chatKey: 'group:1' });
  const b = scopeOf({ lang: 'zh', platform: 'qq', persona: '小鲸鱼', personaVersion: 'abc', chatKey: 'group:2' });
  assert.notStrictEqual(a, b, '不同群就是不同 scope');
  assert.deepStrictEqual(scopeFields(a), { lang: 'zh', platform: 'qq', persona: '小鲸鱼', personaVersion: 'abc', chatKey: 'group:1' });
  assert.notStrictEqual(lessonId(a, '同一句话'), lessonId(b, '同一句话'), '同一句话在不同群是两条教训');
  assert.strictEqual(lessonId(a, '同一句话'), lessonId(a, '同一句话'), '同 scope 同文本 id 稳定');
}
ok('scope：跨群不合并，id 稳定');

// 7. 配对：只认同群、时间在后、间隔够近
{
  const mk = (id, chatKey, startedAt, endedAt, bot, trig, extra = {}) => ({
    id,
    chatKey,
    startedAt,
    endedAt,
    trigger: trig.map((t) => ({ text: typeof t === 'string' ? t : t.text, senderId: (typeof t === 'object' && t.senderId) || 'u1', atSelf: !!(typeof t === 'object' && t.atSelf), reply: (typeof t === 'object' && t.reply) || null })),
    sent: bot ? [{ type: 'text', text: bot }] : []
  });
  const sessions = [
    mk('s1', 'group:A', NOW, NOW + 1000, '诶这不是我吗', ['阿花: 你好']),
    mk('s2', 'group:B', NOW + 2000, NOW + 3000, '别的群', ['别人: 嗯']),
    mk('s3', 'group:A', NOW + 5 * 60 * 1000, NOW + 6 * 60 * 1000, '', [{ text: '阿花: 谁问你了', senderId: 'u1', atSelf: true }]),
    mk('s4', 'group:A', NOW + 5 * HOUR, NOW + 5 * HOUR + 1000, '', ['阿花: 隔太久了'])
  ];
  const pairs = pairFollowUps(sessions);
  // 只有 s1 真的发过话；s3 没发话就没得配对，s4 与 s3 隔了 5 小时也够不着。
  assert.strictEqual(pairs.length, 1, '只有她真的发过话的轮次才配得上"对方的反应"');
  const first = pairs[0];
  assert.strictEqual(first.sessionId, 's1');
  assert.strictEqual(first.replySessionId, 's3', '中间夹着的别的群不能算');
  assert.strictEqual(first.direct, true, 'atSelf 要认成冲她来的');
  assert.strictEqual(first.gapMs, 5 * 60 * 1000 - 1000);
  // 超窗口：把 s3 的下一句挪到 5 小时后，就不该再配
  const far = pairFollowUps([
    mk('f1', 'group:A', NOW, NOW + 1000, '在的', ['阿花: 你好']),
    mk('f2', 'group:A', NOW + 5 * HOUR, NOW + 5 * HOUR + 1000, '', ['阿花: 隔太久了'])
  ]);
  assert.strictEqual(far.length, 0, '隔五小时的下句话跟这句没关系');
  ok('配对：同群、间隔上限、direct 判定都对');
}

// 8. 重复诉求：同一个人换了说法才算
{
  const mk = (id, startedAt, bot, trig) => ({
    id, chatKey: 'group:A', startedAt, endedAt: startedAt + 1000,
    trigger: trig.map((t) => ({ text: t.text, senderId: t.senderId, atSelf: !!t.atSelf })),
    sent: bot ? [{ type: 'text', text: bot }] : []
  });
  const sessions = [
    mk('r1', NOW, '我不知道', [{ text: '钟king来总指挥', senderId: 'u9' }]),
    mk('r2', NOW + 60000, '', [{ text: '钟king来指挥', senderId: 'u9' }]),
    mk('r3', NOW + 120000, '这个我知道', [{ text: '长一根就差一根', senderId: 'u8' }]),
    mk('r4', NOW + 180000, '', [{ text: '长一根就拔一根', senderId: 'u7' }])
  ];
  const pairs = pairFollowUps(sessions);
  assert.strictEqual(pairs[0].repeated, true, '同一个人换个说法重问 = 上一轮没答到点上');
  assert.strictEqual(pairs[1].repeated, false, '换了个人说同一件事不算（那是别人在接话）');
  ok('重复诉求：必须同一个人，别人接话不算证据');
}

// 9. 晋升四道门
{
  const gate = { ...GATE };
  const ev = (kind, at, sid) => ({ kind, at, sessionId: sid });
  const L = (events) => ({ events });
  const j1 = judgePromotion(L([ev('rejection', NOW, 'a')]), { now: NOW, gate });
  assert.strictEqual(j1.ok, false);
  assert.ok(j1.reason.includes('证据不够'), '一次事件不够：' + j1.reason);

  const j2 = judgePromotion(L([ev('positive', NOW, 'a'), ev('positive', NOW - HOUR, 'b')]), { now: NOW, gate });
  assert.strictEqual(j2.ok, false);
  assert.ok(j2.reason.includes('强信号'), '两条哈哈推不动人设：' + j2.reason);

  const j3 = judgePromotion(L([ev('rejection', NOW, 'a'), ev('rejection', NOW - HOUR, 'a')]), { now: NOW, gate });
  assert.strictEqual(j3.ok, false);
  assert.ok(j3.reason.includes('同一次会话'), '同一个会话里的两条不算独立：' + j3.reason);

  const j4 = judgePromotion(L([ev('rejection', NOW, 'a'), ev('positive', NOW - 40 * 24 * HOUR, 'b')]), { now: NOW, gate });
  assert.strictEqual(j4.ok, false, '40 天前的证据不算');
  assert.strictEqual(j4.counts.events, 1, '窗口外的一条要从计数里掉出去');

  const j5 = judgePromotion(L([ev('rejection', NOW, 'a'), ev('positive', NOW - HOUR, 'b')]), { now: NOW, gate });
  assert.strictEqual(j5.ok, true, '两次独立事件 + 一次强信号 = 可以晋升');
  assert.strictEqual(j5.counts.sessions, 2);
  ok('晋升门：两次独立事件、至少一次强信号、2 个会话、30 天窗口');
}

// 10. 候选池：被否过的不再冒出来、证据去重、晋升判不过就明说
{
  const file = tmpFile();
  const book = new PromotionBook({ file, now: () => NOW });
  const scope = scopeOf({ persona: '小鲸鱼', personaVersion: 'v1', chatKey: 'group:A' });
  const text = BEHAVIOR_LESSONS.rejection;

  const p1 = book.propose({ text, scope });
  assert.strictEqual(p1.status, 'new');
  assert.strictEqual(book.propose({ text, scope }).status, 'existing', '同一句不重复入池');

  const v0 = book.judge(p1.id);
  assert.strictEqual(v0.ok, false);

  book.addEvidence(p1.id, { kind: 'rejection', at: NOW, sessionId: 's1' });
  const dup = book.addEvidence(p1.id, { kind: 'rejection', at: NOW, sessionId: 's1' });
  assert.strictEqual(dup.ok, false, '同一会话同一类别只记一次');
  assert.ok(dup.reason.includes('记过'));

  book.addEvidence(p1.id, { kind: 'rejection', at: NOW - HOUR, sessionId: 's2' });
  assert.strictEqual(book.judge(p1.id).ok, true, '两次独立会话就能晋升');
  assert.strictEqual(book.promote(p1.id).ok, true);
  assert.strictEqual(book.get(p1.id).status, 'promoted');

  // 被否掉的：先恢复才能晋升，且不再自动提
  const p2 = book.propose({ text: '别再说这句', scope });
  book.reject(p2.id, { reason: '人设里本来就不该这么说' });
  assert.strictEqual(book.propose({ text: '别再说这句', scope }).status, 'rejected-before');
  assert.strictEqual(book.promote(p2.id).ok, false);

  // 撤回：正式教训也能收回
  const p3 = book.propose({ text: '第三句', scope });
  book.addEvidence(p3.id, { kind: 'rejection', at: NOW, sessionId: 's1' });
  book.addEvidence(p3.id, { kind: 'rejection', at: NOW - HOUR, sessionId: 's2' });
  assert.strictEqual(book.promote(p3.id).ok, true);
  assert.strictEqual(book.retract(p3.id, { reason: '人设改过了' }).ok, true);
  assert.strictEqual(book.get(p3.id).status, 'retracted');

  // 长文本截断、空 scope 拒绝
  const p4 = book.propose({ text: 'x'.repeat(400), scope });
  assert.ok(book.get(p4.id).text.length <= GATE.maxTextLen, '教训正文要截断');
  assert.strictEqual(book.propose({ text: '有内容', scope: '' }).status, 'invalid', '没有 scope 不许入池');

  // 证据上限：一个口误不该被记成年鉴
  for (let i = 0; i < 30; i += 1) book.addEvidence(p4.id, { kind: 'rejection', at: NOW - i * HOUR, sessionId: 's' + i });
  assert.ok(book.get(p4.id).events.length <= GATE.maxEventsPerLesson, '证据条数有上限');

  const st = book.stats();
  assert.strictEqual(st.total, 4);
  ok('候选池：不重复提、证据去重、被否的沉底、能撤回、条数有上限');
}

// 11. 端到端：把一段会话流跑成一条可晋升的行为级教训
{
  const file = tmpFile();
  const book = new PromotionBook({ file, now: () => NOW });
  const scope = scopeOf({ persona: '小鲸鱼', personaVersion: 'v1', chatKey: 'group:A' });
  const mkS = (id, at, bot, trig) => ({
    id, chatKey: 'group:A', startedAt: at, endedAt: at + 1000,
    trigger: trig.map((t) => ({ text: t.text, senderId: t.senderId || 'u1', atSelf: !!t.atSelf })),
    sent: bot ? [{ type: 'text', text: bot }] : []
  });
  const sessions = [
    mkS('e1', NOW, '你问这个干嘛', [{ text: '你会学习吗', senderId: 'u1', atSelf: true }]),
    mkS('e2', NOW + 60000, '', [{ text: '谁问你了', senderId: 'u1', atSelf: true }]),
    mkS('e3', NOW + 3600000, '我看看', [{ text: '你会学习吗', senderId: 'u1', atSelf: true }]),
    mkS('e4', NOW + 3660000, '', [{ text: '傻比', senderId: 'u1', atSelf: true }])
  ];
  const pairs = pairFollowUps(sessions);
  let hit = 0;
  for (const p of pairs) {
    const v = classifyReaction({ replyText: p.replyText, direct: p.direct, repeated: p.repeated });
    if (!v.kind || v.kind === 'neutral') continue;
    const id = book.propose({ text: BEHAVIOR_LESSONS[v.kind], scope }).id;
    book.addEvidence(id, { kind: v.kind, at: p.startedAt, sessionId: p.sessionId });
    hit += 1;
  }
  assert.strictEqual(hit, 2, '两次都被顶回来');
  assert.strictEqual(book.list()[0].status, 'pending');
  assert.strictEqual(book.judge(book.list()[0].id).ok, true);
  ok('端到端：两轮被顶回来，攒成一条可以晋升的教训');
}

// 12. 注入：只有晋升过的、且只在这个群生效
{
  const file = tmpFile();
  const book = new PromotionBook({ file, now: () => NOW });
  const mk = (chatKey, text, status, events) => {
    const scope = scopeOf({ persona: '小鲸鱼', personaVersion: 'v1', chatKey });
    const p = book.propose({ text, scope });
    for (let i = 0; i < events; i += 1) book.addEvidence(p.id, { kind: 'rejection', at: NOW - i * HOUR, sessionId: 's' + chatKey + i });
    if (status === 'promoted') book.promote(p.id, { now: NOW });
    if (status === 'rejected') book.reject(p.id, { reason: '不合适' });
    return p.id;
  };
  mk('group:A', 'A 群的教训', 'promoted', 3);
  mk('group:A', 'A 群还没批的', 'pending', 3);
  mk('group:A', 'A 群被否掉的', 'rejected', 3);
  mk('group:B', 'B 群的教训', 'promoted', 3);

  const a = formatLessonsForPrompt(book, { chatKey: 'group:A', now: NOW });
  assert.ok(a.includes('A 群的教训'), '晋升过的要进');
  assert.ok(!a.includes('还没批的'), 'pending 不进提示词');
  assert.ok(!a.includes('被否掉的'), '被否掉的不进提示词');
  assert.ok(!a.includes('B 群的教训'), '别的群的教训不许窜过来');
  assert.ok(a.startsWith(LESSONS_HEADER), '段头统一');
  assert.ok(a.includes('不是新规矩'), '要写明这是攒出来的，不是新规矩');

  // 带身份模式的键按物理会话比：group:A:tutor 也是 group:A 的场子。
  assert.ok(formatLessonsForPrompt(book, { chatKey: 'group:A:tutor', now: NOW }).includes('A 群的教训'), '第三段后缀不影响归属');
  // 没攒到东西的会话拿到空串 —— 空串不占预算。
  assert.strictEqual(formatLessonsForPrompt(book, { chatKey: 'group:C', now: NOW }), '');
  assert.strictEqual(formatLessonsForPrompt(book, { chatKey: '', now: NOW }), '');
  assert.strictEqual(formatLessonsForPrompt(book, { chatKey: 'group:A', now: NOW, enabled: false }), '');
  assert.strictEqual(formatLessonsForPrompt(null, { chatKey: 'group:A', now: NOW }), '');

  // 人设改过就不认旧教训。
  assert.strictEqual(
    formatLessonsForPrompt(book, { chatKey: 'group:A', now: NOW, personaVersion: 'v2' }), '',
    '人设版本对不上，旧证据不该批新人格'
  );
  assert.ok(formatLessonsForPrompt(book, { chatKey: 'group:A', now: NOW, personaVersion: 'v1' }).includes('A 群的教训'));

  // 窗口过期 = 教训自己也过期。
  assert.strictEqual(
    formatLessonsForPrompt(book, { chatKey: 'group:A', now: NOW + 40 * 24 * HOUR }), '',
    '30 天窗口外不再注入'
  );

  // limit 生效：条数由配置决定，不是"攒多少念多少"。
  for (let i = 0; i < 5; i += 1) {
    const s = scopeOf({ persona: '小鲸鱼', personaVersion: 'v1', chatKey: 'group:L' });
    const p = book.propose({ text: '第' + i + '条教训', scope: s });
    for (let k = 0; k < 3; k += 1) book.addEvidence(p.id, { kind: 'rejection', at: NOW - k * HOUR, sessionId: 'L' + i + k });
    book.promote(p.id, { now: NOW });
  }
  const lim = formatLessonsForPrompt(book, { chatKey: 'group:L', now: NOW, limit: 2 });
  assert.strictEqual((lim.match(/^- /gm) || []).length, 2, 'limit 生效');
  // maxChars 截断时保留段头与"……"，不出现只念一半的句子。
  const cut = formatLessonsForPrompt(book, { chatKey: 'group:L', now: NOW, limit: 5, maxChars: 80 });
  assert.ok(cut.length <= 80, '硬上限守住');
  assert.ok(cut.startsWith(LESSONS_HEADER), '截断后段头还在');
  ok('注入：只认晋升、只在本群、人设对不上就不认、空串不占预算、条数与字数都有上限');
}

console.log('[promotion] ' + n + ' 项通过');
