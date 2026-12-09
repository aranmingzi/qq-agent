// B站音轨直取的两条硬约束：BV 号解析、mcdn 主地址要排到最后。
// 背景：2026-11-16 实测同一首《不为谁而作的歌》，mcdn 主地址 94 秒才下完 8MB，
// 备用 upos-sz-mirror 只要 0.9 秒 —— 群友等 45 秒的一半时间在这里。
import assert from 'node:assert/strict';
import { bvidOf } from '../src/link-audio.js';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.log('  ✗ ' + name); throw e; }
}

console.log('[1] BV 号解析');
ok('标准视频链接', () => assert.equal(bvidOf('https://www.bilibili.com/video/BV1ov4y1i7TZ'), 'BV1ov4y1i7TZ'));
ok('带分 P 和参数', () => assert.equal(bvidOf('https://www.bilibili.com/video/BV1ov4y1i7TZ/?p=2&t=30'), 'BV1ov4y1i7TZ'));
ok('裸 BV 号', () => assert.equal(bvidOf('BV1ux411Q7dx'), 'BV1ux411Q7dx'));
ok('av 号不认（要退 yt-dlp）', () => assert.equal(bvidOf('https://www.bilibili.com/video/av170001'), ''));
ok('短链本身不含 BV（要跳一次，见 resolveBvid）', () => assert.equal(bvidOf('https://b23.tv/abc123'), ''));
ok('空值不炸', () => { assert.equal(bvidOf(''), ''); assert.equal(bvidOf(null), ''); assert.equal(bvidOf(undefined), ''); });

console.log('[2] mcdn 优先级的排序规则');
ok('非 mcdn 排在 mcdn 前（顺序稳定）', () => {
  // 与 link-audio.js 里那段排序同一份逻辑：mcdn 沉底，其余保持原顺序
  const urls = [
    'https://xy220x180x77x45xy.mcdn.bilivideo.cn:8082/x.m4s',
    'https://upos-sz-mirrorcoso1.bilivideo.com/x.m4s',
    'https://upos-sz-mirrorcos.bilivideo.com/x.m4s',
  ];
  const sorted = urls.map((u, i) => ({ u, mcdn: /mcdn\.bilivideo/.test(u), i }))
    .sort((a, b) => (a.mcdn === b.mcdn ? a.i - b.i : a.mcdn ? 1 : -1))
    .map((x) => x.u);
  assert.equal(sorted[0], 'https://upos-sz-mirrorcoso1.bilivideo.com/x.m4s');
  assert.equal(sorted[2], urls[0]);
});
ok('全是 mcdn 时保持原顺序', () => {
  const urls = ['https://a.mcdn.bilivideo.cn/1', 'https://b.mcdn.bilivideo.cn/2'];
  const sorted = urls.map((u, i) => ({ u, mcdn: /mcdn\.bilivideo/.test(u), i }))
    .sort((a, b) => (a.mcdn === b.mcdn ? a.i - b.i : a.mcdn ? 1 : -1))
    .map((x) => x.u);
  assert.deepEqual(sorted, urls);
});

console.log(`\n[结果] ${pass} 通过 / 0 失败`);
