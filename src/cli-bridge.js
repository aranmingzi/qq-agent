// 本机 CLI 模型桥：把「账号已登录的 agent CLI」包装成 OpenAI 兼容端点。
//
// 为什么要有这一层：QQagent 的模型层（llm.js / model-fallback.js）只认
// `POST {baseUrl}/chat/completions` 这一种形状。agy CLI（Antigravity CLI，
// 用 yirenzheng94@gmail.com 登录的那套系统主账号 OAuth）不是 HTTP 服务，
// 而是子进程 CLI —— 直接塞进 providers 里没有任何意义。
// 所以这里起一个回环地址上的小 HTTP 服务（默认 127.0.0.1:8327），
// 通过 `--input-format stream-json --output-format stream-json` 经 stdin 喂给 agy
// （彻底避开 Windows 32KB 命令行长度上限，且支持真流式 text_delta），
// 再把结果翻回 OpenAI 响应。设置页里它就长得跟别的提供商一样。
//
// 与 8326（DSH 的 dsh-providers-hub）是并列关系：同一台机器上的另一个网关，
// 互不干扰，端口可分别覆盖。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { netProxyStatus } from './net-proxy.js';

export const DEFAULT_PORT = Number(process.env.QQAGENT_CLI_BRIDGE_PORT || 8327) || 8327;
export const PROVIDER_ID = 'agy-cli-yirenzheng94';
export const PROVIDER_NAME = 'agy CLI（yirenzheng94@gmail.com）';
export const ACCOUNT_EMAIL = 'yirenzheng94@gmail.com';

