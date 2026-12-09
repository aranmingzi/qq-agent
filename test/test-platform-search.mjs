// 多平台查梗 / 查人 / 查事（platform-search.js）的自测。
// 跑：node test/test-platform-search.mjs（注入 fetchImpl + getCookie，**全程不联网**）
//
// 锁死四件事：
//   ① 平台名归一：模型写"B站""哔哩哔哩""bilibili.com"都要落到 bilibili，写"auto"要落到空串（= 全网）
//   ② B站真接口的解析与风控：412 必须换 cookie 重试一次；搜不到时 B站给的是"相关推荐"，
//      必须标 note 提醒别当事实用（这是 video-intel 踩过的坑，换个入口照样会踩）
//   ③ 微博 / 热榜的解析：结构变了要退化成 error 字段，而不是抛异常把工具层打崩
//   ④ 兜底链路：站内没结果 → 通用搜索 + site: → 都空就如实说，绝不编
import assert from 'node:assert';
import {
  PLATFORMS,
  normalizePlatform,
  platformLabel,
  scopedQuery,
  biliSearch,
  weiboSearch,
  hotBoard,
  platformSearch,
  _resetForTest
} from '../src/platform-search.js';

let pass = 0;
function ok(name, fn) {
  return Promise.resolve(fn()).then(() => {
    pass += 1;
    console.log('  ✓', name);
  });
}

console.log('[platform-search]');

/** 假响应：只实现 getJson 用到的 ok / status / json。 */
function resp(payload, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      if (typeof payload === 'string') return JSON.parse(payload);
      return payload;
    }
  };
}

/** 固定返回同一个 payload，并记下请求。 */
function fixed(payload, opts = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init: init || {} });
    return resp(payload, opts);
  };
  impl.calls = calls;
  return impl;
}

/** 按 URL 关键词路由，未命中的直接抛（测试里=漏测，应该炸出来）。 */
function route(map) {
  const calls = [];
  const impl = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, init: init || {} });
    for (const [needle, payload] of Object.entries(map)) {
      if (u.includes(needle)) return resp(typeof payload === 'function' ? payload(u) : payload);
    }
    throw new Error(`unexpected url: ${u}`);
  };
  impl.calls = calls;
  return impl;
}

const BILI_VIDEO = {
  code: 0,
  data: {
    numResults: 128,
    result: [
      {
        title: '<em class="keyword">典中典</em>到底是个什么梗',
        author: '某UP主',
        play: 51234,
        danmaku: 120,
        duration: '03:12',
        pubdate: 1700000000,
        description: '一口气讲清这个梗的来历',
        bvid: 'BV1xx411c7mD'
      }
    ]
  }
};

const emptyFetch = fixed({ code: 0, data: { numResults: 0, result: [] } });
const noCookie = { getCookie: async () => '' };

// ── 1. 平台名归一 ─────────────────────────────────────────────────────
await ok('① 平台名归一：B站/哔哩哔哩/bilibili.com/抖音/微博 都认', () => {
  assert.strictEqual(normalizePlatform('B站'), 'bilibili');
  assert.strictEqual(normalizePlatform('哔哩哔哩'), 'bilibili');
  assert.strictEqual(normalizePlatform(' bilibili '), 'bilibili');
  assert.strictEqual(normalizePlatform('bilibili.com'), 'bilibili');
  assert.strictEqual(normalizePlatform('www.douyin.com'), 'douyin');
  assert.strictEqual(normalizePlatform('抖音'), 'douyin');
  assert.strictEqual(normalizePlatform('新浪微博'), 'weibo');
  assert.strictEqual(normalizePlatform('xhs'), 'xiaohongshu');
  // 认不出来的 / 全网语义 一律空串（空串 = 走原来的全网搜索，绝不瞎猜一个站）
  for (const v of ['', 'auto', 'all', 'web', '全网', '不知道啥平台', null, undefined]) {
    assert.strictEqual(normalizePlatform(v), '', String(v));
  }
  assert.strictEqual(platformLabel('bilibili'), 'B站');
  assert.ok(Object.keys(PLATFORMS).includes('douyin'));
});

await ok('② site: 兜底写法只对认识的平台加限定', () => {
  assert.strictEqual(scopedQuery('某个梗', 'douyin'), '某个梗 site:douyin.com');
  assert.strictEqual(scopedQuery('某个梗', 'zhihu'), '某个梗 site:zhihu.com');
  assert.strictEqual(scopedQuery('某个梗', 'nope'), '某个梗');
});

