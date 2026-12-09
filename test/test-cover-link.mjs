// 链接 → 翻唱 的入口自测。
//
// 为什么单独一个文件：这条链路的失败方式全是「静默」的 ——
//   群友甩一条网易云链接，她回一句"好听的歌"就完事，没有任何报错。
// 三个入口各自出过事：
//   ① 工具装载：song 包不装，sing_cover 根本不在手上；
//   ② 参数：模型不传 url（或把链接塞进 src/name）；
//   ③ 链接来源：模型什么都不传，链接只在最近几条聊天记录里。
import assert from 'node:assert';
import { songLinkIntent, selectPacks } from '../src/tool-scene.js';
import { pickCoverUrl } from '../src/tools.js';
import { pickUrlFromText } from '../src/link-audio.js';

let pass = 0;
function ok(name, fn) { fn(); pass += 1; console.log('  ✓', name); }

const MUSIC = 'https://music.163.com/song?id=186016';
const VIDEO = 'https://www.bilibili.com/video/BV1xx411c7mD';
const SHORT = 'https://b23.tv/abcd1234';
const DIRECT = 'https://cdn.example.com/a/b/song.mp3';

/** 造一个只带 store.recent 的假 ctx —— 这段逻辑只碰这一个字段。 */
const ctxWith = (rows) => ({ chatKey: 'g1', store: { recent: () => rows } });
const row = (text, extra = {}) => ({ text, ts: Date.now() - 60_000, ...extra });

console.log('[cover-link]');

// ── 1. 只甩一条链接，song 包得装上（否则 sing_cover 不在手上） ──────────
ok('① 纯音乐链接 → 点亮 song（群友常常只发链接，一个字都不打）', () => {
  assert.strictEqual(songLinkIntent(MUSIC), true);
  assert.ok(selectPacks({ text: MUSIC }).matched.includes('song'));
});

ok('② 纯视频链接 → 也点亮 song（B站歌视频是最常见的翻唱来源）', () => {
  assert.strictEqual(songLinkIntent(VIDEO), true);
  assert.strictEqual(songLinkIntent(SHORT), true);
  assert.ok(selectPacks({ text: VIDEO }).matched.includes('song'));
});

ok('③ 视频链接夹在长句里 → 不算点歌（那多半是要看视频，不是要唱）', () => {
  assert.strictEqual(songLinkIntent(`你看看这个视频讲了啥 ${VIDEO}`), false);
  assert.strictEqual(songLinkIntent(`这个up主剪得真不错 ${SHORT}`), false);
});

ok('④ 没有链接 / 闲聊 → 一个字都不点亮（省字的正常路径不许被这条规则带坏）', () => {
  assert.strictEqual(songLinkIntent('唱首歌听听'), false);   // 由原来的关键词规则管
  assert.strictEqual(songLinkIntent('今天好热啊'), false);
  assert.ok(!selectPacks({ text: '今天好热啊' }).matched.includes('song'));
});

// ── 2. 链接从参数里捞 ────────────────────────────────────────────
ok('⑤ 模型把链接塞进 src（最常见）', () => {
  const hit = pickCoverUrl({}, { src: MUSIC });
  assert.deepStrictEqual(hit, { url: MUSIC, from: 'args' });
});

ok('⑥ 模型把链接塞进 name（"唱：<链接>"）', () => {
  const hit = pickCoverUrl({}, { name: `唱：${VIDEO}` });
  assert.deepStrictEqual(hit, { url: VIDEO, from: 'args' });
});

ok('⑦ 参数里有链接时，优先用它 —— 不许被聊天里更早的链接顶掉', () => {
  const ctx = ctxWith([row(DIRECT)]);
  assert.strictEqual(pickCoverUrl(ctx, { src: MUSIC }).url, MUSIC);
});

// ── 3. 链接从聊天记录里捞（模型什么都没传） ──────────────────────
ok('⑧ 参数全空 → 从最近消息捡最后一条能认出来的链接', () => {
  const ctx = ctxWith([row('在吗'), row(MUSIC)]);
  assert.deepStrictEqual(pickCoverUrl(ctx, {}), { url: MUSIC, from: 'chat' });
});

