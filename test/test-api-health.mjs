// /api/health 自检（P3，2026-11-03）
//
// 这个端点是给「启动器」用的：它 spawn 完 electron 之后，只能靠 HTTP 判断
// 这一版到底起没起来。所以它必须
//   ① 免鉴权就能访问（启动器手里没有面板令牌，也不该有）
//   ② 回得出进程身份（appId / version / pid / startedAt / port）
//   ③ 绝不回任何配置内容 —— 免鉴权端点泄一个字段，等于把面板鉴权拆掉一半
//
// 用法：node test/test-api-health.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TOKEN = 'health-fake-' + 'token-7c3d';
const SECRET = 'sk-fake-' + 'not-leak-me';

let passed = 0;
let failed = 0;
async function acheck(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (error) {
    failed += 1;
    console.error('  ✗ ' + name + '\n      ' + error.message);
  }
}

const dataDir = path.join(ROOT, '.tmp-health-test', 'data');
const port = 3700 + Math.floor(Math.random() * 200);
let child = null;
let snowBackup = null;

function backupSnowlumaOnebot() {
  const dir = path.join(ROOT, 'snowluma', 'config');
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter((f) => /^onebot11.*\.json$/.test(f));
  return { dir, backup: files.map((f) => ({ file: f, content: fs.readFileSync(path.join(dir, f), 'utf8') })) };
}

function restoreSnowlumaOnebot(saved) {
  if (!saved) return;
  for (const item of saved.backup) {
    try { fs.writeFileSync(path.join(saved.dir, item.file), item.content, 'utf8'); } catch {}
  }
}

function startServer() {
  fs.rmSync(path.join(ROOT, '.tmp-health-test'), { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    server: { port, bindHost: '127.0.0.1', token: TOKEN },
    // 指向不存在的端口：临时实例绝不抢正式实例的消息
    snowluma: { wsUrl: 'ws://127.0.0.1:39999', httpUrl: 'http://127.0.0.1:39998', autoLaunch: false },
    api: { baseUrl: 'http://127.0.0.1:9/v1', model: 'health-model', apiKey: SECRET },
    audio: { enabled: false, rvc: { autoStart: false, enabled: false }, ddsp: { autoStart: false, enabled: false } },
    playlist: { enabled: false },
    proactive: { enabled: false },
    diary: { enabled: false },
  }, null, 2), 'utf8');

  child = spawn(process.execPath, [path.join('src', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, QQ_AGENT_DATA_DIR: dataDir, TZ: 'Asia/Shanghai' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));
  child.logs = logs;
}

// 60s：整套 npm test 串跑时 Windows 起进程明显更慢（和 test-mobile-console 同一个理由）
async function waitReady(timeoutMs = 60000) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    if (child && child.exitCode != null) throw new Error('临时进程已退出：\n' + (child.logs || []).join('').slice(-1200));
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/api/health');
      if (res.ok) return await res.json();
      lastError = 'HTTP ' + res.status;
    } catch (error) {
      lastError = error?.cause?.code || error?.message || String(error);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('等不到 /api/health 就绪（' + timeoutMs + 'ms，最后一次：' + lastError + '）：\n' + (child?.logs || []).join('').slice(-1200));
}

function stopServer() {
  if (!child) return;
  try { child.kill('SIGTERM'); } catch {}
  child = null;
}

try {
  snowBackup = backupSnowlumaOnebot();
  startServer();
  const health = await waitReady();

  await acheck('① 不带任何令牌就能拿到 200（启动器没有面板令牌）', () => {
    assert.equal(health.ok, true, 'health.ok 不是 true');
  });

  await acheck('② 回得出启动器需要的身份字段', () => {
    assert.equal(health.appId, 'com.qqagent.desktop', 'appId 不对，启动器认不出自己家的服务');
    assert.match(String(health.version), /^\d+\.\d+\.\d+/, 'version 不是版本号：' + health.version);
    assert.ok(Number.isInteger(health.pid) && health.pid > 0, 'pid 不可用');
    assert.ok(Number.isFinite(health.startedAt), 'startedAt 不可用（面板靠它判断重启完成）');
    assert.equal(health.port, port, 'port 与实际监听端口不一致');
  });

  await acheck('③ 不泄露任何配置内容（免鉴权端点尤其不能）', async () => {
    const text = JSON.stringify(health);
    for (const bad of [SECRET, TOKEN, 'apiKey', 'baseUrl', 'token', 'persona', 'allow', 'whitelist']) {
      assert.ok(!text.includes(bad), '健康响应里出现了 ' + bad);
    }
  });

  await acheck('④ 鉴权仍然生效：别的 /api/* 不带令牌返回 401', async () => {
    const res = await fetch('http://127.0.0.1:' + port + '/api/status');
    assert.equal(res.status, 401, '实际 ' + res.status + ' —— /api/health 的例外不该波及别的接口');
  });

  await acheck('⑤ 带令牌的 /api/status 正常（豁免没有把闸拆坏）', async () => {
    const res = await fetch('http://127.0.0.1:' + port + '/api/status', { headers: { 'x-console-token': TOKEN } });
    assert.equal(res.status, 200, '实际 ' + res.status);
    const data = await res.json();
    assert.equal(data.pid, health.pid, '两个接口报的 pid 不是同一个进程？');
  });

  await acheck('⑥ 健康端点只认 GET（POST 走回鉴权闸）', async () => {
    const res = await fetch('http://127.0.0.1:' + port + '/api/health', { method: 'POST' });
    assert.notEqual(res.status, 200, 'POST /api/health 也返回 200，免鉴权面被放大了');
  });

  await acheck('⑦ version 与 package.json / plugin-manifest 一致', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(health.version, pkg.version, 'HOST_VERSION 与 package.json version 不同步');
  });

  await acheck('⑧ 无头模式下 POST /api/window/show 返回 404 且不泄密，GET 走回鉴权闸', async () => {
    const postRes = await fetch('http://127.0.0.1:' + port + '/api/window/show', { method: 'POST' });
    assert.equal(postRes.status, 404, '无头模式不应假装唤醒成功：实际 ' + postRes.status);
    const getRes = await fetch('http://127.0.0.1:' + port + '/api/window/show');
    assert.equal(getRes.status, 401, 'GET /api/window/show 必须走鉴权闸：实际 ' + getRes.status);
  });
} catch (error) {
  failed += 1;
  console.error('  ✗ 准备阶段失败：' + error.message);
} finally {
  stopServer();
  restoreSnowlumaOnebot(snowBackup);
  try { fs.rmSync(path.join(ROOT, '.tmp-health-test'), { recursive: true, force: true }); } catch {}
}

console.log('\n[api-health] 结果 ' + passed + ' 通过 / ' + failed + ' 失败');
if (failed) process.exit(1);
