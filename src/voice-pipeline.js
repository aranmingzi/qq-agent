// 「说」这一步的管道：文本进来 → 分句 → 合成 → 按原顺序推给前端。
//
// ── 为什么要管道，而不是 for (句 of 句子) await 合成 ─────────────────
// 如果串行合成，第 3 句要等第 2 句合成完才开始，总时长 = 各句之和，
// 用户听到的却是"一句一句往外蹦"的空档。
// 真正的流式是这样：
//   · 第 1 句一成型就开合成，合完立刻推给前端（前端已经在播了）；
//   · 第 2 句的合成和第 1 句的**播放**同时进行；
//   · 只提前 2 句，再多就是替用户还没听到的内容白付 TTS 钱。
//
// 顺序必须严格：前端是按收到的顺序排队播的（console/src/lib/voice-client.ts
// 的 drainQueue 串行播），所以这里即使第 2 句先合成完，也要等第 1 句发出去。
import { createSentenceSplitter, parseTone } from './voice-lines.js';

/**
 * @param {object} args
 * @param {(args:{text:string,instruction?:string|null,tone?:string|null}) => Promise<Buffer>} args.synthesize
 * @param {(buffer: Buffer) => void} args.sendAudio
 * @param {AbortSignal|null} [args.signal]
 * @param {number} [args.maxChars=42]      每次合成最多多少字
 * @param {number} [args.maxInFlight=2]    最多提前合成几句
 * @param {(raw:string) => string} [args.clean]  句子清洗（去 Markdown/动作描写）
 * @param {() => void} [args.onFirstAudio] 第一次真的往外推音频时回调（用来切状态）
 * @param {(msg:string) => void} [args.log]
 */
export function createSpeaker({
  synthesize,
  sendAudio,
  signal = null,
  maxChars = 42,
  maxInFlight = 2,
  clean = (s) => s,
  onFirstAudio = null,
  log = () => {}
} = {}) {
  if (typeof synthesize !== 'function') throw new Error('createSpeaker 需要 synthesize');
  if (typeof sendAudio !== 'function') throw new Error('createSpeaker 需要 sendAudio');

  const splitter = createSentenceSplitter({ maxChars });
  /** @type {Array<{text:string,tone:string|null,started:boolean,promise:Promise<Buffer|null>|null}>} */
  const jobs = [];
  let cursor = 0;             // 下一个要发出去的句子
  let loop = null;            // 正在跑的发送循环（同一时刻只有一个）
  let stopped = false;
  let firstAudioMs = null;
  const t0 = Date.now();
  const spoken = [];
  let failed = null;

  const aborted = () => stopped || (signal ? signal.aborted === true : false);

  function enqueue(raw) {
    const { tone, text } = parseTone(raw);
    let body = text;
    try { body = String(clean(text) ?? ''); } catch { body = text; }
    body = body.trim();
    if (!body) return;
    jobs.push({ text: body, tone, started: false, promise: null });
  }

  function startJob(i) {
    const job = jobs[i];
    if (!job || job.started || aborted()) return;
    job.started = true;
    job.promise = Promise.resolve()
      .then(() => synthesize({ text: job.text, tone: job.tone }))
      .then((buf) => (Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? [])))
      .catch((error) => {
        // 单句失败不炸整轮：记下来，这一句跳过，后面接着念。
        // 第一句就失败的话，drain 会把它抛出去（前端要看到 tts-failed）。
        job.error = error;
        return null;
      });
  }

  /** 提前把窗口内的句子都开上合成。 */
  function fillWindow() {
    const end = Math.min(jobs.length, cursor + maxInFlight);
    for (let i = cursor; i < end; i++) startJob(i);
  }

  async function drain() {
    while (cursor < jobs.length && !aborted()) {
      fillWindow();
      const job = jobs[cursor];
      const buf = await job.promise;
      if (aborted()) return;
      if (!buf || buf.length === 0) {
        // 第一句合成失败/为空 = 这一轮没声音，必须让上层报错；
        // 后面的句子失败就跳过，别把已经念了半句的回答掐死。
        if (cursor === 0) {
          failed = job.error ?? new Error('合成结果是空的');
          return;
        }
        log(`[语音] 第 ${cursor + 1} 句合成失败，跳过：${job.error?.message ?? '空音频'}`);
        cursor += 1;
        continue;
      }
      sendAudio(buf);
      if (firstAudioMs === null) {
        firstAudioMs = Date.now() - t0;
        try { onFirstAudio?.(); } catch { /* 回调出错不影响说话 */ }
      }
      spoken.push(job.text);
      cursor += 1;
      // 提前一句：cursor 前进后窗口右移
      fillWindow();
    }
  }

  function kick() {
    if (loop) return loop;
    loop = drain().finally(() => { loop = null; });
    return loop;
  }

  /** 喂一段模型输出（可以是增量）。返回这次凑出了几句。 */
  function push(chunk) {
    if (aborted()) return 0;
    const sentences = splitter.push(chunk);
    for (const s of sentences) enqueue(s);
    if (jobs.length > cursor) kick().catch((error) => { failed = failed ?? error; });
    return sentences.length;
  }

  /**
   * 文本流结束：把最后半句也念掉，并等所有已排队的句子发完。
   * @returns {Promise<{firstAudioMs:number|null, spoken:string, jobs:number, failed:Error|null}>}
   */
  async function flush() {
    for (const s of splitter.flush()) enqueue(s);
    // 循环到 cursor 追上 jobs：push 与 drain 之间有微任务竞争，
    // 只 await 一次 kick 可能在新句子入队前就返回了。
    let guard = 0;
    while ((cursor < jobs.length || loop) && !aborted() && guard++ < 1000) {
      await kick();
      if (cursor >= jobs.length && !loop) break;
    }
    stop();
    return {
      firstAudioMs,
      spoken: spoken.join(''),
      jobs: jobs.length,
      spokenCount: spoken.length,
      failed
    };
  }

  /** 立刻停（用户抢话 / 挂断）：后面的句子不再合成也不再发。 */
  function stop() {
    stopped = true;
  }

  return {
    push,
    flush,
    stop,
    get firstAudioMs() { return firstAudioMs; },
    get spoken() { return spoken.join(''); },
    get pending() { return splitter.pending; }
  };
}