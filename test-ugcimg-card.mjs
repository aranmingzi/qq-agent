// QQ 小程序卡 ugcimg 中转链修复的回归测试。
// 背景：2026-11-01 群里 B站视频小程序卡的 jumpUrl 是 qq.ugcimg.cn（封面图），
// 直接喂 yt-dlp 会得到标题为 URL 尾段乱码的假总结；autoWatchVideo 则静默跳过。
// 修法：识别 ugcimg → 用卡片标题 B站搜索反查 BV 号 → 换真链接看。
import { findVideoUrl, cardTitleFromText, isQqUgcimgUrl, biliSearchBvid, watchVideo } from './src/video-intel.js';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};

const UGC = 'https://qq.ugcimg.cn/v1/abc/def123';

console.log('── isQqUgcimgUrl ──');
ok(isQqUgcimgUrl(UGC) === true, 'ugcimg 链接认出');
ok(isQqUgcimgUrl('https://www.bilibili.com/video/BV1GJ411x7h7') === false, 'B站链接不误伤');
ok(isQqUgcimgUrl('https://fakeqq.ugcimg.cn.evil.com/x') === false, '仿冒域不误伤');
ok(isQqUgcimgUrl('不是链接') === false, '非链接安全返回 false');

console.log('── cardTitleFromText ──');
ok(cardTitleFromText('[卡片消息：哔哩哔哩 — 养大肥鱼是因为缺爱吗？ 链接=' + UGC + ']') === '养大肥鱼是因为缺爱吗？',
  '哔哩哔哩 — 标题 形态剥掉 app 名');
ok(cardTitleFromText('[卡片消息：真标题 — 简介 链接=' + UGC + ']') === '真标题 — 简介',
  '普通标题 — 简介形态保留全文（app 名不是哔哩哔哩就不切）');
ok(cardTitleFromText('[卡片消息]') === '', '没有标题段安全返回空');
ok(cardTitleFromText('') === '', '空文本安全返回空');

console.log('── findVideoUrl 对 ugcimg 卡片 ──');
{
  const hit = findVideoUrl('[卡片消息：哔哩哔哩 — 某视频标题 链接=' + UGC + ']');
  ok(hit && hit.ugcimg === true, '标记 ugcimg');
  ok(hit && hit.site === 'bilibili-card', 'site=bilibili-card');
  ok(hit && hit.title === '某视频标题', '带出卡片标题', JSON.stringify(hit?.title));
  // 同 URL 不带卡片标题（模型单独粘贴中转链）
  const hit2 = findVideoUrl('看看这个 ' + UGC);
  ok(hit2 && hit2.ugcimg === true && hit2.title === '', '无卡片标题时 ugcimg 标记仍在、title 空');
  // 正常链接不受影响
  const hit3 = findVideoUrl('https://www.bilibili.com/video/BV1GJ411x7h7');
  ok(hit3 && !hit3.ugcimg && hit3.site === 'bilibili', '普通 B站链接行为不变');
  const hit4 = findVideoUrl('BV1GJ411x7h7');
  ok(hit4 && !hit4.ugcimg && hit4.bare === true, '裸 BV 号行为不变');
}

console.log('── biliSearchBvid（真实网络）──');
{
  const bvid = await biliSearchBvid('养大肥鱼是因为缺爱吗？为什么我们如此爱压抑？');
  ok(bvid === 'BV1NWxz6nEjN', '真实卡片标题反查命中当晚的 BV 号', `got=${bvid}`);
  const none = await biliSearchBvid('这个标题根本不存在啊xyzq1234567890');
  ok(none === '', '搜不到返回空串');
}

console.log('── watchVideo ugcimg 分支 ──');
{
  // 无标题：干净报错，不碰 yt-dlp
  const r1 = await watchVideo(UGC, {});
  ok(r1.ok === false && r1.error.includes('标题'), '无标题 → 报错提示给标题或 BV 号', JSON.stringify(r1.error));
  // 带标题：反查 + 真看（走 B站全链路）
  const t0 = Date.now();
  const r2 = await watchVideo(UGC, { title: '养大肥鱼是因为缺爱吗？为什么我们如此爱压抑？', timeoutMs: 90000 });
  ok(r2.ok === true && r2.title.includes('养大肥鱼'), '带标题 → 反查成功出真总结', JSON.stringify(r2.error));
  console.log(`    （耗时 ${Math.round((Date.now() - t0) / 1000)}s，材料: ${(r2.materials || []).join('、')}）`);
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
