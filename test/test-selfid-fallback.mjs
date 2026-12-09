// 「@ 她的时候认不出是谁」的回归网（2026-11-03，m02726）
//
// 病根不是信息不足，是**自己是谁**这件事只在 socket open 那一刻问过一次：
//   · open 之前就到的消息（热重连很常见）
//   · 那次 get_login_info 超时/失败（catch 里只 console.error，重连前一直是空串）
// 这两个窗口里 selfId === ''，app.js 的 at 段扫描走 `onebot.selfId && …` 的短路分支，
// 把「@自己」算进 atOthers、把「@我」渲染成对方昵称 —— 她于是回一句
// 「你只甩一个 @ 过来，我怎么认得出是主人嘛」。
//
// 修法：每个事件都带 self_id（snowluma/napcat.mjs 的事件 schema 里它是必填），
// 在交给 onEvent 之前先用它把「我是谁」钉住。这里钉住六件事。
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { OneBotClient, segmentsToText } from '../src/onebot.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** mock OneBot HTTP：get_login_info 按 mode 决定成功/失败，其余一律 ok。 */
function createMockHttp({ loginInfo = null } = {}) {
  const state = { calls: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const action = String(req.url || '').replace(/^\//, '');
    state.calls.push(action);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (action === 'get_login_info') {
      if (!loginInfo) {
        res.end(JSON.stringify({ status: 'failed', retcode: 1200, message: '登录信息暂不可用', wording: '' }));
        return;
      }
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: loginInfo, message: '' }));
      return;
    }
    res.end(JSON.stringify({ status: 'ok', retcode: 0, data: null, message: '' }));
  });
  return {
    state,
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return server.address().port;
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

/** mock OneBot WS：只负责把事件推给客户端。 */
function createMockWs() {
  const state = { client: null, received: [] };
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const ready = new Promise((r) => wss.once('listening', r));
  wss.on('connection', (socket) => { state.client = socket; });
  return {
    state,
    async port() { await ready; return wss.address().port; },
    async waitClient(timeoutMs = 4000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (state.client && state.client.readyState === WebSocket.OPEN) return;
        await sleep(20);
      }
      throw new Error('mock WS 迟迟没有客户端连上来');
    },
    push(event) { state.client.send(JSON.stringify(event)); },
    close() { return new Promise((r) => wss.close(r)); },
  };
}

/** 起一套 mock（HTTP + WS）并把 OneBotClient 连上去。 */
async function bootstrap({ loginInfo = null } = {}) {
  const httpMock = createMockHttp({ loginInfo });
  const httpPort = await httpMock.listen();
  const wsMock = createMockWs();
  const wsPort = await wsMock.port();
  const events = [];
  const ob = new OneBotClient({
    wsUrl: `ws://127.0.0.1:${wsPort}`,
    httpUrl: `http://127.0.0.1:${httpPort}`,
    onEvent: (e) => events.push(e),
  });
  await ob.connect();
  await wsMock.waitClient();
  // 等 open 里那次 get_login_info 落定（成功或失败都算落定）
  await sleep(120);
  return {
    ob, events, httpMock, wsMock,
    async close() {
      ob.close();
      await sleep(30);
      await wsMock.close();
      await httpMock.close();
    },
  };
}

function bareAtMessage({ senderId = '10000001', senderName = '猫猫', selfId = null } = {}) {
  const ev = {
    post_type: 'message',
    message_type: 'group',
    self_id: selfId,
    message_id: 12345,
    group_id: 10000003,
    time: Math.floor(Date.now() / 1000),
    user_id: Number(senderId),
    sender: { user_id: Number(senderId), nickname: senderName, card: senderName },
    message: [{ type: 'at', data: { qq: '10000' } }],
    raw_message: '',
  };
  if (selfId === null) delete ev.self_id;
  return ev;
}

let passed = 0;
function pass(name, extra = '') {
  passed += 1;
  console.log(`  ok  ${name}${extra ? ` —— ${extra}` : ''}`);
}