// ── 2. B站 ───────────────────────────────────────────────────────────
await ok('③ B站视频搜索：解析标题/UP主/播放量（万）+ 直链 + 命中率说明', async () => {
  _resetForTest({ gap: 0 });
  const f = fixed(BILI_VIDEO);
  const r = await biliSearch('典中典', { type: 'video', fetchImpl: f, getCookie: async () => 'SESSDATA=abc' });
  assert.strictEqual(r.platform, 'bilibili');
  assert.strictEqual(r.results.length, 1);
  const hit = r.results[0];
  // <em class="keyword"> 必须剥掉，否则群聊里发出去就是一串标签
  assert.strictEqual(hit.title, '典中典到底是个什么梗');
  assert.strictEqual(hit.author, '某UP主');
  assert.strictEqual(hit.play, '5.1万');
  assert.strictEqual(hit.url, 'https://www.bilibili.com/video/BV1xx411c7mD');
  assert.ok(r.note.includes('128'), r.note);
  assert.ok(r.note.includes('watch_video'), r.note);
  const url = f.calls[0].url;
  assert.ok(url.includes('search_type=video'), url);
  assert.ok(url.includes(encodeURIComponent('典中典')), url);
  // 不带 cookie 必 412，这个头是硬要求
  assert.strictEqual(f.calls[0].init.headers.cookie, 'SESSDATA=abc');
  assert.strictEqual(f.calls[0].init.headers.referer, 'https://search.bilibili.com/');
});

await ok('④ B站查人（type=user）：给空间页 + 粉丝数', async () => {
  _resetForTest({ gap: 0 });
  const f = fixed({
    code: 0,
    data: {
      numResults: 1,
      result: [{ uname: '某某主播', mid: 777, fans: 1234567, videos: 321, usign: '每晚八点播', official_verify: { type: 1, desc: '知名UP主' } }]
    }
  });
  const r = await biliSearch('某某主播', { type: 'user', fetchImpl: f, ...noCookie });
  assert.strictEqual(r.kind, 'user');
  assert.strictEqual(r.results[0].url, 'https://space.bilibili.com/777');
  assert.strictEqual(r.results[0].fans, '123.5万');
  assert.strictEqual(r.results[0].official, '知名UP主');
  assert.ok(f.calls[0].url.includes('search_type=bili_user'), f.calls[0].url);
});

await ok('⑤ B站空结果：给"换个说法"而不是编', async () => {
  _resetForTest({ gap: 0 });
  const r = await biliSearch('一个不存在的词xyz', { fetchImpl: emptyFetch, ...noCookie });
  assert.deepStrictEqual(r.results, []);
  assert.ok(r.note.includes('换个说法'), r.note);
  assert.strictEqual(r.error, undefined);
});

await ok('⑥ 412 风控：换 cookie 重试一次，第二次成功就照常返回', async () => {
  _resetForTest({ gap: 0 });
  const cookies = [];
  let n = 0;
  const flaky = async () => {
    n += 1;
    if (n === 1) return resp(null, { status: 412 });
    return resp(BILI_VIDEO);
  };
  const r = await biliSearch('典中典', {
    fetchImpl: flaky,
    getCookie: async (o) => {
      cookies.push(o?.force === true);
      return 'c';
    }
  });
  assert.strictEqual(n, 2, '应该正好重试一次');
  assert.deepStrictEqual(cookies, [false, true], '第二次必须 force 换 cookie');
  assert.strictEqual(r.results.length, 1);
});

await ok('⑦ 412 两次都不通：如实报错并给下一步，不抛异常', async () => {
  _resetForTest({ gap: 0 });
  const r = await biliSearch('典中典', { fetchImpl: async () => resp(null, { status: 412 }), ...noCookie });
  assert.deepStrictEqual(r.results, []);
  assert.ok(String(r.error).includes('412'), r.error);
  assert.ok(r.note.includes('douyin'), r.note);
});

await ok('⑧ B站"相关推荐"（只靠 tag / 只对上一个字）丢掉，绝不冒充命中', async () => {
  _resetForTest({ gap: 0 });
  const f = fixed({ code: 0, data: { numResults: 40, result: [
    { title: '完全无关的视频合集', author: '路人', play: 10, bvid: 'BV2', description: '和查询没关系的推荐位', hit_columns: ['tag'] },
    // 真的相关推荐：查不存在的词时 B站靠一个"梗"字凑出来的那种
    { title: '<em class="keyword">梗</em>百科第 39 期', author: '梗百科', play: 9, bvid: 'BV3', hit_columns: ['title'] }
  ] } });
  const r = await biliSearch('一个根本不存在的词xyzzy', { fetchImpl: f, ...noCookie });
  assert.deepStrictEqual(r.results, [], JSON.stringify(r.results));
  assert.ok(r.note.includes('相关推荐'), r.note);
  assert.ok(r.note.includes('全网收录'), r.note);
});

