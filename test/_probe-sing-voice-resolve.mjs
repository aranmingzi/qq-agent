// 探针：验证「选谁唱谁」的解析逻辑（不跑 GPU、不碰引擎）。
//
// 复现群里那个 bug 的最小场景：
//   配置 audio.svc.voiceModel = 'robin'（知更鸟）
//   调用方显式要求 hutao（胡桃）
//   老代码 → 唱出来是 robin（因为解析时把 'hutao' 当成"没点名"）
//   新代码 → 必须真的用 hutao
import { setRuntimeConfig, getConfig } from '../src/config.js';

const base = JSON.parse(JSON.stringify(getConfig()));
base.audio = base.audio || {};
base.audio.svc = { ...base.audio.svc, voiceModel: 'robin', coverEngine: 'rvc' };
setRuntimeConfig(base);

const { svcConfig } = await import('../src/svc-voice.js');
const { rvcModelForVoice } = await import('../src/rvc-voice.js');

console.log('配置里的唱歌音色 =', svcConfig().voiceModel);

// ── 新解析规则（与 cover-song.js 内联的那段完全一致）──
function resolve(model, svcModel) {
  const wantedRaw = String(model ?? '').trim();
  const cfgRaw = String(svcModel || '').trim();
  return rvcModelForVoice(wantedRaw || cfgRaw) || (wantedRaw || cfgRaw || 'hutao');
}

const cases = [
  ['hutao', 'robin', 'hutao', '显式要胡桃，配置是知更鸟'],
  ['robin', 'hutao', 'robin', '显式要知更鸟，配置是胡桃'],
  ['', 'robin', 'robin', '不传 → 跟随配置'],
  [undefined, 'robin', 'robin', 'undefined → 跟随配置'],
  [null, 'robin', 'robin', 'null → 跟随配置'],
  ['', '', 'hutao', '两侧都空 → 兜底胡桃'],
  ['liuying', '', 'firefly', 'liuying 要映射成 firefly.pth'],
  ['胡桃', '', 'hutao', '中文名也认'],
];

let bad = 0;
for (const [model, cfg, want, desc] of cases) {
  const got = resolve(model, cfg);
  const ok = got === want;
  if (!ok) bad += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${desc}：传 ${JSON.stringify(model)} + 配置 ${JSON.stringify(cfg)} → ${got}${ok ? '' : ` （期望 ${want}）`}`);
}
console.log(bad === 0 ? '\n全部通过：选谁就唱谁' : `\n${bad} 条不符合预期`);
process.exit(bad === 0 ? 0 : 1);