// agy 的模型表（`agy models` 输出）。effort 后缀同时兼作 --effort 参数。
// 顺序同时决定降级链前两位（MAX_PER_PROVIDER=2）：medium 与 high 放最前。
const DEFAULT_MODELS = [
  { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen（Medium）', effort: 'medium' },
  { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen（High）', effort: 'high' },
  { id: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen（XHigh）', effort: 'xhigh' },
  { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen（Low）', effort: 'low' }
];

const PURE_CHAT_GUARD = '【运行约束】你当前通过 API 桥接作为纯文本对话模型运行。严禁调用任何本地文件、终端、浏览器或代码代理工具，直接按对话内容回复即可。';

// tools 转发协议。agy 自己会跑它那一套编码工具，但它不认识 QQagent 的 function 列表，
// 也不回 tool_calls 字段。这里用「只输出一行 JSON」的文本协议换过去，
// 能被解析就回 tool_calls，不能就当普通文本 —— 不让对话直接失败。
function toolsProtocol(tools = []) {
  const list = (Array.isArray(tools) ? tools : [])
    .map((t) => {
      const fn = t?.function || t || {};
      const name = String(fn.name || '').trim();
      if (!name) return '';
      const desc = String(fn.description || '').replace(/\s+/g, ' ').slice(0, 300);
      const params = fn.parameters?.properties ? Object.keys(fn.parameters.properties).join(', ') : '';
      return `- ${name}: ${desc}${params ? `（参数：${params}）` : ''}`;
    })
    .filter(Boolean);
  if (!list.length) return '';
  return [
    '',
    '【工具调用协议】你可以调用下面这些外部工具（不要使用你自己的本地文件/终端工具）。当且仅当需要调用下面工具时，整条回复只输出一行 JSON，不要任何解释、不要代码围栏：',
    '{"tool_calls":[{"name":"工具名","arguments":{"参数":"值"}}]}',
    '一次可以给多个（数组里放多条）。不需要工具时用中文正常回答，不要输出 JSON。',
    '可用工具：',
    ...list
  ].join('\n');
}

function stringifyContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part?.type === 'text') return String(part.text || '');
        if (part?.type === 'image_url') return '[图片]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return content == null ? '' : String(content);
}

/** OpenAI messages → 单条 prompt。每次 API 请求对应 agy 的一次独立回合。 */
export function messagesToPrompt(messages = [], { tools = null } = {}) {
  const sys = [PURE_CHAT_GUARD];
  const turns = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    const role = String(m?.role || 'user');
    const text = stringifyContent(m?.content).trim();
    if (role === 'system' || role === 'developer') {
      if (text) sys.push(text);
    } else if (role === 'assistant') {
      const parts = [];
      if (text) parts.push(text);
      if (Array.isArray(m?.tool_calls) && m.tool_calls.length) {
        const calls = m.tool_calls.map((c) => {
          const fn = c?.function || c || {};
          const name = String(fn.name || 'unknown');
          const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
          return `${name}(${args})`;
        });
        parts.push(`[调用工具: ${calls.join('; ')}]`);
      }
      if (parts.length) turns.push(`助手：${parts.join('\n')}`);
    } else if (role === 'tool') {
      if (text) {
        const tag = m?.name ? `工具结果(${m.name})` : '工具结果';
        turns.push(`${tag}：${text}`);
      }
    } else if (text) {
      turns.push(`用户：${text}`);
    }
  }
  if (!turns.length && sys.length <= 1) return '';
  const body = turns.length === 1 && turns[0].startsWith('用户：') && sys.length === 1
    ? turns[0].slice(3)
    : turns.join('\n\n');
  const head = `${sys.join('\n\n')}\n\n`;
  return `${head}${body}${toolsProtocol(tools)}`.trim();
}

/** 从模型名推 --effort（gemini-4-hydrogen-high → high）。 */
function effortOf(model) {
  const hit = DEFAULT_MODELS.find((m) => m.id === model);
  return hit?.effort || '';
}

/**
 * 解析真实系统主目录（始终锚定 yirenzheng94@gmail.com 所在的系统登录目录）。
 * 如果父进程恰好从 DSH 切过备用账号的子终端启动，USERPROFILE 会指向
 * `<home>\.dsh\agy-accounts\acc_xxx`，这里退回 `<home>`，避免串号。
 */
export function resolveSystemHome() {
  const explicit = String(process.env.QQAGENT_AGY_HOME || '').trim();
  if (explicit) return explicit;
  const raw = os.homedir();
  const m = raw.match(/^(.*?)[\\/]\.dsh[\\/]agy-accounts[\\/][^\\/]+[\\/]?$/i);
  if (m && m[1] && fs.existsSync(path.join(m[1], '.gemini'))) return m[1];
  return raw;
}

export function resolveAgyPath() {
  const explicit = String(process.env.AGY_CLI || '').trim();
  if (explicit) return explicit;
  const home = resolveSystemHome();
  if (process.platform === 'win32') {
    const local = path.join(home, '.gemini', 'bin', 'agy.EXE');
    if (fs.existsSync(local)) return local;
    return 'agy.exe';
  }
  const local = path.join(home, '.gemini', 'bin', 'agy');
  if (fs.existsSync(local)) return local;
  return 'agy';
}

/** 读不到环境代理时的兜底代理：QQagent 代理配置 > DSH 主账号 pool.json 的 proxyUrl。 */
function resolveFallbackProxy(home) {
  try {
    const st = netProxyStatus();
    if (st?.proxyUrl) return String(st.proxyUrl).trim();
  } catch { /* 独立测试时 net-proxy 未初始化 */ }
  try {
    const poolPath = path.join(home, '.dsh', 'agy-accounts', 'pool.json');
    if (fs.existsSync(poolPath)) {
      const pool = JSON.parse(fs.readFileSync(poolPath, 'utf8'));
      const accounts = Array.isArray(pool?.accounts) ? pool.accounts : [];
      const acc = accounts.find((a) => a?.email === ACCOUNT_EMAIL)
        || accounts.find((a) => a?.id === pool?.primaryAccountId || a?.systemHome);
      if (acc?.proxyUrl) return String(acc.proxyUrl).trim();
    }
  } catch { /* ignore */ }
  return '';
}

function buildAgyEnv() {
  const home = resolveSystemHome();
  const env = { ...process.env, NO_COLOR: '1', USERPROFILE: home, HOME: home };
  delete env.GEMINI_CLI_HOME;
  delete env.ANTIGRAVITY_HOME;

  const explicitProxy = String(process.env.QQAGENT_CLI_BRIDGE_PROXY || '').trim();
  if (explicitProxy) {
    env.HTTP_PROXY = explicitProxy;
    env.HTTPS_PROXY = explicitProxy;
  } else {
    const hasProxy = Boolean(
      env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy
    );
    if (!hasProxy) {
      const fallback = resolveFallbackProxy(home);
      if (fallback) {
        env.HTTP_PROXY = fallback;
        env.HTTPS_PROXY = fallback;
      }
    }
  }
  if (!env.NO_PROXY && !env.no_proxy) env.NO_PROXY = '127.0.0.1,localhost';
  return env;
}

function pickToolCalls(text) {
  let value = String(text || '').trim();
  // 容忍模型偶尔加的 ```json ... ``` 围栏
  const fenced = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) value = fenced[1].trim();
  if (!value || value[0] !== '{') return null;
  let parsed;
  try { parsed = JSON.parse(value); } catch { return null; }
  const raw = Array.isArray(parsed?.tool_calls) ? parsed.tool_calls : null;
  if (!raw || !raw.length) return null;
  const calls = raw.map((c, i) => {
    const name = String(c?.name || c?.function?.name || '').trim();
    const args = c?.arguments ?? c?.function?.arguments ?? {};
    return {
      id: `call_agy_${Date.now().toString(36)}_${i}`,
      type: 'function',
      function: {
        name,
        arguments: typeof args === 'string' ? args : JSON.stringify(args)
      }
    };
  }).filter((c) => c.function.name);
  return calls.length ? calls : null;
}