// ── ① get_login_info 失败 → selfId 空；事件到了就兜底填上 ──────────────
{
  const env = await bootstrap({ loginInfo: null });
  try {
    assert.equal(env.ob.selfId, '', '登录信息拿不到时 selfId 应该是空串');
    env.wsMock.push(bareAtMessage({ selfId: 10000 }));
    await sleep(150);
    assert.equal(env.ob.selfId, '10000', '事件里的 self_id 必须把 selfId 补上');
    pass('登录失败窗口：事件 self_id 兜底成 selfId');

    // 兜底之后渲染才对：@自己 必须是「@我」，不是对方的昵称
    const text = await segmentsToText([{ type: 'at', data: { qq: '10000' } }], {
      selfId: env.ob.selfId,
      resolveAtName: () => '小鲸鱼儿',
    });
    assert.equal(text, '@我', '有 selfId 时 @自己 应渲染成「@我」');
    pass('兜底后 segmentsToText 把 @自己 渲染成「@我」');

    const blind = await segmentsToText([{ type: 'at', data: { qq: '10000' } }], {
      selfId: '',
      resolveAtName: () => '小鲸鱼儿',
    });
    assert.equal(blind, '@小鲸鱼儿', '对照：selfId 为空时就会渲染成对方昵称（旧 bug 的现场）');
    pass('对照：selfId 为空时同一个 @ 段渲染成昵称');
  } finally { await env.close(); }
}

// ── ② 事件照旧要送到 onEvent（兜底不能把事件吞掉）──────────────────────
{
  const env = await bootstrap({ loginInfo: null });
  try {
    env.wsMock.push(bareAtMessage({ selfId: 10000 }));
    await sleep(150);
    assert.equal(env.events.length, 1, '事件必须原样交给 onEvent');
    assert.equal(env.events[0].group_id, 10000003);
    pass('兜底之后事件依旧送到 onEvent');
  } finally { await env.close(); }
}

// ── ③ 同号不重写：登录信息里的 nickname 要保住 ─────────────────────────
{
  const env = await bootstrap({ loginInfo: { user_id: 888, nickname: '审计Bot' } });
  try {
    assert.equal(env.ob.selfId, '888');
    assert.equal(env.ob.selfNickname, '审计Bot');
    env.wsMock.push(bareAtMessage({ selfId: 888 }));
    await sleep(150);
    assert.equal(env.ob.selfId, '888');
    assert.equal(env.ob.selfNickname, '审计Bot', '同一个号重复出现不许把昵称清掉');
    pass('同号重复出现：selfId 不变、昵称保住');
  } finally { await env.close(); }
}

// ── ④ 换号：user_id 换掉，旧昵称必须清空（否则 /api/status 报别人的名字）──
{
  const env = await bootstrap({ loginInfo: { user_id: 888, nickname: '审计Bot' } });
  try {
    env.wsMock.push(bareAtMessage({ selfId: 10000 }));
    await sleep(150);
    assert.equal(env.ob.selfId, '10000', 'self_id 变了就该跟着变');
    assert.equal(env.ob.selfNickname, '', '换了号还留着旧昵称就成了别人的名字');
    pass('换号：selfId 更新、旧昵称清空');
  } finally { await env.close(); }
}

// ── ⑤ 脏 self_id 一律忽略，不许污染判定 ────────────────────────────────
{
  const env = await bootstrap({ loginInfo: null });
  try {
    for (const dirty of ['', '   ', 'abc', '0', null, undefined, '12x']) {
      env.wsMock.push(bareAtMessage({ selfId: dirty }));
      await sleep(30);
      assert.equal(env.ob.selfId, '', `脏 self_id ${JSON.stringify(dirty)} 不该被采纳`);
    }
    pass('脏 self_id（空/非数字/0）全部忽略');

    env.wsMock.push(bareAtMessage({ selfId: '10000' }));
    await sleep(120);
    assert.equal(env.ob.selfId, '10000', '脏值之后仍能被正常值补上');
    pass('脏值之后正常 self_id 仍然生效');
  } finally { await env.close(); }
}

