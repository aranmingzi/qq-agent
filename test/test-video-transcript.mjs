// 视频转写自检：只测纯逻辑（切片的边界、幻觉清洗、跨片去重、语音密度、要不要补画面）。
//
// 为什么全是纯函数：这些规则都是"实测踩出来的经验"（见 src/video-transcript.js 注释），
// 一旦被谁手滑改坏，表现是"转写看着正常但悄悄丢了一段"，跑真视频也看不出来。
// 拿固定输入钉死边界，改坏了立刻红。
import {
  planChunks, cleanTranscript, dedupeAcrossChunks, speechCharsPerMinute,
  needsFramesFor, stitchTranscript, transcriptConfig
} from '../src/video-transcript.js';

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
};
const eq = (name, actual, expected) => {
  const a = JSON.stringify(actual); const e = JSON.stringify(expected);
  ok(name, a === e, `期望 ${e}，实际 ${a}`);
};
const section = (t) => console.log(`\n[转写] ${t}`);

// ── 切片的边界 ──────────────────────────────────────────────────────────
section('切片');
eq('136 秒 / 75 秒一片 → 2 片', planChunks(136, { chunkSec: 75 }).map((c) => [c.start, c.end]), [[0, 75], [75, 136]]);
eq('片号从 0 递增', planChunks(200, { chunkSec: 75 }).map((c) => c.index), [0, 1, 2]);
eq('正好整除不留空片', planChunks(150, { chunkSec: 75 }).map((c) => [c.start, c.end]), [[0, 75], [75, 150]]);
eq('时长为 0 → 不切片（不猜）', planChunks(0), []);
eq('时长负数 → 不切片', planChunks(-5), []);
eq('片数上限硬约束', planChunks(10000, { chunkSec: 75, maxChunks: 3 }).length, 3);
eq('单次上限内不越界', planChunks(10000, { chunkSec: 75, maxChunks: 3 }).at(-1).end, 225);
// 尾片不足 8 秒并进前一片：158 秒切 75+75+8 → 第三片正好 8 秒，保留
eq('尾片 8 秒 → 保留', planChunks(158, { chunkSec: 75 }).map((c) => [c.start, c.end]), [[0, 75], [75, 150], [150, 158]]);
// 155 秒 → 75+75+5，尾片 5 秒太短 → 并进前一片变成 [75,155]
eq('尾片 5 秒 → 并进前一片', planChunks(155, { chunkSec: 75 }).map((c) => [c.start, c.end]), [[0, 75], [75, 155]]);
eq('单片视频不动尾巴逻辑', planChunks(60, { chunkSec: 75 }).map((c) => [c.start, c.end]), [[0, 60]]);

// ── 幻觉清洗（四类都是实测出现的）────────────────────────────────────────
section('幻觉清洗');
eq('正常文本原样通过', cleanTranscript('今天讲三个技巧，第一个是选材。').text, '今天讲三个技巧，第一个是选材。');
eq('整段只有问号 → 丢弃', cleanTranscript('？？？？？？？？').text, '');
eq('整段只有标点 → 丢弃', cleanTranscript('。。。，、！').text, '');
eq('空白 → 丢弃', cleanTranscript('   \n\t ').text, '');
// 尾部失控：实测 200 个连续"？"
{
  const r = cleanTranscript('这是正文内容，讲得很清楚。' + '？'.repeat(60));
  ok('尾部 60 个问号被砍掉', r.text === '这是正文内容，讲得很清楚。', r.text);
  ok('砍掉时留痕', r.dropped.includes('尾部标点失控'), JSON.stringify(r.dropped));
}
// 单字卡带：正常梗"哈哈哈"要留，>8 个是卡带
eq('6 个「哈」保留（正常笑）', cleanTranscript('哈哈哈哈哈哈然后呢').text, '哈哈哈哈哈哈然后呢');
eq('20 个「哈」收敛成 1 个', cleanTranscript('哈'.repeat(20) + '然后呢').text, '哈然后呢');
// 短句连排：模型注意力回卷
eq('短句连排 3 次只留一次', cleanTranscript('我们开始吧我们开始吧我们开始吧然后呢').text, '我们开始吧然后呢');
// 末尾悬空半句
eq('末尾逗号砍掉', cleanTranscript('这句话没说完，').text, '这句话没说完');
eq('末尾顿号砍掉', cleanTranscript('这句话没说完、').text, '这句话没说完');
// 清洗不该误伤正常内容
eq('「？！」这种正常双标点保留', cleanTranscript('真的假的？！').text, '真的假的？！');
eq('英文问号不被当成中文的问号串', cleanTranscript('真的吗??').text, '真的吗??');

