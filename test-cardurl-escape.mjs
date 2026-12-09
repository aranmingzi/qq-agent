// 针对 cardLinkFromJson 的转义残留专项测试（不经过 shell 转义地狱）
import { cardLinkFromJson } from './src/onebot.js';
import { findVideoUrl } from './src/video-intel.js';

// 工具：直接构造 data 字符串（不是 JSON.stringify，手动拼出真实抓包形态）
const mk = (dataStr) => cardLinkFromJson({ data: dataStr });

let pass = 0, fail = 0;
const check = (name, r, expectUrl) => {
  const ok = r.url === expectUrl;
  if (ok) { pass++; console.log(`✓ ${name}\n    url=${r.url}`); }
  else { fail++; console.log(`✗ ${name}\n    期望=${expectUrl}\n    实际=${JSON.stringify(r.url)}`); }
};

// A. 正常 JSON 转义 \/ → parse 后是 /，一直就能工作
check('A. JSON 转义 \\/（parse 后正常）',
  mk('{"meta":{"news":{"jumpUrl":"https:\\/\\/b23.tv\\/abc"}}}'),
  'https://b23.tv/abc');

// B. 双重序列化（整个 json 被再 stringify 一层）→ 第二层 parse 兜住
check('B. 双重序列化',
  mk(JSON.stringify(JSON.stringify({ meta: { news: { jumpUrl: 'https://b23.tv/def' } } }))),
  'https://b23.tv/def');

// C. parse 后值里残留字面 \\/（NapCat 某些版本原样透传腾讯的转义，没有再转义）
//    字面：https:\\/\\/b23.tv\\/abc
check('C. parse 后残留字面 \\/',
  mk('{"meta":{"news":{"jumpUrl":"https:\\\\\\/\\\\/b23.tv\\\\/abc"}}}'),
  'https://b23.tv/abc');

// D. 残留裸反斜杠+斜杠混合：https:\\/b23.tv\/abc
check('D. 残留 \\/ 与 / 混合',
  mk('{"meta":{"news":{"jumpUrl":"https:\\\\\\/b23.tv\\\\/abc"}}}'),
  'https://b23.tv/abc');

// E. prompt 兜底：URL 藏在 prompt 文本里（带转义）
check('E. prompt 兜底（转义形态）',
  mk('{"app":"com.tencent.miniapp_01","prompt":"看这个 https:\\\\\\/\\\\/b23.tv\\\\/xyz","meta":{}}'),
  'https://b23.tv/xyz');

// F. prompt 兜底：正常形态，尾部中文标点要剥掉
check('F. prompt 兜底（尾部标点剥离）',
  mk('{"prompt":"看看 https:\\/\\/b23.tv\\/pqr，很好看","meta":{}}'),
  'https://b23.tv/pqr');

// G. 正常 URL 不能被洗坏（query 保留）
check('G. 正常 URL + query 不洗坏',
  mk('{"meta":{"news":{"jumpUrl":"https://www.bilibili.com/video/BV1xx?a=1&b=2"}}}'),
  'https://www.bilibili.com/video/BV1xx?a=1&b=2');

// H. 纯垃圾输入：返回空，不猜
check('H. 纯垃圾返回空',
  mk('这不是json也不是链接'),
  '');

// I. 上面每一种解析出的 URL 都必须能被 findVideoUrl 认成 B 站（最终目标）
for (const [name, dataStr] of [
  ['A→findVideoUrl', '{"meta":{"news":{"jumpUrl":"https:\\/\\/b23.tv\\/abc"}}}'],
  ['C→findVideoUrl', '{"meta":{"news":{"jumpUrl":"https:\\\\\\/\\\\/b23.tv\\\\/abc"}}}'],
  ['E→findVideoUrl', '{"prompt":"看这个 https:\\\\\\/\\\\/b23.tv\\\\/xyz","meta":{}}'],
]) {
  const r = mk(dataStr);
  const hit = findVideoUrl(`[卡片消息 链接=${r.url}]`);
  if (hit?.site === 'bilibili') { pass++; console.log(`✓ ${name} 认成 B 站 (${hit.url})`); }
  else { fail++; console.log(`✗ ${name} 没认出来: ${JSON.stringify(hit)}`); }
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