// ── ⑥ 兜底不依赖 self_id 的类型（协议端偶尔给字符串）───────────────────
{
  const env = await bootstrap({ loginInfo: null });
  try {
    env.wsMock.push(bareAtMessage({ selfId: '10000' }));
    await sleep(150);
    assert.equal(env.ob.selfId, '10000');
    assert.equal(typeof env.ob.selfId, 'string', 'selfId 的对外契约一直是字符串');
    pass('字符串 self_id 同样被接受，getter 仍返回字符串');
  } finally { await env.close(); }
}


// ── ⑦ 提示词侧：光有 selfId 还不够，得让它「知道自己在被叫」───────────
//    selfId 修好只解决「@自己算不算叫我」；实测里她仍然回「你只甩一个 @ 过来，
//    我怎么认得出是主人嘛」—— 那是提示词里**没有任何一句**禁止她说「认不出」。
//    这一节钉住规则文本与裸 @ 的渲染形态。
{
  const fs = await import('node:fs');
  const path = await import('node:path');
  const os = await import('node:os');
  const prevDir = process.env.QQ_AGENT_DATA_DIR;
  process.env.QQ_AGENT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-selfid-'));
  try {
    const { buildSystemBundle, buildUserPrompt } = await import('../src/prompt.js');
    const sys = buildSystemBundle({}).text;
    assert.ok(sys.includes('一定知道他是谁'), '群版规则要明说「你知道他是谁」');
    assert.ok(sys.includes('认不出你是谁'), '规则里必须点名「认不出你是谁」这种话不能说');
    assert.ok(sys.includes('【只 @ 了一下】'), '要专门有一段讲「只 @ 了一下」怎么处理');
    pass('系统词：认人铁律 + 【只 @ 了一下】都在');

    const persona = { botName: '温柔', masterQQ: '', participation: 'low' };
    const mkCtx = (entries) => ({
      kind: 'group', chatKey: 'group:10000003', chatId: '10000003', chatName: '测试群',
      selfId: '10000', selfNickname: '温柔', runSeq: 1, triggerEntries: entries,
      persona, crowd: null,
      store: { recent: () => [], activeMembers: () => [] },
      memory: { formatForPrompt: () => '' },
    });
    const bare = {
      mid: 'm1', ts: Date.now(), senderId: '10000001', senderName: '猫猫',
      text: '@我', atSelf: true, atOthers: [], self: false,
    };
    const asText = (v) => (typeof v === 'string' ? v : String(v?.text ?? ''));
    const bareText = asText(buildUserPrompt(mkCtx([bare])));
    assert.ok(bareText.includes('光叫我，没说话'), '裸 @ 的 trigger 行要标出「他什么都没说」');
    assert.ok(bareText.includes('只 @ 了你、没有写正文'), '【当前对话】要说明这条只有 @');
    pass('裸 @：trigger 行标注 + 当前对话说明都出现');

    const withBody = { ...bare, mid: 'm2', text: '@我 晚上好呀' };
    const bodyText = asText(buildUserPrompt(mkCtx([withBody])));
    assert.ok(!bodyText.includes('光叫我，没说话'), '带正文的 @ 不该被标成「没说话」');
    assert.ok(!bodyText.includes('只 @ 了你、没有写正文'), '带正文的 @ 不该出那条说明');
    pass('带正文的 @：两条标注都不出现（没有误伤）');

    // 只 @ 了别人、没 @ 我：这段说明一个字都不该出现
    const toOther = { ...bare, mid: 'm3', text: '@萌界一把刀', atSelf: false, atOthers: ['萌界一把刀'] };
    const otherText = asText(buildUserPrompt(mkCtx([toOther])));
    assert.ok(!otherText.includes('只 @ 了你、没有写正文'), '@ 别人的消息不许说成在叫你');
    pass('@ 别人：不会被误读成「只 @ 了你」');
  } finally {
    if (prevDir === undefined) delete process.env.QQ_AGENT_DATA_DIR;
    else process.env.QQ_AGENT_DATA_DIR = prevDir;
  }
}

console.log(`\n通过 ${passed} 项`);