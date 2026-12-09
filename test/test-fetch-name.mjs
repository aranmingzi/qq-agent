// 只报歌名 → 自己上网扒：歌名解析与 B站标题清理的离线单测（不联网）。
//
// 这两支函数是「点歌不带链接」这条路的地基：
//   splitSongName  决定搜什么关键词（错了就搜到别的歌）
//   cleanBiliTitle 决定存进曲库叫什么名字（错了下次按歌名就再也找不到）
//
// 跑法：node test/test-fetch-name.mjs

import { splitSongName, cleanBiliTitle, pickBestTrack, clockToSec } from '../src/link-audio.js';

let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
};
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, JSON.stringify(a));

console.log('\n[歌名解析]');
eq(splitSongName('起风了'), { song: '起风了', artist: '' }, '① 纯歌名');
eq(splitSongName('孤勇者 陈奕迅'), { song: '孤勇者', artist: '陈奕迅' }, '② 歌名 + 歌手（空格）');
eq(splitSongName('《孤勇者》-陈奕迅'), { song: '孤勇者', artist: '陈奕迅' }, '③ 书名号 + 连字符');
eq(splitSongName('唱个《晴天》'), { song: '晴天', artist: '' }, '④ 口语「唱个」+ 书名号');
eq(splitSongName('来一首起风了'), { song: '起风了', artist: '' }, '⑤ 口语「来一首」');
eq(splitSongName('帮我找一下: 漠河舞厅'), { song: '漠河舞厅', artist: '' }, '⑥ 「帮我找一下：」前缀');
eq(splitSongName('晴天（live）'), { song: '晴天', artist: '' }, '⑦ 括号版本号去掉');
eq(splitSongName('晴天 - 周杰伦'), { song: '晴天', artist: '周杰伦' }, '⑧ 「 - 」带空格的歌手');
eq(splitSongName('A-Lin 给我一个理由忘记').song, 'A-Lin', '⑨ 连字符在字母之间不拆（A-Lin）');
eq(splitSongName('反方向的钟').song, '反方向的钟', '⑩ 五字中文歌名不被截断');
eq(splitSongName('').song, '', '⑪ 空串不炸');
eq(splitSongName('  ').song, '', '⑫ 全空格不炸');

console.log('\n[歌名解析：「的歌」这个坑]');
// 2026-11-16 实测事故：`不为谁而作的歌` 被尾巴规则切成 `不为谁而作`，
// 于是 B站/酷我/网易云全拿半截名字去搜，一个结果都没有 —— 翻唱直接失败，
// 表现成「这首歌她不会」，实际是搜错了词。
eq(splitSongName('不为谁而作的歌'), { song: '不为谁而作的歌', artist: '' }, '⑫a 「…的歌」是歌名的一部分，不许截断');
eq(splitSongName('那些你很冒险的梦'), { song: '那些你很冒险的梦', artist: '' }, '⑫b 长歌名原样保留');
eq(splitSongName('周杰伦的歌'), { song: '', artist: '周杰伦' }, '⑫c 「人名 + 的歌」= 点了歌手没点歌');
eq(splitSongName('唱首周杰伦的歌'), { song: '', artist: '周杰伦' }, '⑫d 带口语前缀也认');
eq(splitSongName('那首歌'), { song: '', artist: '' }, '⑫e 纯指代词照旧去掉');
eq(splitSongName('不为谁而作的歌 林俊杰'), { song: '不为谁而作的歌', artist: '林俊杰' }, '⑫f 歌名 + 歌手');

console.log('\n[B站标题 → 歌名]');
eq(cleanBiliTitle('【无损音质】周杰伦《晴天》4K画质动态歌词版', 'x', '周杰伦'), '晴天', '⑬ 书名号优先，歌手在外面');
eq(cleanBiliTitle('【4K Hi-Res】孤勇者-陈奕迅', 'x', '陈奕迅'), '孤勇者', '⑭ 尾巴上的「-歌手」去掉');
eq(cleanBiliTitle('起风了-买辣椒也用券', 'x', '买辣椒也用券'), '起风了', '⑮ 同上，歌手名字带「也」也不怕');
eq(cleanBiliTitle('孤勇者', 'x', '陈奕迅'), '孤勇者', '⑯ 标题里没歌手就不动');
eq(cleanBiliTitle('', '兜底', ''), '兜底', '⑰ 空标题回落兜底');
eq(cleanBiliTitle('【纯音乐】钢琴版 晴天', 'x', ''), '钢琴版 晴天', '⑱ 只去标签，不猜内容');

console.log('\n[选曲打分]');
const entries = [
  { id: 'a', title: '【4K Hi-Res】孤勇者-陈奕迅', duration: 256, view_count: 3000000 },
  { id: 'b', title: '孤勇者 钢琴版 纯音乐', duration: 250, view_count: 2000000 },
  { id: 'c', title: '孤勇者 翻唱', duration: 255, view_count: 900000 },
  { id: 'd', title: '孤勇者 片段', duration: 30, view_count: 800000 },
];
const best = pickBestTrack(entries, { song: '孤勇者', artist: '陈奕迅' });
ok(best?.id === 'a', '⑲ 挑原曲、跳过钢琴版/翻唱/超短片段', best?.id);
const wrong = pickBestTrack([{ id: 'x', title: '七里香-周杰伦', duration: 299, view_count: 9000000 }], { song: '晴天', artist: '周杰伦' });
ok(wrong === null, '⑳ 只有歌手对得上时宁可返回 null，也不唱错歌');

console.log('\n[B站接口时长 → 秒]');
// B站 HTTP 接口回的是 "4:30" 这种字符串，yt-dlp 回的是 269.738 秒；
// 两条搜索路径要喂给同一个 pickBestTrack，所以必须换算成秒，否则时长过滤全乱。
eq(clockToSec('4:30'), 270, '㉑ mm:ss');
eq(clockToSec('1:02:03'), 3723, '㉒ hh:mm:ss');
eq(clockToSec('269.738'), 269.738, '㉓ yt-dlp 的纯秒数原样');
eq(clockToSec(''), 0, '㉔ 空串给 0（pickBestTrack 会当作未知）');

console.log(`\n[fetch-name] 结果 ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);