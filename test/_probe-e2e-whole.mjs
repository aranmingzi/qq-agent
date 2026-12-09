// E2E：真跑一次「整首」翻唱，确认出来的成品是原曲全长而不是 45 秒。
//
// 这是对群里那个 bug 的终局验证：
//   旧行为 → 45 秒
//   新行为 → 原曲全长（牵丝戏 241 秒）
// 用 dry 模式（只出干声）省掉母带和质检，但时长完全一样。
import path from 'node:path';
import fs from 'node:fs';
import { ROOT } from '../src/config.js';
import { resolveCoverScope, describeCoverScope } from '../src/cover-scope.js';

const cands = [
  path.join(ROOT, 'songs', 'raw', '牵丝戏.m4a'),
  path.join(ROOT, 'songs', 'raw', '孤勇者 - 陈奕迅.m4a'),
];
const src = cands.find((p) => fs.existsSync(p));
if (!src) { console.log('跳过：找不到测试原曲'); process.exit(0); }

// 完全复刻群里那次调用：只说「完整版」，模型传 full:true
const spec = await resolveCoverScope({
  src,
  full: true,
  log: (m) => console.log('  ' + m),
});
console.log('规格 =', JSON.stringify(spec), '→', describeCoverScope(spec.scope, spec.dur));

if (spec.scope !== 'whole') {
  console.log('❌ 规格就不是整首，不用往下跑了');
  process.exit(1);
}

const { coverSong } = await import('../src/cover-song.js');
const t0 = Date.now();
const r = await coverSong({
  src,
  name: 'e2e-whole',
  dur: spec.dur,          // ← 整首的真实时长
  start: 0,
  dry: true,
  model: 'hutao',
  separator: 'htdemucs',
  log: (m) => console.log('   ', m),
});

console.log('\n=== 结果 ===');
console.log('原曲时长   :', spec.dur, '秒');
console.log('成品时长   :', r.seconds, '秒');
console.log('音色       :', r.voiceModel);
console.log('耗时       :', ((Date.now() - t0) / 1000).toFixed(0) + 's');

const ok = Math.abs(r.seconds - spec.dur) < 5;
console.log(ok
  ? `\n✅ 真的唱了整首（${r.seconds}s ≈ 原曲 ${spec.dur}s）`
  : `\n❌ 时长对不上：成品 ${r.seconds}s vs 原曲 ${spec.dur}s`);
process.exit(ok ? 0 : 1);
