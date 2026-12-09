// 运行日志面板的归一化契约。
//
// 背景（2026-11-10 修的两个 bug）：
//   1. /api/snowluma/logs 每行是 { at, stream, text }（src/app.js 的 pushSnowlumaLog），
//      前端旧实现把对象 JSON.stringify 之后当正文渲染 —— 面板上整行是
//      {"at":…,"stream":"stderr","text":"[预检] …"}，还走 JSON 语法高亮，像"日志坏了"。
//   2. 同一处把 at 一律写成 Date.now()：每 5s 轮询一次，整页时间都刷成"现在"，
//      于是相隔半分钟的三次预检报错挤在同一秒，看着像同一句重复了三条。
//
// 这个脚本用真实抓下来的服务端载荷跑一遍，锁死"取 text、保 at、别再吐 JSON"。
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const server = await createServer({
  root,
  logLevel: 'error',
  appType: 'custom',
  server: { middlewareMode: true },
});

try {
  const { normalizeLogs } = await server.ssrLoadModule('/src/lib/api.ts');

  // ── ① 真实形态：{ at, stream, text } 对象 ──────────────────────────────
  const preflight = '[预检] 电脑版 QQ 正在运行：PID 38484（C:\\Program Files\\Tencent\\QQNT\\QQ.exe） —— 与协议端用的是同一份 QQ 安装，注入不会成功';
  const payload = {
    logs: [
      { at: 1794317371305, stream: 'stderr', text: preflight },
      { at: 1794317399189, stream: 'stderr', text: preflight },
      { at: 1794317399189, stream: 'stdout', text: 'listening http://127.0.0.1:5099' },
    ],
  };
  const lines = normalizeLogs(payload);
  assert.equal(lines.length, 3, '行数要跟服务端一致');
  assert.equal(lines[0].text, preflight, '正文必须是 text 字段，不能是 JSON.stringify 的结果');
  assert.ok(!lines[0].text.includes('"stream"'), '正文里不该再出现 stream 字段名');
  assert.equal(lines[0].at, 1794317371305, 'at 必须保留服务端时间戳');
  assert.equal(lines[1].at, 1794317399189);
  assert.notEqual(lines[0].at, lines[1].at, '两次预检的时间戳不同，不能都被写成"现在"');
  assert.equal(lines[2].text, 'listening http://127.0.0.1:5099');

  // 级别：预检是警告，正常输出是 info，别把 stderr 一律当错误
  assert.equal(lines[0].level, 'warn', '预检提示应为 warn');
  assert.equal(lines[2].level, 'info', '正常输出应为 info');

  // ── ② 旧形态兼容：纯字符串行 ───────────────────────────────────────────
  const plain = normalizeLogs({ logs: ['启动完成', 'Error: 端口被占用'] });
  assert.equal(plain[0].text, '启动完成');
  assert.equal(plain[0].level, 'info');
  assert.equal(plain[1].level, 'error', '含 Error 的行仍要判成 error');
  assert.ok(plain[0].at > 0, '纯字符串行没有时间戳，用当前时间兜底');

  // ── ③ 没有 text 的对象：退回 JSON，但至少别丢信息 ──────────────────────
  const odd = normalizeLogs({ logs: [{ code: 42 }] });
  assert.equal(odd[0].text, '{"code":42}');

  // ── ④ 脏输入 ───────────────────────────────────────────────────────────
  assert.deepEqual(normalizeLogs(null), []);
  assert.deepEqual(normalizeLogs({ logs: 'nope' }), []);

  console.log('✓ 运行日志归一化契约：全部断言通过');
} finally {
  await server.close();
}