// ── 跨片去重 ────────────────────────────────────────────────────────────
section('跨片去重');
{
  const segs = [
    { index: 0, start: 0, end: 75, text: '前面讲了选材的重要性，' },
    { index: 1, start: 75, end: 136, text: '选材的重要性，然后我们说火候。' }
  ];
  const out = dedupeAcrossChunks(segs);
  ok('片头重叠被切掉', out[1].text === '然后我们说火候。', out[1].text);
  ok('片数没被凭空增加', out.length === 2, String(out.length));
}
{
  const segs = [
    { index: 0, start: 0, end: 75, text: '第一段内容' },
    { index: 1, start: 75, end: 136, text: '第一段内容' }
  ];
  ok('整片重复 → 只留一段', dedupeAcrossChunks(segs).length === 1);
}
eq('空数组不出错', dedupeAcrossChunks([]), []);
{
  const one = [{ index: 0, start: 0, end: 60, text: '只有一段' }];
  eq('单段原样返回', dedupeAcrossChunks(one).map((s) => s.text), ['只有一段']);
}

// ── 语音密度 ────────────────────────────────────────────────────────────
section('语音密度');
ok('141 字 / 136 秒 ≈ 62 字每分', Math.round(speechCharsPerMinute('字'.repeat(141), 136)) === 62);
eq('0 时长不出 NaN', speechCharsPerMinute('一些字', 0), 0);
eq('空文本是 0', speechCharsPerMinute('', 100), 0);
// 标点不算字：实测 ASR 带大量标点，按字符数算会高估密度
eq('纯标点不计入字数', speechCharsPerMinute('，。！？、……——', 60), 0);
eq('中英混排只数文字', speechCharsPerMinute('abc 中文，！', 60), 5);

// ── 要不要补画面 ────────────────────────────────────────────────────────
section('要不要补关键帧');
{
  // 讲解类：语音密集 → 不用看画面
  const judge = needsFramesFor({ text: '字'.repeat(300), duration: 60, cfg: transcriptConfig({}) });
  ok('口播视频不补画面', judge.need === false, judge.reason);
  ok('口播视频给出密度', judge.density > 15, String(judge.density));
}
{
  // MV / 手工 / 游戏：几乎没人声 → 必须看画面
  const judge = needsFramesFor({ text: '啊', duration: 180, cfg: transcriptConfig({}) });
  ok('无人声视频要补画面', judge.need === true, judge.reason);
  ok('原因说清是画面型', /画面/.test(judge.reason), judge.reason);
}
{
  // 阈值可配：把门槛调到 0，永远判定"不用看画面"
  const judge = needsFramesFor({ text: '', duration: 300, cfg: transcriptConfig({ transcript: { minSpeechCharsPerMin: 0 } }) });
  ok('阈值调 0 后不再补画面', judge.need === false, judge.reason);
}

// ── 时间轴拼接 ──────────────────────────────────────────────────────────
section('时间轴');
eq('分:秒格式', stitchTranscript([{ start: 0, text: '开头' }, { start: 75, text: '中间' }]), '[0:00] 开头\n[1:15] 中间');
eq('超过一小时用 时:分:秒', stitchTranscript([{ start: 3725, text: '后面' }]), '[1:02:05] 后面');
eq('关掉时间轴只剩文字', stitchTranscript([{ start: 0, text: '甲' }, { start: 10, text: '乙' }], { withTimeline: false }), '甲 乙');
eq('空片段返回空串', stitchTranscript([]), '');

// ── 配置归一化 ──────────────────────────────────────────────────────────
section('配置');
{
  const c = transcriptConfig({ transcript: { chunkSec: 9999, concurrency: 99, maxChunks: 999, minSpeechCharsPerMin: -5 } });
  ok('chunkSec 上界 300', c.chunkSec === 300, String(c.chunkSec));
  ok('concurrency 上界 6', c.concurrency === 6, String(c.concurrency));
  ok('maxChunks 上界 80', c.maxChunks === 80, String(c.maxChunks));
  ok('密度阈值下界 0', c.minSpeechCharsPerMin === 0, String(c.minSpeechCharsPerMin));
}
{
  const c = transcriptConfig({ transcript: { chunkSec: 'abc', concurrency: null } });
  ok('脏值回落到默认 75 秒', c.chunkSec === 75, String(c.chunkSec));
  ok('脏值回落到默认 3 路', c.concurrency === 3, String(c.concurrency));
}
{
  // 两种传法都要认：videoConfig() 的结果 / 整份 config
  const a = transcriptConfig({ transcript: { chunkSec: 60 } });
  const b = transcriptConfig({ video: { transcript: { chunkSec: 60 } } });
  ok('直接给 video 段可用', a.chunkSec === 60, String(a.chunkSec));
  ok('给整份 config 也可用', b.chunkSec === 60, String(b.chunkSec));
  ok('什么都不给用默认值', transcriptConfig().chunkSec === 75);
}
eq('enabled:false 认得出', transcriptConfig({ transcript: { enabled: false } }).enabled, false);
eq('keepAudio 只认 true', transcriptConfig({ transcript: { keepAudio: 'yes' } }).keepAudio, false);

