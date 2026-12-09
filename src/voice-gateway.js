// 语音通话的 WebSocket 服务端。
//
// ── 为什么挂在现有的 http server 上，而不是另开一个端口 ──────────────────
// 项目里已经有一个 `http.createServer`（src/app.js:1417）和一个已经装好的
// `ws ^8.18.0`（src/onebot.js:3 就在用）。用 `noServer: true` + `upgrade` 事件，
// 可以做到**不加依赖、不新开端口、不改现有路由**。
// 另开端口的坏处很具体：Electron 壳、防火墙、局域网访问、端口占用排查，
// 每一项都是用户要额外面对的东西；而且新端口还得再做一次鉴权。
//
// ── 鉴权 ──────────────────────────────────────────────────────────────
// upgrade 请求本身就是 `http.IncomingMessage`，cookie / header 都在，
// 所以直接复用 app.js 的 `authorize(req)`。**默认拒绝**：
// 没通过鉴权就 401 + destroy，绝不让一个没认证的 socket 挂在那里。
//
// ── 帧约定 ────────────────────────────────────────────────────────────
// **二进制帧 = 音频，文本帧 = JSON 控制**。两个方向都一样。
// 这样做的理由：音频是高频大块数据，塞进 JSON 再 base64 会胖 33% 且要两头解析；
// 而控制消息很少，用 JSON 最方便调试。
//
// ── 纪律 ──────────────────────────────────────────────────────────────
// 1. **绝不静默**。任何失败都要发一条 `{type:'error'}` 并回到 listening ——
//    前几轮反复修的都是"出错就不出声"这一类 bug。
// 2. 所有重活（识别/生成/合成）都可注入，测试里不联网。
// 3. 一个连接一次通话；同一时刻只处理一段语音（新的来了就打断旧的）。
import { WebSocketServer } from 'ws';
import { createVad, DEFAULT_THRESHOLD } from './vad.js';
import { wrapWav, pcmDurationMs } from './pcm.js';
import { runVoiceTurnStream, sanitizeSpoken } from './voice-turn.js';
import { toneInstruction, TONE_HINT } from './voice-lines.js';
import { looksUnfinished, isBackchannel } from './voice-eot.js';
import { createSpeaker } from './voice-pipeline.js';
import { createClipBank, DEFAULT_BACKCHANNELS, DEFAULT_FILLERS, FILLER_INSTRUCTION } from './voice-clips.js';

/** 通话状态机的状态。前端拿它显示「听/想/说」。 */
export const VOICE_STATES = Object.freeze(['idle', 'listening', 'transcribing', 'thinking', 'speaking']);

/** 太短的音频不值得识别（多半是咳嗽、碰麦、关门）。 */
export const MIN_SEGMENT_MS = 300;

/**
 * 往前端推电平的最小间隔。
 *
 * 50ms = 20 次/秒。人眼分辨不出更快的变化，而这个数字直接决定了
 * 「每帧回一条 JSON」是不是在烧带宽：客户端如果按 8ms 一帧推，
 * 不加这个限流就是 125 条/秒 —— 和前端每帧 setState 是同一个 bug 的两半。
 */
export const LEVEL_PUSH_MS = 50;

/**
 * 挂载语音网关。
 *
 * @param {object} args
 * @param {import('http').Server} args.server   现有的 http server
 * @param {(req: import('http').IncomingMessage) => boolean} args.authorize  复用 app.js 的鉴权
 * @param {(msg: string) => void} [args.log]
 * @param {string} [args.path='/voice/ws']
 * @param {(args:{buffer:Buffer,format:string}) => Promise<string>} [args.transcribe]  ASR 注入点
 * @param {(args:{text:string,tone?:string|null,instruction?:string|null}) => Promise<Buffer>} [args.synthesize]
 *        正文 TTS 注入点（走角色本音；没注入就走千问）。
 * @param {(args:{text:string,instruction?:string|null}) => Promise<Buffer>} [args.synthesizeClip]
 *        垫话/接话词的 TTS 注入点。**故意和正文分开**：这两类短音要的是立刻出声，
 *        用慢一点的引擎（本地角色本音 1~2s）就失去意义了。
 *        不注入时回落到 synthesize（旧行为，测试不受影响）。
 * @param {(args:object) => Promise<object>} [args.turn]                              一轮对话注入点
 * @param {object} [args.config]  覆盖默认配置（测试用）
 * @returns {{close: () => Promise<void>, stats: () => object, wss: WebSocketServer}}
 */