await ok('⑧b 恰饭广告位（is_union_video=1）不进结果；命中片段也要是查询的一部分', async () => {
  _resetForTest({ gap: 0 });
  const f = fixed({ code: 0, data: { numResults: 3, result: [
    { title: '<em class="keyword">典中典</em>（广告位）', author: '商家', play: 999999, bvid: 'BVad', is_union_video: 1 },
    { title: '<em class="keyword">典中典</em>到底是个什么梗', author: '某UP主', play: 1200, bvid: 'BV1', is_union_video: 0 },
    { title: '跟查询无关但标题很长的一条', author: '路人', play: 80000, bvid: 'BV9' }
  ] } });
  const r = await biliSearch('典中典', { fetchImpl: f, ...noCookie });
  assert.deepStrictEqual(r.results.map((x) => x.url), ['https://www.bilibili.com/video/BV1']);
});

await ok('⑧c 总数封顶 1000 时不谎报"共约 1000 条"', async () => {
  _resetForTest({ gap: 0 });
  const r = await biliSearch('原神', {
    fetchImpl: fixed({
      code: 0,
      data: {
        numResults: 1000,
        result: [{ title: '《<em class="keyword">原神</em>》剧情PV', author: '原神', play: 559986, bvid: 'BV1jiWi6dEQg' }]
      }
    }),
    ...noCookie
  });
  assert.strictEqual(r.results.length, 1);
  assert.ok(!r.note.includes('共约 1000'), r.note);
  assert.ok(r.note.includes('封顶') || r.note.includes('上限'), r.note);
});

await ok('⑨ 业务层 -412（HTTP 200 但 code=-412）也算风控', async () => {
  _resetForTest({ gap: 0 });
  const r = await biliSearch('典中典', { fetchImpl: async () => resp({ code: -412, message: '风控校验失败' }), ...noCookie });
  assert.deepStrictEqual(r.results, []);
  assert.ok(String(r.error).includes('风控') || String(r.error).includes('412'), r.error);
});

// ── 3. 微博 / 热榜 ───────────────────────────────────────────────────
await ok('⑩ 微博搜索：拿原帖正文/博主/时间，链接指向 detail', async () => {
  const f = fixed({
    data: {
      cards: [
        { card_type: 9, mblog: { id: '5001', text: '这个梗<span class="url-icon">来源</span>其实很简单', user: { screen_name: '博主A' }, created_at: '今天 10:00', attitudes_count: 321 } },
        { card_group: [{ mblog: { id: '5002', text: '第二条相关微博', user: { screen_name: '博主B' }, attitudes_count: 5 } }] }
      ]
    }
  });
  const r = await weiboSearch('某个梗', { fetchImpl: f, limit: 5 });
  assert.strictEqual(r.results.length, 2, JSON.stringify(r));
  assert.strictEqual(r.results[0].text, '这个梗来源其实很简单');
  assert.strictEqual(r.results[0].user, '博主A');
  assert.strictEqual(r.results[0].url, 'https://m.weibo.cn/detail/5001');
  assert.ok(f.calls[0].url.includes(encodeURIComponent('100103type=1&q=')), f.calls[0].url);
});

await ok('⑪ 微博没结果 / 结构变了：给 note 或 error，不抛', async () => {
  const r1 = await weiboSearch('没人聊的词', { fetchImpl: fixed({ data: { cards: [] } }) });
  assert.deepStrictEqual(r1.results, []);
  assert.ok(r1.note.includes('没搜到'), r1.note);

  const r2 = await weiboSearch('x', { fetchImpl: async () => resp('not json{') });
  assert.deepStrictEqual(r2.results, []);
  assert.ok(String(r2.error).length > 0);
});

await ok('⑫ 微博热搜：过滤广告、热度换成万', async () => {
  const f = fixed({
    data: {
      realtime: [
        { word: '#某地地震#', num: 1234567, note: '爆' },
        { word: '买买买', num: 999, is_ad: 1 },
        { word_scheme: '#另一条#', raw_hot: 300 }
      ]
    }
  });
  const b = await hotBoard('weibo', { fetchImpl: f, limit: 10 });
  assert.strictEqual(b.platform, 'weibo');
  assert.strictEqual(b.items.length, 2);
  assert.strictEqual(b.items[0].title, '#某地地震#');
  assert.strictEqual(b.items[0].hot, '123.5万');
  assert.strictEqual(b.items[0].tag, '爆');
  assert.strictEqual(b.items[1].title, '#另一条#');
});

