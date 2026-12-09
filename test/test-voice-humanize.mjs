// 人味层单测：只钉住"不会把发语音搞坏"的边界，以及"该补的气真的补上了"。
// 听感没法自动断言，但下面这些错了就会变成爆音/发不出声/静音，必须先钉死。
import { humanizeAudio, humanizeConfig, makeBreath, DEFAULT_HUMANIZE } from '../src/voice-humanize.js';
import { wrapWav, float32ToInt16 } from '../src/pcm.js';
import { readWavInfo, peakOfPcm16 } from '../src/voice-postchain.js';

let pass = 0;
let fail = 0;
function assert(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
}

const SR = 16000;
function tone(seconds, freq = 220, amp = 0.5) {
  const n = Math.round(SR * seconds);
  const s = new Float32Array(n);
  for (let i = 0; i < n; i += 1) s[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR);
  return wrapWav(float32ToInt16(s), { sampleRate: SR, channels: 1 });
}
const never = () => 0.99;
const always = () => 0.01;

console.log('── 配置 ──');
assert('没配 = 默认开', humanizeConfig(null).enabled === true);
assert('false 能关', humanizeConfig({ enabled: false }).enabled === false);
assert('字符串 off 能关', humanizeConfig({ enabled: 'off' }).enabled === false);
assert('概率被夹在 0~1', humanizeConfig({ breathProbability: 9 }).breathProbability === 1);
assert('坏值回落到默认', humanizeConfig({ leadMs: 'x' }).leadMs === DEFAULT_HUMANIZE.leadMs);

console.log('── 直通（不许把语音搞坏）──');
const src = tone(2);
assert('关掉时原样返回', humanizeAudio(src, { raw: { enabled: false } }).buffer === src);
assert('太短的原样返回', humanizeAudio(tone(0.2), { random: always }).processed === false);
assert('不是 wav 的原样返回', humanizeAudio(Buffer.from('not a wav at all, definitely longer than 44 bytes for sure'), { random: always }).processed === false);

console.log('── 正常处理 ──');
const out = humanizeAudio(src, { text: '今天好累啊，不想动了', random: always });
assert('处理成功', out.processed === true);
const info = readWavInfo(out.buffer);
assert('还是 16k 单声道', info.sampleRate === SR && info.channels === 1);
assert('样本格式还是 16bit', info.bits === 16);
assert('补了吸气', out.notes.some((n) => n.startsWith('吸气')));
assert('补了呼气', out.notes.some((n) => n.startsWith('呼气')));
assert('时长变长了（留白）', info.seconds > 2, `实际 ${info.seconds}s`);
assert('没有削波', peakOfPcm16(out.buffer) <= 0.98);

console.log('── 该不加的不加 ──');
const noBreath = humanizeAudio(tone(2), { text: '嗯…今天还行', random: always });
assert('开口是"嗯"就不再加吸气', !noBreath.notes.some((n) => n.startsWith('吸气')));
const noExhale = humanizeAudio(tone(2), { text: '算了，不说了…', random: always });
assert('句尾已经是拖音就不加呼气', !noExhale.notes.some((n) => n.startsWith('呼气')));
const noTex = humanizeAudio(tone(0.5), { text: '在呢', random: always });
assert('半秒的短句不呼吸', !noTex.notes.some((n) => /吸|呼/.test(n)));
assert('短句仍然做了淡入淡出', noTex.processed === true);

console.log('── 随机是逐条掷的 ──');
const quiet = humanizeAudio(tone(2), { text: '就是普通一句话', random: never });
assert('掷不中时不吸气', !quiet.notes.some((n) => n.startsWith('吸气')));
assert('掷不中时也不呼气', !quiet.notes.some((n) => n.startsWith('呼气')));

console.log('── 呼吸波形 ──');
let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const br = makeBreath({ sampleRate: SR, durationMs: 300, fromHz: 500, toHz: 1100, random: rnd });
let peak = 0;
for (let i = 0; i < br.length; i += 1) peak = Math.max(peak, Math.abs(br[i]));
assert('吸气峰值归一到 1', Math.abs(peak - 1) < 1e-3, String(peak));
assert('首尾是安静的（有包络）', Math.abs(br[0]) < 0.02 && Math.abs(br[br.length - 1]) < 0.05);

console.log(`\n结果：${pass} 通过 · ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);