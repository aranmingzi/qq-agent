// 检查：QQ 小程序发的 B 站链接，agent 能不能拿到视频内容
// 链路：QQ json 卡片 → onebot.cardLinkFromJson 抠 URL → segmentsToText 文本
//       → app.autoWatchVideo → video-intel.findVideoUrl → fetchIntel 抓内容
import { cardLinkFromJson } from './src/onebot.js';
import { findVideoUrl, fetchIntel, normalizeVideoUrl } from './src/video-intel.js';

const CASES = [
  {
    name: '① B站小程序卡（com.tencent.miniapp_01，meta.detail_1.url 短链）',
    seg: { type: 'json', data: { data: JSON.stringify({
      app: 'com.tencent.miniapp_01', desc: '', view: 'video', ver: '1.0.0.70',
      prompt: '[小程序]哔哩哔哩', sourceName: '哔哩哔哩',
      config: { forward: true, type: 'card', autosize: true },
      meta: { detail_1: {
        appid: 100951776,
        title: '【测试】这是一个测试视频标题',
        desc: '视频简介：讲讲测试的事',
        url: 'https://b23.tv/BVTESTCASE01',
        thumbnail: 'http://i0.hdslb.com/bfs/test.jpg'
      } }
    }) } },
  },
  {
    name: '② B站 structmsg 分享卡（meta.news.jumpUrl）',
    seg: { type: 'json', data: { data: JSON.stringify({
      app: 'com.tencent.structmsg', desc: '哔哩哔哩',
      prompt: '【测试标题】',
      meta: { news: { jumpUrl: 'https://b23.tv/BVTESTCASE02', appid: 100951776 } }
    }) } },
  },
  {
    name: '③ 转义过的卡片（jumpUrl 里是 \\/ 转义斜杠，NapCat 常见）',
    seg: { type: 'json', data: { data: JSON.stringify({
      app: 'com.tencent.structmsg',
      meta: { news: { jumpUrl: 'https:\\/\\/b23.tv\\/BVTESTCASE03' } }
    }) } },
  },
  {
    name: '④ 裸 BV 号（B站分享文案不带链接）',
    seg: null, text: 'BV1GJ411x7h7 看看这个',
  },
  {
    name: '⑤ 小程序卡但 URL 是 mqqapi 协议（只有 title 里带 BV）',
    seg: { type: 'json', data: { data: JSON.stringify({
      app: 'com.tencent.miniapp_01',
      prompt: '【BV1GJ411x7h7】标题里带BV的卡片',
      meta: { detail_1: { title: 'BV1GJ411x7h7 测试', url: 'mqqapi://container/show_miniapp' } }
    }) } },
  },
  {
    name: '⑥ 小程序卡完全没 URL 也没 BV（最坏情况）',
    seg: { type: 'json', data: { data: JSON.stringify({
      app: 'com.tencent.miniapp_01',
      prompt: '【某视频】',
      meta: { detail_1: { title: '某视频', url: '' } }
    }) } },
  },
];

console.log('='.repeat(72));
for (const c of CASES) {
  let text = '';
  if (c.seg) {
    const card = cardLinkFromJson(c.seg.data);
    const bits = [card.title, card.desc].filter(Boolean).join(' — ');
    text = `[卡片消息${bits ? `：${bits}` : ''}${card.url ? ` 链接=${card.url}` : ''}]`;
    console.log(`${c.name}\n  segmentsToText 输出: ${text}`);
  } else {
    text = c.text;
    console.log(`${c.name}\n  原文: ${text}`);
  }
  const hit = findVideoUrl(text);
  if (hit) {
    console.log(`  findVideoUrl 命中: site=${hit.site} url=${hit.url} raw=${hit.raw}`);
  } else {
    console.log('  ✗ findVideoUrl 没认出视频链接 → autoWatchVideo 直接 return false，拿不到内容');
  }
  console.log('-'.repeat(72));
}

// 实测一段：拿真视频走 fetchIntel（真实网络抓取，验证 B 站 API 链路活着）
const LIVE = process.argv[2] || '';
if (LIVE) {
  console.log(`\n实测 fetchIntel(${LIVE}) …（整体 30s 预算）`);
  try {
    const intel = await fetchIntel(LIVE, { log: (m) => console.log('   ', m), timeoutMs: 30000 });
    console.log('OK 标题:', intel.title);
    console.log('   UP主:', intel.author, '| 时长:', intel.duration, 's');
    console.log('   材料:', intel.materials.join('、'));
    console.log('   缺失:', intel.missing.length ? intel.missing.join('；') : '（无）');
    if (intel.transcript?.text) console.log('   转写前120字:', intel.transcript.text.slice(0, 120));
    if (intel.subtitle?.text) console.log('   字幕前120字:', intel.subtitle.text.slice(0, 120));
  } catch (e) {
    console.log('✗ fetchIntel 失败:', e?.message ?? e);
  }
} else {
  console.log('\n（跳过实测：想跑真实抓取可传一个 b23/BV 链接作参数）');
}