await ok('⑬ 知乎热榜 / B站排行 / 抖音热榜 三个解析', async () => {
  const zhihu = await hotBoard('zhihu', {
    fetchImpl: fixed({ data: [{ target: { id: 123, title_area: { text: '如何看待 X' }, excerpt_area: { text: '摘要' }, metrics_area: { text: '1234 万热度' } } }] })
  });
  assert.strictEqual(zhihu.items[0].title, '如何看待 X');
  assert.strictEqual(zhihu.items[0].url, 'https://www.zhihu.com/question/123');

  const bili = await hotBoard('bilibili', {
    fetchImpl: fixed({ code: 0, data: { list: [{ title: '某视频', bvid: 'BV9', owner: { name: 'UP' }, stat: { view: 9999 } }] } })
  });
  assert.strictEqual(bili.items[0].play, '9999');
  assert.strictEqual(bili.items[0].url, 'https://www.bilibili.com/video/BV9');

  const dy = await hotBoard('douyin', {
    fetchImpl: fixed({ word_list: [{ word: '某新梗', hot_value: 88888888 }] })
  });
  assert.strictEqual(dy.items[0].title, '某新梗');
  assert.strictEqual(dy.items[0].hot, '8888.9万');
});

await ok('⑭ 热榜拿不到：平台级 error，不会把整次调用打崩', async () => {
  const boom = async () => { throw new Error('DNS 挂了'); };
  const one = await hotBoard('zhihu', { fetchImpl: boom });
  assert.deepStrictEqual(one.items, []);
  assert.ok(String(one.error).includes('DNS'), one.error);

  const all = await hotBoard('all', {
    fetchImpl: route({
      'weibo.com/ajax/side/hotSearch': { data: { realtime: [{ word: '#有一条#' }] } },
      'zhihu.com': { data: [] },
      'bilibili.com/x/web-interface/ranking': { code: 0, data: { list: [{ title: 'B站榜一条', bvid: 'BV7' }] } }
    })
  });
  assert.strictEqual(all.platform, 'all');
  assert.strictEqual(all.sections.length, 2, JSON.stringify(all.sections));
  const labels = all.sections.map((s) => s.label);
  assert.deepStrictEqual(labels, ['微博', 'B站']);
});

// ── 4. 兜底链路 ──────────────────────────────────────────────────────
await ok('⑮ platform=auto 时返回 null（交给原来的全网搜索，行为不变）', async () => {
  assert.strictEqual(await platformSearch('某个梗', { platform: 'auto' }), null);
  assert.strictEqual(await platformSearch('某个梗', {}), null);
});

await ok('⑯ 站内没结果 → 通用搜索 + site: 兜底，并说明是全网收录', async () => {
  _resetForTest({ gap: 0 });
  const seen = [];
  const r = await platformSearch('某个梗', {
    platform: 'bilibili',
    fetchImpl: emptyFetch,
    getCookie: async () => '',
    search: async (q) => {
      seen.push(q);
      return { query: q, results: [{ title: 'B站的某个页面', url: 'https://www.bilibili.com/video/BV3', snippet: '摘要' }], engine: 'bing' };
    }
  });
  assert.deepStrictEqual(seen, ['某个梗 site:bilibili.com']);
  assert.strictEqual(r.kind, 'site');
  assert.strictEqual(r.engine, 'bing');
  assert.strictEqual(r.results.length, 1);
  assert.ok(r.note.includes('全网收录'), r.note);
});

await ok('⑰ 没有站内接口的平台：直接走 site: 兜底', async () => {
  const r = await platformSearch('某个事件', {
    platform: 'zhihu',
    search: async (q) => ({ query: q, results: [{ title: '知乎问答', url: 'https://www.zhihu.com/question/1', snippet: '' }] })
  });
  assert.strictEqual(r.kind, 'site');
  assert.strictEqual(r.results.length, 1);
});

await ok('⑱ 站内挂了 + 兜底也挂了：如实地报 error，绝不编结果', async () => {
  _resetForTest({ gap: 0 });
  const r = await platformSearch('某个梗', {
    platform: 'bilibili',
    fetchImpl: async () => { throw new Error('net down'); },
    getCookie: async () => '',
    search: async () => { throw new Error('搜索引擎也挂了'); }
  });
  assert.deepStrictEqual(r.results, []);
  assert.ok(String(r.error).includes('搜索引擎也挂了'), r.error);
});

await ok('⑲ 抖音：热榜上有这个词就直接给榜，榜上没有就老实说没查到', async () => {
  const hit = await platformSearch('某新梗', {
    platform: 'douyin',
    fetchImpl: fixed({ word_list: [{ word: '某新梗', hot_value: 100 }] }),
    search: () => { throw new Error('不该走兜底'); }
  });
  assert.strictEqual(hit.kind, 'hot');
  assert.strictEqual(hit.results[0].title, '某新梗');

  const miss = await platformSearch('冷门词', {
    platform: 'douyin',
    fetchImpl: fixed({ word_list: [{ word: '某新梗' }] }),
    search: async (q) => ({ query: q, results: [{ title: '抖音页面', url: 'https://www.douyin.com/x' }] })
  });
  assert.strictEqual(miss.kind, 'site');
  assert.strictEqual(miss.results.length, 1);
});

console.log(`\n[platform-search] ${pass} 项通过`);