/**
 * 起一个 agy stream-json 会话：
 * - prompt 经 stdin 发送，没有 Windows 32KB 命令行长度限制；
 * - `--disable-slash-commands` 防止 QQ 消息以 `/` 开头触发 CLI 斜杠命令；
 * - 实时回调 `onDelta(piece)`，流式端点能边生成边推。
 */
function runAgy({ prompt, model, timeoutMs = 180000, signal = null, cwd = '', onDelta = null }) {
  return new Promise((resolve, reject) => {
    const bin = resolveAgyPath();
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--disable-slash-commands'
    ];
    if (model) args.push('--model', model);
    const effort = effortOf(model);
    if (effort) args.push('--effort', effort);

    // 工作目录给一个空的临时目录：不让 CLI 把仓库当项目上下文，也避免污染 conversations。
    let workdir = cwd;
    if (!workdir) {
      workdir = path.join(os.tmpdir(), 'qqagent-agy-bridge');
      try { fs.mkdirSync(workdir, { recursive: true }); } catch { workdir = os.tmpdir(); }
    }

    const child = spawn(bin, args, {
      cwd: workdir,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildAgyEnv()
    });

    let buf = '';
    let err = '';
    let streamedText = '';
    let resultDoc = null;
    let settled = false;

    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (signal) signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      fn(value);
    };

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done(reject, new Error(`agy 超时（${Math.round((Number(timeoutMs) || 180000) / 1000)}s）`));
    }, Math.max(5000, Number(timeoutMs) || 180000));

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done(reject, new Error('aborted'));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line || line[0] !== '{') return;
      let evt;
      try { evt = JSON.parse(line); } catch { return; }
      if (evt?.event === 'step_update') {
        const su = evt.step_update || {};
        if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta) {
          streamedText += su.text_delta;
          if (typeof onDelta === 'function') {
            try { onDelta(su.text_delta); } catch { /* ignore */ }
          }
        }
      } else if (evt?.event === 'result' && evt.result && typeof evt.result === 'object') {
        resultDoc = evt.result;
      }
    };

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
    });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.stdin.on('error', () => { /* 进程提前退出时吃掉 EPIPE */ });
    child.on('error', (e) => done(reject, new Error(`无法启动 agy：${e.message}`)));
    child.on('close', (code) => {
      if (buf.trim()) handleLine(buf);
      if (resultDoc) {
        if (resultDoc.status && String(resultDoc.status) !== 'SUCCESS') {
          const reason = String(resultDoc.error || resultDoc.response || '').trim().slice(0, 400);
          return done(reject, new Error(`agy 状态 ${resultDoc.status}${reason ? `：${reason}` : ''}`));
        }
        if (!resultDoc.response && streamedText) resultDoc = { ...resultDoc, response: streamedText };
        return done(resolve, resultDoc);
      }
      const detail = (err || buf || '').trim().slice(0, 400);
      done(reject, new Error(`agy 失败（exit ${code}）${detail ? `：${detail}` : ''}`));
    });

    // 把整条 prompt 作为单条 NDJSON user 事件写进 stdin 并关流，agy 跑完当前轮即优雅退出。
    const inputLine = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
    try {
      child.stdin.end(inputLine, 'utf8');
    } catch (e) {
      done(reject, new Error(`写入 agy stdin 失败：${e?.message ?? e}`));
    }
  });
}

