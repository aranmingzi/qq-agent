import zlib from 'node:zlib';

/**
 * 静态资源压缩与缓存协商。
 *
 * 为什么要自己写：控制台的构建产物是 900KB 级的 JS/CSS，而 app.js 里原来的静态
 * 处理是**原样**把字节吐出去 —— 既不带 content-encoding，也没有 etag，头部还给的是
 * `cache-control: no-cache`。本机回环下感觉不到，但手机通过局域网打开 /console/
 * 要实打实下 900KB 且每次刷新都重下，这是"轻量"目标里最大的一块死重量。
 *
 * 这里做三件事，都不改任何路由与业务逻辑：
 *   1) 按 Accept-Encoding 协商 brotli / gzip（压缩结果按 文件+mtime+大小 缓存，只压一次）
 *   2) 发 etag + 304 协商，内容没变时浏览器连响应体都不用收
 *   3) 带内容哈希的 /assets/* 给一年 immutable，index.html 保持 no-cache
 */

const COMPRESSIBLE = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.map',
  '.svg',
  '.webmanifest',
  '.txt'
]);

// 小于这个体积压缩是纯亏（头部开销 + CPU 都换不回体积）。
const MIN_COMPRESS_BYTES = 1024;

// 压缩产物缓存：key 已包含 mtime 与 size，文件一改就自动失效。
const cache = new Map();
const MAX_CACHE_ENTRIES = 120;

function cacheGet(key) {
  const hit = cache.get(key);
  if (hit) {
    // 轻量 LRU：命中挪到队尾，淘汰从队头开始。
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

function cacheSet(key, value) {
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 解析 Accept-Encoding，返回可用编码（只关心 br / gzip），不支持则 null。 */
export function pickEncoding(acceptEncoding) {
  const header = String(acceptEncoding || '').toLowerCase();
  if (!header) return null;
  const weights = new Map();
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName.trim();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(param);
      if (match) q = Number(match[1]);
    }
    weights.set(name, Number.isFinite(q) ? q : 1);
  }
  if ((weights.get('br') ?? 0) > 0) return 'br';
  if ((weights.get('*') ?? 0) > 0) return 'gzip';
  if ((weights.get('gzip') ?? 0) > 0 || (weights.get('x-gzip') ?? 0) > 0) return 'gzip';
  return null;
}

function compress(key, data, encoding) {
  const hit = cacheGet(key);
  if (hit && hit[encoding]) return hit[encoding];
  let body;
  try {
    body =
      encoding === 'br'
        ? zlib.brotliCompressSync(data, {
            params: {
              [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
              [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length
            }
          })
        : zlib.gzipSync(data, { level: 9 });
  } catch {
    return null;
  }
  // 压完反而更大就不必用（小文件偶尔会这样）。
  if (body.length >= data.length) return null;
  const entry = hit ?? {};
  entry[encoding] = body;
  cacheSet(key, entry);
  return body;
}

/** Vite 的内容哈希文件名可以长期缓存；其余一律协商。 */
function cacheControlFor(filePath, ext) {
  if (/[\\/]assets[\\/][^\\/]+-[A-Za-z0-9_-]{8,}\.(?:js|css|woff2?|ttf|svg|png|jpe?g|webp)$/.test(filePath)) {
    return 'public, max-age=31536000, immutable';
  }
  if (ext === '.html') return 'no-cache';
  return 'no-cache';
}

/**
 * 发送一个已读入内存的静态文件。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{filePath: string, data: Buffer, mtimeMs?: number, headers: Record<string,string>}} options
 */
export function sendStatic(req, res, { filePath, data, mtimeMs = 0, headers }) {
  const dot = filePath.lastIndexOf('.');
  const ext = dot >= 0 ? filePath.slice(dot).toLowerCase() : '';
  const etag = `"${data.length.toString(36)}-${Math.floor(mtimeMs).toString(36)}"`;

  const outgoing = { ...headers, vary: 'Accept-Encoding', 'cache-control': cacheControlFor(filePath, ext) };

  // 协商：内容没变直接 304，连压缩都省了。
  const ifNoneMatch = String(req.headers['if-none-match'] || '');
  if (ifNoneMatch && ifNoneMatch.split(',').some((token) => token.trim() === etag)) {
    res.writeHead(304, outgoing);
    res.end();
    return;
  }
  outgoing.etag = etag;

  if (COMPRESSIBLE.has(ext) && data.length >= MIN_COMPRESS_BYTES) {
    const encoding = pickEncoding(req.headers['accept-encoding']);
    if (encoding) {
      const compressed = compress(`${filePath}|${data.length}|${Math.floor(mtimeMs)}`, data, encoding);
      if (compressed) {
        outgoing['content-encoding'] = encoding;
        outgoing['content-length'] = String(compressed.length);
        res.writeHead(200, outgoing);
        res.end(compressed);
        return;
      }
    }
  }

  outgoing['content-length'] = String(data.length);
  res.writeHead(200, outgoing);
  res.end(data);
}

/** 仅供测试/诊断：缓存里攒了多少条。 */
export function compressionCacheSize() {
  return cache.size;
}