// ── ASR 兜底选择（transcribeSpeechWithFallback 的路径选择逻辑）──────────
// 这里的判据来自实测：主路挂了、兜底配了 → 必须换路走；两家都挂 → 错误信息要同时
// 带上两家的原因（排障时才知道是 dashscope 挂了还是 siliconflow 挂了）。
section('ASR 兜底选择');
{
  // mock fetch：主路（dashscope）401，兜底（siliconflow）成功
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('dashscope')) {
      return { ok: false, status: 401, json: async () => ({ error: { message: 'InvalidApiKey' } }) };
    }
    return { ok: true, status: 200, json: async () => ({ text: '兜底转写出来的文字' }) };
  };
  try {
    const { getConfig } = await import('../src/config.js');
    const c = getConfig();
    c.audio = c.audio || {}; c.audio.asr = c.audio.asr || {};
    c.audio.asr.fallback = { baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'sk-test', model: 'FunAudioLLM/SenseVoiceSmall' };
    const { transcribeSpeechWithFallback } = await import('../src/qwen-audio.js');
    const r = await transcribeSpeechWithFallback({ buffer: Buffer.from('x'), format: 'mp3' });
    ok('主路失败配了兜底 → 走兜底', r.via === 'fallback', `via=${r.via}`);
    ok('兜底返回的文字拿得到', r.text === '兜底转写出来的文字', r.text);
    ok('调用顺序：先主路后兜底', calls.length === 2 && calls[0].includes('dashscope') && calls[1].includes('siliconflow'), calls.join(' | '));
  } catch (e) {
    ok('主路失败配了兜底 → 走兜底', false, String(e?.message || e).slice(0, 80));
  } finally {
    globalThis.fetch = realFetch;
  }
}
{
  // 两家都失败 → 合并错误，两边原因都在
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ message: 'server exploded' }) });
  try {
    const { getConfig } = await import('../src/config.js');
    const c = getConfig();
    c.audio = c.audio || {}; c.audio.asr = c.audio.asr || {};
    c.audio.asr.fallback = { baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'sk-test', model: 'SenseVoiceSmall' };
    const { transcribeSpeechWithFallback } = await import('../src/qwen-audio.js');
    await transcribeSpeechWithFallback({ buffer: Buffer.from('x'), format: 'mp3' });
    ok('两家都失败要抛错', false, '竟然成功了');
  } catch (e) {
    const msg = String(e?.message || e);
    ok('两家都失败要抛错', /主路：/.test(msg) && /兜底：/.test(msg), msg.slice(0, 100));
    ok('两边的原因都带上了', /server exploded/.test(msg), msg.slice(0, 100));
  } finally {
    globalThis.fetch = realFetch;
  }
}
{
  // 没配兜底 key → 主路失败原样抛，不走兜底路径
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'bad key' } }) });
  try {
    const { getConfig } = await import('../src/config.js');
    const c = getConfig();
    c.audio = c.audio || {}; c.audio.asr = c.audio.asr || {};
    c.audio.asr.fallback = { baseUrl: 'https://api.siliconflow.cn/v1', apiKey: '', model: 'SenseVoiceSmall' };
    const { transcribeSpeechWithFallback } = await import('../src/qwen-audio.js');
    await transcribeSpeechWithFallback({ buffer: Buffer.from('x'), format: 'mp3' });
    ok('没配兜底 key 主路失败原样抛', false, '竟然成功了');
  } catch (e) {
    const msg = String(e?.message || e);
    ok('没配兜底 key 主路失败原样抛', /语音识别失败/.test(msg) && !/兜底：/.test(msg), msg.slice(0, 100));
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log(`\n[转写] 结果 ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