// 并发闸：每次调用都是一个完整 CLI 进程（~2.5s 起步、峰值吃内存），
// 同时跑太多会互相拖死。2 是实测的舒服值。
function makeLimiter(max = 2) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active += 1;
    const job = queue.shift();
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => { active -= 1; next(); });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

function readJsonBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (b) => {
      size += b.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(b);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error(`JSON 解析失败：${e.message}`)); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
}

function formatUsage(doc) {
  const promptTokens = Number(doc?.usage?.input_tokens) || 0;
  const completionTokens = Number(doc?.usage?.output_tokens) || 0;
  const totalTokens = Number(doc?.usage?.total_tokens) || (promptTokens + completionTokens);
  const cacheRead = Number(doc?.usage?.cache_read_tokens) || 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    ...(cacheRead > 0 ? { prompt_tokens_details: { cached_tokens: cacheRead } } : {})
  };
}

/**
 * 启动桥。幂等：已在监听就返回同一个句柄。
 * @returns {Promise<{ port:number, baseUrl:string, close:()=>Promise<void>, models:string[], modelEntries:Array<{id:string,name:string}> }>}
 */
export async function startCliBridge({ port = DEFAULT_PORT, log = console.log } = {}) {
  const limiter = makeLimiter(2);
  const models = DEFAULT_MODELS.map((m) => m.id);
  const modelEntries = DEFAULT_MODELS.map((m) => ({ id: m.id, name: m.name }));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const route = pathname.replace(/^\/v1(?=\/|$)/, '') || '/';

    if (req.method === 'GET' && (route === '/models' || route === '/v1/models')) {
      return sendJson(res, 200, {
        object: 'list',
        data: DEFAULT_MODELS.map((m) => ({ id: m.id, object: 'model', owned_by: 'agy-cli', name: m.name }))
      });
    }
    if (req.method === 'GET' && (route === '/health' || route === '/' || pathname === '/')) {
      return sendJson(res, 200, {
        ok: true,
        kind: 'agy-cli-bridge',
        provider: PROVIDER_ID,
        account: ACCOUNT_EMAIL,
        cli: resolveAgyPath(),
        models
      });
    }
    if (req.method === 'POST' && (route === '/chat/completions' || route === '/completions')) {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { error: { message: String(e?.message ?? e), type: 'invalid_request_error' } });
      }
      const model = String(body.model || '').trim() || 'gemini-4-hydrogen-medium';
      const stream = !!body.stream;
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      const prompt = messagesToPrompt(body.messages, { tools: body.tools });
      if (!prompt) {
        return sendJson(res, 400, { error: { message: 'messages 为空', type: 'invalid_request_error' } });
      }

      const ac = new AbortController();
      const onClientClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      res.on('close', onClientClose);

      const startedAt = Date.now();
      const cmplId = `chatcmpl-agy-${startedAt.toString(36)}`;
      const created = Math.floor(startedAt / 1000);
      let sseOpened = false;
      let streamedAny = false;

      const openSse = () => {
        if (sseOpened) return;
        sseOpened = true;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive'
        });
        writeSseChunk({ role: 'assistant', content: '' });
      };
      const writeSseChunk = (delta, finish = null, usage = null) => {
        const chunk = {
          id: cmplId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finish }]
        };
        if (usage) chunk.usage = usage;
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      };

      // 真流式：仅在非 tools 场景边收 text_delta 边吐 SSE；
      // 延迟到第一个增量到达才发 200 头，这样若上游直接失败（限流/代理/鉴权）仍能回 HTTP 502，
      // 不破坏 QQagent 降级链的自动切换。
      const onDelta = stream && !hasTools
        ? (piece) => {
            if (!piece || res.writableEnded || ac.signal.aborted) return;
            openSse();
            streamedAny = true;
            writeSseChunk({ content: piece });
          }
        : null;

      try {
        const doc = await limiter(() => runAgy({
          prompt,
          model,
          timeoutMs: Number(body.timeoutMs) || 180000,
          signal: ac.signal,
          onDelta
        }));
        if (res.writableEnded || ac.signal.aborted) return;

        const text = String(doc.response ?? '').trim();
        const toolCalls = hasTools ? pickToolCalls(text) : null;
        const usage = formatUsage(doc);

        if (!stream) {
          const message = toolCalls
            ? { role: 'assistant', content: null, tool_calls: toolCalls }
            : { role: 'assistant', content: text };
          return sendJson(res, 200, {
            id: cmplId,
            object: 'chat.completion',
            created,
            model,
            choices: [{
              index: 0,
              message,
              finish_reason: toolCalls ? 'tool_calls' : 'stop'
            }],
            usage,
            agy: {
              conversationId: doc.conversation_id || '',
              durationSeconds: doc.duration_seconds ?? null,
              thinkingTokens: doc.usage?.thinking_tokens ?? null,
              latencyMs: Date.now() - startedAt
            }
          });
        }

        openSse();
        if (toolCalls) {
          writeSseChunk({ tool_calls: toolCalls }, 'tool_calls', usage);
        } else {
          if (!streamedAny && text) writeSseChunk({ content: text });
          writeSseChunk({}, 'stop', usage);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      } catch (error) {
        const message = String(error?.message ?? error);
        if (!ac.signal.aborted) log(`[cli-bridge] 调用失败：${message}`);
        if (res.writableEnded) return;
        if (sseOpened) {
          try { res.write('data: [DONE]\n\n'); res.end(); } catch { /* ignore */ }
          return;
        }
        return sendJson(res, 502, {
          error: { message: `agy CLI 调用失败：${message}`, type: 'upstream_error' }
        });
      } finally {
        res.off('close', onClientClose);
      }
    }
    return sendJson(res, 404, { error: { message: `未知路径 ${pathname}`, type: 'not_found' } });
  });

  let listening = false;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      listening = true;
      resolve();
    });
  }).catch((error) => {
    // 端口被占：多半是上一轮进程还没退（或者另一个实例已经在跑）。
    // 不算启动失败 —— 让上游继续，桥的调用照样能打到那个还在监听的进程。
    if (error?.code === 'EADDRINUSE') {
      log(`[cli-bridge] 端口 ${port} 已被占用，沿用已在跑的那个`);
      return null;
    }
    throw error;
  });

  const baseUrl = `http://127.0.0.1:${port}/v1`;
  log(`[cli-bridge] agy CLI 已挂成 OpenAI 端点：${baseUrl}（${models.length} 个模型，账号=${ACCOUNT_EMAIL}，CLI=${resolveAgyPath()}）`);
  return {
    port,
    baseUrl,
    models,
    modelEntries,
    close: () => new Promise((resolve) => {
      if (!listening) return resolve();
      try { server.close(() => resolve()); } catch { resolve(); }
      try { server.closeAllConnections?.(); } catch { /* 老 Node */ }
    })
  };
}

/** 探活：端口上有桥在监听就返回 { ok, models }，否则 null。 */
export async function probeCliBridge(port = DEFAULT_PORT, timeoutMs = 1200) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const doc = await res.json();
    return doc?.ok ? doc : null;
  } catch {
    return null;
  }
}
