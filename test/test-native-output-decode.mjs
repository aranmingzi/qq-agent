// 系统工具输出的编码判据（2026-11-13）
//
// 背景：为了让 killNative 的失败原因不再是一句空的「taskkill 失败（pid 123）：」，
// 把 runNative 改成也收 stderr。收上来立刻发现第二层问题 —— **乱码**：
// 中文 Windows 上 taskkill / netstat / tasklist 的输出是 GBK（代码页 936），
// 按 UTF-8 解得到的是「����: û���ҵ����� "999999"」。
// 日志里放一串乱码等于没写，排查时照样得靠猜。
//
// 另一层：多字节字符会被 chunk 边界切断。逐块 `chunk + ''` 会在切口处生出
// 替换字符（），把本来完整的输出变成"坏数据"。所以必须等完整字节流再统一解。
//
// 这个测试钉三件事：
//   ① 纯 UTF-8 输入按 UTF-8 解（不能被 GBK 抢先）
//   ② 纯 GBK 输入按 GBK 解（不能吐出替换字符）
//   ③ 空输入返回空串（不是 "undefined" / "null"）
//
// 用法：node test/test-native-output-decode.mjs
import { decodeOutput } from '../src/napcat-scan-native.js';

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

// ── 1. UTF-8 输入：原样还原 ─────────────────────────────────────────────────
const utf8Text = '错误: 没有找到进程 "999999"。';
check('UTF-8 中文按 UTF-8 解码', decodeOutput(Buffer.from(utf8Text, 'utf8')) === utf8Text);

// 纯 ASCII（wmic / tasklist 的正常输出形态）不能被任何解码器改坏
const ascii = 'Name=QQ.exe\r\nProcessId=1234\r\n\r\n';
check('纯 ASCII 输出原样返回', decodeOutput(Buffer.from(ascii, 'ascii')) === ascii);

// wmic 的 /format:list 典型输出
const wmicOut = 'ExecutablePath=C:\\Program Files\\Tencent\\QQNT\\QQ.exe\r\nName=QQ.exe\r\nParentProcessId=900\r\nProcessId=1234\r\n\r\n';
check('wmic list 输出保持字段完整', decodeOutput(Buffer.from(wmicOut, 'utf8')) === wmicOut);

// ── 2. GBK 输入：必须认出并按 GBK 解，不能吐替换字符 ────────────────────────
// '错误' 的 GBK 字节是 B4 ED CE F3；用 Buffer.from(..., 'latin1') 造假字节流。
const gbkErr = Buffer.from([0xb4, 0xed, 0xce, 0xf3, 0x3a, 0x20, 0xc3, 0xbb, 0xd3, 0xd0]); // "错误: 没有"
const decodedGbk = decodeOutput(gbkErr);
check(
  'GBK 字节流被正确解码（不是一片 �）',
  !decodedGbk.includes('\uFFFD') && decodedGbk.includes('错误'),
  JSON.stringify(decodedGbk)
);
check('GBK 解码结果以「错误」开头', decodedGbk.startsWith('错误'), JSON.stringify(decodedGbk.slice(0, 10)));

// ── 3. 空 / 异常输入 ────────────────────────────────────────────────────────
check('空 Buffer 返回空串', decodeOutput(Buffer.alloc(0)) === '');
check('null 返回空串（不是 "null"）', decodeOutput(null) === '');

// ── 4. 多字节字符被 chunk 切断时，合并后不应出现替换字符 ────────────────────
// 模拟"先攒字节再解"的正确做法：把 '潮' (UTF-8: E6 BD AE) 从中间切断。
const full = Buffer.from('潮流', 'utf8');
const part1 = full.subarray(0, 1);   // 切在多字节字符中间
const part2 = full.subarray(1);
check(
  '分块字节合并后解码无替换字符（runNative 用 Buffer.concat 的理由）',
  decodeOutput(Buffer.concat([part1, part2])) === '潮流',
  JSON.stringify(decodeOutput(Buffer.concat([part1, part2])))
);
check(
  '单独解第一段会坏（证明"必须攒完再解"这个约束是真的）',
  decodeOutput(part1) !== '潮',
  JSON.stringify(decodeOutput(part1))
);

const failed = checks.filter((item) => !item.ok);
if (failed.length) {
  console.error(`\nFAIL: ${failed.length} 项`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