ok('⑨ 最后一条是闲聊、前面才是链接 → 仍然捡到那条链接', () => {
  const ctx = ctxWith([row(MUSIC), row('唱这个'), row('人呢')]);
  assert.strictEqual(pickCoverUrl(ctx, {}).url, MUSIC);
});

ok('⑩ 她自己发的消息不算请求（别把自己的回执当点歌）', () => {
  const ctx = ctxWith([row(MUSIC), row('好呀，这就唱', { self: true })]);
  assert.strictEqual(pickCoverUrl(ctx, {}).url, MUSIC);
});

ok('⑪ 二十多分钟前的链接不算（那是上一轮的话题，不是现在点歌）', () => {
  const ctx = ctxWith([row(MUSIC, { ts: Date.now() - 40 * 60_000 })]);
  assert.deepStrictEqual(pickCoverUrl(ctx, {}), { url: '', from: '' });
});

ok('⑫ 不认识的站点不当作歌（别把报错里的 url 拿去翻唱）', () => {
  const ctx = ctxWith([row('接口 500 了 https://api.example.com/v1/song?id=1')]);
  assert.deepStrictEqual(pickCoverUrl(ctx, {}), { url: '', from: '' });
});

ok('⑬ 聊天记录读不到 / 空 → 老实返回空，不许崩', () => {
  assert.deepStrictEqual(pickCoverUrl({}, {}), { url: '', from: '' });
  assert.deepStrictEqual(pickCoverUrl({ store: { recent: () => { throw new Error('x'); } } }, {}),
    { url: '', from: '' });
  assert.deepStrictEqual(pickCoverUrl(undefined, {}), { url: '', from: '' });
});

ok('⑭ 音频直链也算素材（.mp3 之类，classifyUrl 判 direct）', () => {
  assert.strictEqual(pickUrlFromText(DIRECT), DIRECT);
  assert.strictEqual(pickCoverUrl(ctxWith([row(DIRECT)]), {}).url, DIRECT);
});

// ── 4. QQ 小程序卡片（qq.ugcimg.cn 中转链） ─────────────────────────
// 这条链接本体是封面图：认不出来就是「发卡片她装没看见」，认出来但丢了标题
// 就只能反问群友「你发的什么歌」。两个都不能丢。
const CARD = 'https://qq.ugcimg.cn/v1/kgij0dgogojudbgdrb7hf10aj154bbcan7os6pagm3kccede31mln19n5mm3fo1cq4h4n14hc3t2ahjg1g0mr9krb41kirh5gh0vbq19lgsfuqotvq1b1mskq9j531cm5ba1sp7e2118ko9ageub6jq93v4/e9vf2tsqr6j29hl2kodb3vah1c';
const CARD_MSG = `[卡片消息：燕无歇 — 哔哩哔哩 链接=${CARD}]`;

ok('⑮ 小程序卡片链接 → 也算点歌（除了当歌听它没有第二种用法）', () => {
  assert.strictEqual(songLinkIntent(CARD), true);
  assert.strictEqual(songLinkIntent(CARD_MSG), true);
  assert.ok(selectPacks({ text: CARD_MSG }).matched.includes('song'));
});

ok('⑯ 从聊天里捡到卡片链接时，标题一起带出来（没有标题就还原不出原曲）', () => {
  const hit = pickCoverUrl(ctxWith([row(CARD_MSG)]), {});
  assert.strictEqual(hit.url, CARD);
  assert.strictEqual(hit.from, 'chat');
  assert.strictEqual(hit.title, '燕无歇');
});

ok('⑰ 卡片链接在参数里时照旧优先，且不多塞字段', () => {
  const hit = pickCoverUrl(ctxWith([]), { src: CARD });
  assert.deepStrictEqual(hit, { url: CARD, from: 'args' });
});

ok('⑱ 卡片链接超时（20 分钟前）也不捡 —— 与其它站同一条规矩', () => {
  const ctx = ctxWith([{ text: CARD_MSG, ts: Date.now() - 40 * 60_000 }]);
  assert.deepStrictEqual(pickCoverUrl(ctx, {}), { url: '', from: '' });
});

console.log('[cover-link] 结果 %d 通过 / 0 失败', pass);