export function attachVoiceGateway({
  server,
  authorize,
  log = () => {},
  path = '/voice/ws',
  transcribe = null,
  synthesize = null,
  synthesizeClip = null,
  turn = null,
  // 流式模型调用注入点（测试用）。不注入就走 voice-turn 的默认降级链。
  chatStream = null,
  config = {}
} = {}) {
  if (!server) throw new Error('attachVoiceGateway 需要一个 http server');
  if (typeof authorize !== 'function') {
    // 默认拒绝：宁可全部打不开，也不能默认放行。
    authorize = () => false;
  }

  const cfg = {
    enabled: true,
    maxCallMs: 600000,
    maxTurns: 40,
    vadThreshold: DEFAULT_THRESHOLD,
    vadMinSpeechMs: 250,
    vadSilenceMs: 700,
    // 预录与尾巴：不留预录，第一个字永远丢（VAD 判定"开始说话"时那几帧已经在过去）。
    // 打 QQ 电话时这两项由 config.call 传进来（450/300），比默认 200/200 宽松。
    vadPreRollMs: 200,
    vadKeepTailMs: 200,
    bargeIn: true,
    // 多长的一句才算"抢话"（把上一轮作废）。一声咳嗽不该弄丢回答。
    // 0.5s 对齐 LiveKit 的 interruption.min_duration 默认值。
    bargeInMinMs: 500,
    // 自适应打断（P1-2）：抢话的判定挪到识别之后 —— 认出是"嗯/好/对"这种
    // 接话词就不作废上一轮（对应 LiveKit 的 adaptive interruption / Pipecat 的
    // backchannel 抑制）。关掉就退回"够长即抢话"的老行为。
    smartBargeIn: true,
    // 语义断句（P1-1）：识别完先看这句话"说完没有"，尾巴挂着"因为/然后"
    // 就先等一小会儿（对应 LiveKit 的 turn detector + endpointing）。
    eotHold: true,
    eotExtendMs: 900,     // 等多久看用户还说不说
    eotMaxHolds: 2,       // 最多连等几次，防止一直不回答
    // 首句流式（P0-1/P0-2）：模型边吐字、这边边按句合成，第一句成型就出声。
    sentenceMaxChars: 42, // 一句话最多多长才敢先念（太长会让语气断得奇怪）
    ttsMaxInFlight: 2,    // 最多提前合成几句
    // 慢轮垫话（P0-3）：模型超过这么久还没出声，先说一句"嗯…"顶着。
    // 0 = 关闭。
    fillerAfterMs: 1200,
    // 接话词（P2-1）：用户在说、它听着的时候偶尔"嗯"一声，表示在听。
    backchannel: true,
    backchannelAfterMs: 1400,
    backchannelProbability: 0.8,
    // 自适应噪声底（P2-2）：按房间底噪抬高阈值，嘈杂环境下少误触。
    vadAdaptive: false,
    // 语气标签（实验性）：模型写 [soft]，TTS 用温柔一点的读法。默认关。
    toneTags: false,
    replyMaxChars: 120,
    historyTurns: 12,
    ttsFormat: 'mp3',
    idleTimeoutMs: 60000,
    sampleRate: 16000,
    // 给前端显示的识别模型名。这里只用于展示与排障，
    // 真正用哪个模型由 src/qwen-audio.js 的 audio.asr.model 决定。
    asrModel: 'wav/http',
    // 认不出的键不动默认值；但 config 里显式给的 undefined 也不该把默认值冲掉。
    ...Object.fromEntries(Object.entries(config).filter(([, v]) => v !== undefined))
  };

  const wss = new WebSocketServer({ noServer: true });
  const sessions = new Set();
  let closed = false;

  const stats = {
    connections: 0,
    rejected: 0,
    turns: 0,
    errors: 0,
    segments: 0,
    dropped: 0,
    // 用户抢话次数（它在出声/在生成时用户开口）。这个数字直接决定
    // 「打断」这条体验是真好用还是白写：为 0 说明一次都没触发过。
    bargeIns: 0,
    // 每一轮的耗时累计（毫秒）。均值 = 各项 / turns。
    // 不埋这个坑，任何"优化延迟"的改动都只能靠感觉验收。
    //
    // firstAudioMs 是"从用户说完到它开口"—— 这才是通话快不快的那个数，
    // 总时长里的大头是后面边说边合成的时间，用户其实感知不到。
    timing: { turns: 0, asrMs: 0, turnMs: 0, ttsMs: 0, totalMs: 0, firstAudioMs: 0 }
  };

  function onUpgrade(req, socket, head) {
    if (closed) { try { socket.destroy(); } catch { /* ignore */ } return; }
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch {
      pathname = '';
    }
    if (pathname !== path) {
      // 不是我们的路径：直接掐掉。不写 404 —— upgrade 阶段写 HTTP 响应很别扭，
      // 而且这个 server 本来就没有别的 upgrade 消费者。
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }

    let allowed = false;
    try {
      allowed = authorize(req) === true;
    } catch (error) {
      log(`[语音] 鉴权时出错，按拒绝处理：${error?.message ?? error}`);
      allowed = false;
    }
    if (!allowed) {
      stats.rejected += 1;
      log('[语音] 拒绝了未通过鉴权的通话连接');
      try {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  }

  server.on('upgrade', onUpgrade);

  wss.on('connection', (ws, req) => {
    stats.connections += 1;
    const session = createSession(ws, req);
    sessions.add(session);
    ws.on('close', () => {
      session.dispose();
      sessions.delete(session);
    });
    ws.on('error', (error) => {
      log(`[语音] 连接出错：${error?.message ?? error}`);
      session.dispose();
    });
    // 第一条消息应该是 {type:'start'}；在那之前也可以直接推音频（宽容一点，
    // 前端偶尔会先发一帧再发 start）。
    send(ws, {
      type: 'ready',
      vad: 'energy',
      asrModel: cfg.asrModel,
      ttsFormat: cfg.ttsFormat,
      sampleRate: cfg.sampleRate,
      // 前端要把这几个数显示出来：参数不对时（静音阈值太急/预录太短），
      // 用户听到的现象是"它老打断我""第一个字总丢"，从面板上一眼能对到配置。
      vadConfig: {
        threshold: cfg.vadThreshold,
        minSpeechMs: cfg.vadMinSpeechMs,
        silenceMs: cfg.vadSilenceMs,
        preRollMs: cfg.vadPreRollMs,
        keepTailMs: cfg.vadKeepTailMs
      }
    });
  });

  function send(ws, payload) {
    if (ws.readyState !== 1) return false;   // 1 === OPEN
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (error) {
      log(`[语音] 发送控制消息失败：${error?.message ?? error}`);
      return false;
    }
  }

  function sendBinary(ws, buffer) {
    if (ws.readyState !== 1) return false;
    try {
      ws.send(buffer, { binary: true });
      return true;
    } catch (error) {
      log(`[语音] 发送音频失败：${error?.message ?? error}`);
      return false;
    }
  }

  function createSession(ws, req) {
    const vad = createVad({
      threshold: cfg.vadThreshold,
      minSpeechMs: cfg.vadMinSpeechMs,
      silenceMs: cfg.vadSilenceMs,
      preRollMs: cfg.vadPreRollMs,
      keepTailMs: cfg.vadKeepTailMs,
      sampleRate: cfg.sampleRate,
      // 自适应噪声底（P2-2）：按房间底噪抬阈值，嘈杂环境下少误触。
      // 默认关：老行为可预测，测试与线上都以显式配置为准。
      adaptive: cfg.vadAdaptive === true
    });

    let state = 'idle';
    let startedAt = Date.now();
    let turns = 0;
    let disposed = false;
    let busy = false;            // 正在处理上一段语音
    let currentAbort = null;     // 用来打断上一段
    /**
     * 轮次序号。
     *
     * 为什么需要：被作废的那一轮是**异步**收尾的（await 抛 AbortError 后才走到
     * finally），而新的一轮可能已经把 state 推到 transcribing 了。没有这个序号，
     * 旧轮次的 finally 会把新轮次的状态改写回 listening —— 面板上就是
     * 「刚识别完突然跳回听」这种幽灵 bug。
     */
    let turnSeq = 0;
    /** 这一句里是否已经记过一次抢话（避免同一句记两遍）。 */
    let bargedThisSegment = false;
    let idleTimer = null;
    let callTimer = null;
    /**
     * 上一次往前端推电平的时刻。
     *
     * 为什么要有这个：前端现在 100ms 才发一块 PCM，但客户端如果退回老浏览器、
     * 或者别的调用方一帧一帧推，这里还是会一帧回一条 level JSON。
     * 电平条是给人看的，人眼分辨不出 20Hz 以上的变化 —— 每帧都发纯属白烧带宽，
     * 而且和「前端每帧 setState」是一对孪生 bug，两边都得堵。
     */
    let lastLevelAt = 0;
    /** @type {Array<{role:string,content:string}>} */
    const history = [];
    /** 用户此刻是不是正在说话（backchannel / EOT 暂存都看它）。 */
    let userSpeaking = false;
    /** "没说完"被暂存的那一段（等用户接着说，或者等超时自己回答）。 */
    let heldSegment = null;
    let holdTimer = null;
    let backchannelTimer = null;
    let fillerTimer = null;

    function setState(next, extra = null) {
      state = next;
      send(ws, { type: 'state', state: next, ...(extra ?? {}) });
    }

    function armIdleTimer() {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        send(ws, { type: 'closed', reason: 'idle' });
        try { ws.close(1000, 'idle'); } catch { /* ignore */ }
      }, Math.max(1000, cfg.idleTimeoutMs));
      if (idleTimer.unref) idleTimer.unref();
    }

    function fail(message, code = 'error') {
      stats.errors += 1;
      send(ws, { type: 'error', message: String(message), code });
      // 出错之后一定要回到能继续听的状态，否则用户以为通话断了。
      if (!disposed) setState('listening');
    }

    /** 让它立刻闭嘴（不影响正在跑的生成）。 */
    function stopOutput(reason) {
      send(ws, { type: 'stop-playback', reason });
    }

    /** 打断正在进行的这一轮（用户抢话，或者自己点了打断）。 */
    function interrupt(reason = 'user') {
      if (currentAbort) {
        try { currentAbort.abort(); } catch { /* ignore */ }
        currentAbort = null;
      }
      busy = false;
      vad.reset();
      stopOutput(reason);
      if (!disposed) setState('listening');
    }

    /**
     * 用户在说话过程中把上一轮作废（VAD 抓到人声，不是点按钮）。
     *
     * 和 interrupt() 唯一的区别：**不 reset VAD** —— VAD 正在录这句抢话，
     * 重置等于把用户刚说的话抹掉，这一轮就白丢了。
     */
    function voidCurrentTurn() {
      if (!currentAbort && !busy) return false;
      if (currentAbort) {
        try { currentAbort.abort(); } catch { /* ignore */ }
        currentAbort = null;
      }
      busy = false;
      return true;
    }

  // ── 垫话 / 接话词：都是短句，先合成好缓存，真要用时不至于现等 ──────
  const clipBank = createClipBank({
    synthesize: async ({ text: line, instruction }) => {
      // 优先用专门的短音合成：它比正文快（正文走角色本音 1~2s，短音走千问 ~1s）。
      // 没注入 synthesizeClip 时退回 synthesize —— 老行为和所有现有测试都不变。
      let out;
      if (synthesizeClip) out = await synthesizeClip({ text: line, instruction });
      else if (synthesize) out = await synthesize({ text: line, instruction });
      else out = await defaultSynthesize({ text: line, instruction });
      return out && out.length ? out : null;
    },
    sendAudio: (audio) => sendBinary(ws, audio),
    probability: Number.isFinite(Number(cfg.backchannelProbability)) ? Number(cfg.backchannelProbability) : 0.8,
    log
  });

  /** 通话一开始就把短句合成好缓存起来：真到要"嗯"一声的时候再合成来不及。 */
  function prewarmClips() {
    if (disposed) return;
    // 垫话只在模型慢的时候用；接话词只在用户说话时用。各有各的语气。
    const jobs = [];
    if (cfg.backchannel) {
      for (const phrase of DEFAULT_BACKCHANNELS) jobs.push(clipBank.warm(phrase));
    }
    if (Number(cfg.fillerAfterMs) > 0) {
      for (const phrase of DEFAULT_FILLERS) jobs.push(clipBank.warm(phrase, FILLER_INSTRUCTION));
    }
    for (const job of jobs) job.catch(() => { /* 预热失败不影响通话 */ });
  }

  function clearFiller() {
    if (fillerTimer) { clearTimeout(fillerTimer); fillerTimer = null; }
  }

  function clearBackchannel() {
    if (backchannelTimer) { clearTimeout(backchannelTimer); backchannelTimer = null; }
  }

  /**
   * 接话词：用户说了 backchannelAfterMs 还没停，就轻轻"嗯"一声。
   *
   * 不占回合、不进历史 —— 它只是"我在听"的声音信号（Pipecat 的 backchannel
   * processor 是同一个思路：短接话词不消耗一轮对话）。
   */
  function scheduleBackchannel() {
    if (!cfg.backchannel || backchannelTimer || disposed) return;
    backchannelTimer = setTimeout(() => {
      backchannelTimer = null;
      if (disposed || !userSpeaking || busy || state !== 'listening') return;
      clipBank.sayAny(DEFAULT_BACKCHANNELS).catch(() => {});
    }, Math.max(200, cfg.backchannelAfterMs));
    if (backchannelTimer.unref) backchannelTimer.unref();
  }

  function clearHoldTimer() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
  }

  /** 暂存的那句"没说完"：等 eotExtendMs 还没人接着说，就按已有内容回答。 */
  function startHoldTimer() {
    clearHoldTimer();
    holdTimer = setTimeout(function tick() {
      holdTimer = null;
      const held = heldSegment;
      if (!held || disposed) return;
      // 用户又开口了：别抢在他半句话中间开始回答
      if (userSpeaking) {
        holdTimer = setTimeout(tick, 300);
        if (holdTimer.unref) holdTimer.unref();
        return;
      }
      heldSegment = null;
      handleSegment(held.pcm, { depth: held.depth }).catch((error) => {
        log(`[语音] 处理语音段时出错：${error?.message ?? error}`);
        fail(`处理语音时出错：${error?.message ?? error}`);
      });
    }, Math.max(200, cfg.eotExtendMs));
    if (holdTimer.unref) holdTimer.unref();
  }

  /** 识别一段 PCM。失败返回 null（错误已经发给前端）；没听出内容返回 ''。 */
  async function recognize(wav) {
    try {
      return String(await (transcribe
        ? transcribe({ buffer: wav, format: 'wav' })
        : defaultTranscribe({ buffer: wav, format: 'wav' })) ?? '').trim();
    } catch (error) {
      fail(`没听清（识别失败）：${error?.message ?? error}`, 'asr-failed');
      return null;
    }
  }

  /**
   * 想 + 说。
   *
   * 和旧实现的区别：不再"等模型写完 → 整段合成 → 一次性发掉"，
   * 而是模型吐一段就切片、切出一整句就合成、合成完就发。
   * 第一句成型就能出声，用户听到的是"接得上话"，而不是一段沉默之后突然一大段。
   */
  async function runTurn({ text, abort, t0, asrMs, segmentMs }) {
    setState('thinking');

    let firstAudioAt = 0;
    // 分句清洗：流式路径才需要（模型可能带 Markdown）。名字前缀只在第一句剥，
    // 否则「回:你好」这种中间带冒号的话会被误伤。
    let firstLine = true;
    let intended = '';
    const streamedClean = (s) => {
      const out = sanitizeSpoken(s, Number.MAX_SAFE_INTEGER, { stripPrefix: firstLine });
      if (out) firstLine = false;
      return out;
    };
    const speaker = createSpeaker({
      synthesize: async ({ text: line, tone }) => {
        const instruction = tone ? toneInstruction(tone) : null;
        // tone 必须一起传下去：角色本音（GSV）是靠「换参考音频」表达语气的，
        // 只给它一句中文描述（instruction）它认不出来 —— 那是千问的接口形态。
        // 两类引擎要的东西不一样，所以在这一层两个都给，各自取自己认识的。
        const out = synthesize
          ? await synthesize({ text: line, tone, instruction })
          : await defaultSynthesize({ text: line, tone, instruction });
        return out && out.length ? out : null;
      },
      sendAudio: (audio) => sendBinary(ws, audio),
      signal: abort.signal,
      maxChars: cfg.sentenceMaxChars,
      maxInFlight: cfg.ttsMaxInFlight,
      clean: turn
        // 注入的一轮对话（测试/别的编排）：回复已经是成品，原样念
        ? (s) => String(s ?? '').trim()
        : streamedClean,
      onFirstAudio: () => {
        firstAudioAt = Date.now() - t0;
        clearFiller();
        if (!disposed && !abort.signal.aborted) setState('speaking');
      },
      log
    });

    // 慢轮垫话：模型迟迟不出字的时候，先说一声"嗯…"，别让对面以为断线了。
    clearFiller();
    if (Number(cfg.fillerAfterMs) > 0) {
      fillerTimer = setTimeout(() => {
        fillerTimer = null;
        if (disposed || abort.signal.aborted) return;
        clipBank.sayAny(DEFAULT_FILLERS, { gate: false }).catch(() => {});
      }, Math.max(200, Number(cfg.fillerAfterMs)));
      if (fillerTimer.unref) fillerTimer.unref();
    }

    let sawDelta = false;
    let result = null;
    try {
      if (turn) {
        result = await turn({
          text, history, persona: null,
          maxChars: cfg.replyMaxChars,
          historyTurns: cfg.historyTurns,
          signal: abort.signal
        });
        const replyText = String(result?.reply ?? '');
        if (replyText) { intended += replyText; speaker.push(replyText); }
      } else {
        result = await runVoiceTurnStream({
          text,
          history,
          maxChars: cfg.replyMaxChars,
          historyTurns: cfg.historyTurns,
          signal: abort.signal,
          ...(chatStream ? { chatStream } : {}),
          // 语气标签（实验性）：让模型在句首写 [soft]/[warm] 之类，交给 TTS 演出来。
          extraStyle: cfg.toneTags ? TONE_HINT : '',
          onDelta: (piece) => {
            sawDelta = true;
            intended += String(piece ?? '');
            speaker.push(piece);
          }
        });
        // 注入口没走流式（测试里常见）：至少把成品那句话念出来
        if (!sawDelta && result?.reply && !abort.signal.aborted) {
          intended += String(result.reply);
          speaker.push(result.reply);
        }
      }
    } catch (error) {
      clearFiller();
      speaker.stop();
      fail(`想不出怎么回：${error?.message ?? error}`, 'turn-failed');
      return;
    }

    if (result?.failed) {
      stats.errors += 1;
      send(ws, { type: 'error', message: `回答时出了点问题（${result.error ?? '未知'}）`, code: 'turn-failed' });
    }

    if (abort.signal.aborted) {
      clearFiller();
      speaker.stop();
      return;
    }

    const done = await speaker.flush();
    clearFiller();
    if (done.failed) {
      stats.errors += 1;
      const why = String(done.failed?.message ?? done.failed ?? '');
      const code = /空/.test(why) ? 'tts-empty' : 'tts-failed';
      // 话已经生成出来了，至少把文本给前端显示，别让这一轮白费。
      const shown = String(done.spoken || intended || '').trim();
      if (shown) send(ws, { type: 'reply', text: shown, turnMs: Math.max(0, Date.now() - t0 - asrMs) });
      send(ws, { type: 'error', message: `朗读失败：${why || '合成结果是空的'}`, code });
      return;
    }
    if (!done.spokenCount) {
      send(ws, { type: 'dropped', reason: 'empty-reply' });
      return;
    }

    const reply = String(done.spoken ?? '');
    const totalMs = Date.now() - t0;
    const firstAudioMs = firstAudioAt || totalMs;
    // turnMs = "想到开口"的等待；ttsMs = 剩下边合成边播的时间。
    // 这样两个数都还有意义：一个对应模型，一个对应 TTS。
    const turnMs = Math.max(0, firstAudioMs - asrMs);
    const ttsMs = Math.max(0, totalMs - asrMs - turnMs);
    send(ws, { type: 'reply', text: reply, turnMs });

    stats.timing.turns += 1;
    stats.timing.asrMs += asrMs;
    stats.timing.turnMs += turnMs;
    stats.timing.ttsMs += ttsMs;
    stats.timing.totalMs += totalMs;
    stats.timing.firstAudioMs += firstAudioMs;
    // 这几个数就是「通话为什么慢」的全部答案：识别慢找 ASR/网络，
    // 首字慢找模型，合成慢找 TTS。没有它们，"优化延迟"只能靠感觉。
    send(ws, { type: 'timing', segmentMs, asrMs, turnMs, ttsMs, totalMs, firstAudioMs });
    log(`[语音] 第 ${stats.timing.turns} 轮：识别 ${asrMs}ms / 首字 ${firstAudioMs}ms / 合计 ${totalMs}ms / ${done.spokenCount} 句`);

    history.push({ role: 'user', content: text });
    history.push({ role: 'assistant', content: reply });
    const keep = Math.max(2, cfg.historyTurns * 2);
    while (history.length > keep) history.shift();
    turns += 1;
    stats.turns += 1;
    if (turns >= cfg.maxTurns) {
      send(ws, { type: 'closed', reason: 'max-turns' });
      try { ws.close(1000, 'done'); } catch { /* ignore */ }
    }
  }

  async function handleSegment(pcm, opts = {}) {
    const depth = Number(opts.depth) || 0;
    const preempt = opts.preempt === true;

    if (busy && !preempt) {
      // 上一段还没处理完：新的一段直接丢掉并告知，避免两段回复交错。
      stats.dropped += 1;
      send(ws, { type: 'dropped', reason: 'busy' });
      return;
    }
    const ms = pcmDurationMs(pcm.length, cfg.sampleRate, 1);
    if (ms < MIN_SEGMENT_MS) {
      stats.dropped += 1;
      send(ws, { type: 'dropped', reason: 'too-short', ms });
      return;
    }

    const wasBusy = busy;
    const previousAbort = currentAbort;
    busy = true;
    stats.segments += 1;
    const mySeq = ++turnSeq;
    const t0 = Date.now();
    const abort = new AbortController();
    currentAbort = abort;
    if (callTimer) clearTimeout(callTimer);
    callTimer = setTimeout(() => {
      send(ws, { type: 'closed', reason: 'max-call-duration' });
      try { ws.close(1000, 'timeout'); } catch { /* ignore */ }
    }, Math.max(1000, cfg.maxCallMs));
    if (callTimer.unref) callTimer.unref();

    try {
      // ── 1. 识别 ──
      setState('transcribing');
      const wav = wrapWav(pcm, { sampleRate: cfg.sampleRate, channels: 1 });
      const text = await recognize(wav);
      if (text === null) return;
      if (!text) {
        // 识别成功但没内容 —— 多半是噪音。不要当成故障弹错误，也不要沉默。
        send(ws, { type: 'dropped', reason: 'no-speech' });
        return;
      }
      const asrMs = Date.now() - t0;
      send(ws, { type: 'asr', text, asrMs });
      if (abort.signal.aborted) return;

      // ── 1.5 抢话：认出是接话词就不打断 ──
      // 语音里"嗯/好/对"大量出现，旧实现把它们一律当成抢话，结果用户
      // 一边点头一边把自己正在听的回答弄丢。现在先看字面，接话词放行。
      if (preempt && wasBusy) {
        if (cfg.smartBargeIn && isBackchannel(text)) {
          stats.dropped += 1;
          send(ws, { type: 'dropped', reason: 'backchannel', text });
          return;
        }
        if (previousAbort) {
          try { previousAbort.abort(); } catch { /* ignore */ }
        }
        if (!bargedThisSegment) {
          bargedThisSegment = true;
          stats.bargeIns += 1;
        }
        log(`[语音] 用户抢话（「${text}」），作废上一轮`);
      }

      // ── 1.6 语义断句：这句到底说完没有 ──
      // "因为我"、"然后"这种尾巴意味着后面还有话，先别急着答；
      // 用户接着说就把两段音频拼起来重新识别（最多续 eotMaxHolds 次）。
      if (cfg.eotHold && depth < cfg.eotMaxHolds && looksUnfinished(text)) {
        heldSegment = { pcm, depth: depth + 1 };
        send(ws, { type: 'eot-hold', text, waitMs: cfg.eotExtendMs });
        startHoldTimer();
        return;
      }

      // ── 2+3. 想 + 说 ──
      await runTurn({ text, abort, t0, asrMs, segmentMs: ms });
    } finally {
      busy = false;
      clearFiller();
      if (currentAbort === abort) currentAbort = null;
      if (!disposed && mySeq === turnSeq && state !== 'speaking') {
        // 正常收尾后回到 listening；speaking 交给前端播完再回。
        // mySeq 是给「被抢话作废的那一轮」兜底的：它收尾时新的一轮可能已经在
        // transcribing 了，这里不能把新轮次的状态改回 listening。
        setState('listening');
      }
      armIdleTimer();
    }
  }

    function dispose() {
      disposed = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (callTimer) clearTimeout(callTimer);
      clearFiller();
      clearBackchannel();
      clearHoldTimer();
      heldSegment = null;
      if (currentAbort) {
        try { currentAbort.abort(); } catch { /* ignore */ }
        currentAbort = null;
      }
    }

    ws.on('message', (data, isBinary) => {
      if (disposed) return;
      armIdleTimer();

      if (isBinary) {
        const frame = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const r = vad.push(frame);
        if (r.event === 'speech-start') {
          bargedThisSegment = false;
          userSpeaking = true;
          scheduleBackchannel();
          // 它正在出声、用户却开口了 —— 这就是抢话，必须**立刻**停。
          //
          // 之前只在收到 {type:'barge-in'} 时才停，而前端从来不发这条消息
          // （console/src/lib/voice-client.ts 里只有手动「打断」按钮），
          // 于是页面上承诺的"它说话时你开口就会被打断"根本没生效：
          // 用户一边说，它一边继续把整句放完。
          //
          // 业界做法也是这一条（Pipecat 的 InterruptionFrame：约一个音频写入
          // 周期内静音；LiveKit：interruption 用 VAD 的 speech-start 触发）。
          if (cfg.bargeIn && state === 'speaking') {
            if (!bargedThisSegment) {
              bargedThisSegment = true;
              stats.bargeIns += 1;
            }
            stopOutput('barge-in');
          }
          setState('listening');
          send(ws, { type: 'speech-start', level: vad.level });
        } else if (r.event === 'speech-end' && r.segment) {
          userSpeaking = false;
          clearBackchannel();
          const segMs = pcmDurationMs(r.segment.length, cfg.sampleRate, 1);
          // 判"够不够一句"要看真语音，不能看 buffer 长度：
          // 出段里带着 pre-roll 和 keep-tail 的静音，一声 300ms 的咳嗽
          // 拼出来能有 900ms，按 buffer 算会把它当成一句完整的话。
          const speechMs = Number.isFinite(r.voicedMs) ? r.voicedMs : segMs;
          send(ws, { type: 'speech-end', ms: segMs, speechMs });

          // EOT 暂存：上一句被判"没说完"搁着，这句就是它的下半句 —— 拼起来重新识别。
          let segment = r.segment;
          let depth = 0;
          if (heldSegment) {
            clearHoldTimer();
            segment = Buffer.concat([heldSegment.pcm, segment]);
            depth = heldSegment.depth;
            heldSegment = null;
          }

          // 只有"够长的一句"才是抢话**候选**（0.5s 对齐 LiveKit 的
          // interruption.min_duration）。是不是真抢话要等识别完再看：
          // 认出"嗯/好/对"这种接话词就不作废上一轮 —— 见 handleSegment 1.5。
          const preempt = cfg.bargeIn && busy && speechMs >= cfg.bargeInMinMs;
          handleSegment(segment, { depth, preempt }).catch((error) => {
            log(`[语音] 处理语音段时出错：${error?.message ?? error}`);
            fail(`处理语音时出错：${error?.message ?? error}`);
          });
        } else {
          // 让前端能画电平条。按 LEVEL_PUSH_MS 限流，不是每帧都发 ——
          // 且只在 idle/listening（也就是前端确实在等电平的时候）发。
          if ((state === 'idle' || state === 'listening') && Date.now() - lastLevelAt >= LEVEL_PUSH_MS) {
            lastLevelAt = Date.now();
            send(ws, { type: 'level', level: Number(vad.smoothLevel.toFixed(4)) });
          }
        }
        return;
      }

      let msg = null;
      try {
        msg = JSON.parse(String(data));
      } catch {
        fail('控制消息不是合法 JSON', 'bad-json');
        return;
      }
      if (!msg || typeof msg !== 'object') {
        fail('控制消息不是对象', 'bad-json');
        return;
      }

      switch (msg.type) {
        case 'start': {
          startedAt = Date.now();
          setState('listening');
          prewarmClips();
          armIdleTimer();
          break;
        }
        case 'ping': {
          send(ws, { type: 'pong', at: Date.now() });
          break;
        }
        case 'interrupt': {
          interrupt('user');
          break;
        }
        case 'stop': {
          // 用户说完点了"发送"：把 VAD 里没断完的那一段强制拿出来。
          const seg = vad.flush();
          if (seg) {
            handleSegment(seg).catch((error) => {
              log(`[语音] 处理语音段时出错：${error?.message ?? error}`);
              fail(`处理语音时出错：${error?.message ?? error}`);
            });
          } else {
            send(ws, { type: 'dropped', reason: 'nothing-to-send' });
          }
          break;
        }
        case 'barge-in': {
          // 它正在说话时用户开口了：停播放，但不打断已经开始的模型调用。
          if (cfg.bargeIn) send(ws, { type: 'stop-playback', reason: 'barge-in' });
          break;
        }
        default:
          fail(`不认识的控制消息：${String(msg.type)}`, 'unknown-type');
      }
    });

    armIdleTimer();

    return {
      dispose,
      get state() { return state; },
      get startedAt() { return startedAt; },
      get turns() { return turns; }
    };
  }

  async function close() {
    if (closed) return;
    closed = true;
    try { server.off('upgrade', onUpgrade); } catch { /* ignore */ }
    for (const s of sessions) {
      try { s.dispose(); } catch { /* ignore */ }
    }
    sessions.clear();
    await new Promise((resolve) => {
      try { wss.close(() => resolve()); } catch { resolve(); }
      // 已建立的 ws 连接不会因为 wss.close() 自己断开，必须显式关，
      // 否则 server.close() 会一直等它们（端口释放不掉）。
      for (const client of wss.clients) {
        try { client.terminate(); } catch { /* ignore */ }
      }
      const timer = setTimeout(resolve, 1000);
      if (timer.unref) timer.unref();
    });
  }

  return { close, stats: () => ({ ...stats, timing: { ...stats.timing }, sessions: sessions.size }), wss };
}

/** 默认识别：走现有的 transcribeSpeech（WAV 已经在 FORMAT_MIME 里）。 */
async function defaultTranscribe({ buffer, format }) {
  const { transcribeSpeech } = await import('./qwen-audio.js');
  return transcribeSpeech({ buffer, format });
}

/** 默认合成：走现有的 synthesizeSpeech。 */
async function defaultSynthesize({ text, instruction = null }) {
  // 默认出口仍是千问；要角色本音请由 app.js 注入 synthesize（见 voice-call-tts.js）。
  // 这里接住 instruction 就够了 —— tone 是给 GSV 的，千问不吃这个字段。
  const { synthesizeSpeech } = await import('./qwen-audio.js');
  const result = await synthesizeSpeech({ text, instruction: instruction ?? undefined });
  return result?.buffer ?? Buffer.alloc(0);
}
