// 静态资源压缩/缓存协商：控制台产物是 900KB 级 JS/CSS，必须压缩 + 可协商缓存。
// 跑：node test/test-static-compress.mjs（秒级、不碰网络、只在本机回环上起临时端口）
//
// 这一层要证明的：
//   ① Accept-Encoding 里有 br 就用 br，只有 gzip 就用 gzip，都没有就发原文
//   ② 压缩后解回来必须逐字节等于原文件（压坏了比不压更糟）
//   ③ 发 etag + 命中 304，且 304 不带响应体
//   ④ 内容哈希产物可长缓存，index.html 必须 no-cache（否则更新后白屏）
//   ⑤ 同一个文件重复请求只压一次（缓存复用，别每次上传都烧 CPU）
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const { sendStatic, pickEncoding, compressionCacheSize } = await import('../src/static-compress.js');

let pass = 0;
async function ok(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('  ok  ' + name);
  } catch (error) {
    console.error('  FAIL ' + name + '\n       ' + (error?.message ?? error));
    process.exitCode = 1;
  }
}

// 造一个够大、能被压缩的假 JS（重复文本压得动，随机字节压不动）。
const body = Buffer.from(`/* ${'const panel = createPanel({ id: "sessions" });\n'.repeat(2000)} */`, 'utf8');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-static-'));
// 必须落在 assets/ 目录里 —— 长缓存规则只对内容哈希产物生效，别放进 assets 也不算数。
const assetsDir = path.join(dir, 'assets');
fs.mkdirSync(assetsDir);
const hashedFile = path.join(assetsDir, 'index-Cu-3-gUA.js');
const htmlFile = path.join(dir, 'index.html');
fs.writeFileSync(hashedFile, body);
fs.writeFileSync(htmlFile, body);
const mtimeMs = 1_760_000_000_000;

function request(port, headers, filePath = hashedFile) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/', headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

let filePathToServe = hashedFile;
const server = http.createServer((req, res) => {
  const target = filePathToServe;
  sendStatic(req, res, {
    filePath: target,
    data: fs.readFileSync(target),
    mtimeMs,
    headers: { 'content-type': target.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8' },
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

console.log('\n编码协商');

await ok('br 优先', async () => {
  const res = await request(port, { 'accept-encoding': 'gzip, deflate, br' });
  assert.equal(res.headers['content-encoding'], 'br');
  assert.ok(res.body.length < body.length * 0.5, '压缩后应显著变小');
});

await ok('只有 gzip 时用 gzip', async () => {
  const res = await request(port, { 'accept-encoding': 'gzip, deflate' });
  assert.equal(res.headers['content-encoding'], 'gzip');
});

await ok('不支持压缩时发原文', async () => {
  const res = await request(port, { 'accept-encoding': 'identity' });
  assert.equal(res.headers['content-encoding'], undefined);
  assert.ok(res.body.equals(body));
});

await ok('q=0 的编码不选', async () => {
  assert.equal(pickEncoding('br;q=0, gzip'), 'gzip');
  assert.equal(pickEncoding('br;q=0, gzip;q=0'), null);
});

await ok('通配 * 退到 gzip', async () => {
  assert.equal(pickEncoding('*'), 'gzip');
});

await ok('空头不压缩', async () => {
  assert.equal(pickEncoding(''), null);
  assert.equal(pickEncoding(undefined), null);
});

console.log('\n内容完整性');

await ok('br 解压逐字节一致', async () => {
  const res = await request(port, { 'accept-encoding': 'br' });
  assert.ok(zlib.brotliDecompressSync(res.body).equals(body));
});

await ok('gzip 解压逐字节一致', async () => {
  const res = await request(port, { 'accept-encoding': 'gzip' });
  assert.ok(zlib.gunzipSync(res.body).equals(body));
});

await ok('content-length 等于实际发出的字节数', async () => {
  const res = await request(port, { 'accept-encoding': 'br' });
  assert.equal(Number(res.headers['content-length']), res.body.length);
});

await ok('vary: Accept-Encoding', async () => {
  const res = await request(port, { 'accept-encoding': 'br' });
  assert.equal(res.headers.vary, 'Accept-Encoding');
});

console.log('\n缓存协商');

await ok('发 etag', async () => {
  const res = await request(port, { 'accept-encoding': 'br' });
  assert.match(res.headers.etag, /^".+"$/);
});

await ok('etag 命中返回 304 且无响应体', async () => {
  const first = await request(port, { 'accept-encoding': 'br' });
  const second = await request(port, { 'accept-encoding': 'br', 'if-none-match': first.headers.etag });
  assert.equal(second.status, 304);
  assert.equal(second.body.length, 0);
});

await ok('etag 不匹配返回 200', async () => {
  const res = await request(port, { 'accept-encoding': 'br', 'if-none-match': '"nope"' });
  assert.equal(res.status, 200);
});

await ok('内容哈希产物长缓存 + immutable', async () => {
  const res = await request(port, { 'accept-encoding': 'br' });
  assert.match(res.headers['cache-control'], /max-age=31536000/);
  assert.match(res.headers['cache-control'], /immutable/);
});

await ok('index.html 必须协商（no-cache）', async () => {
  filePathToServe = htmlFile;
  const res = await request(port, { 'accept-encoding': 'br' }, htmlFile);
  assert.equal(res.headers['cache-control'], 'no-cache');
  filePathToServe = hashedFile;
});

console.log('\n重复请求');

await ok('同一文件只压一次', async () => {
  const before = compressionCacheSize();
  await request(port, { 'accept-encoding': 'br' });
  await request(port, { 'accept-encoding': 'br' });
  assert.equal(compressionCacheSize(), before);
});

await ok('br 与 gzip 各占一条，互不覆盖', async () => {
  const before = compressionCacheSize();
  await request(port, { 'accept-encoding': 'gzip' });
  await request(port, { 'accept-encoding': 'br' });
  assert.equal(compressionCacheSize(), before);
});

server.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
