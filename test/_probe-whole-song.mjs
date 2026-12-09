// 探针：把群里那条真实调用重放一遍，确认「完整版」真的会唱整首。
//
// 原始证据（sessions/mwf5xh4r-f0b1dc46.json）：
//   用户说「唱完整版」→ 模型调 sing_cover({"full":true,"name":"牵丝戏",...})
//   → 结果 45 秒。dur 是 planCoverScope 给的默认值。
// 这个探针直接喂同样的参数，看现在会拿到什么规格。
import path from 'node:path';
import fs from 'node:fs';
import { ROOT } from '../src/config.js';
import { planCoverScope, resolveCoverScope, describeCoverScope } from '../src/cover-scope.js';

console.log('=== 1. 纯决策（不需要原曲）===');
for (const [label, args] of [
  ['用户说「完整版」→ 模型只传 full', { full: true }],
  ['用户说「整首」→ 模型传 whole', { whole: true }],
  ['用户说「唱两句」→ dur=30', { dur: 30 }],
  ['用户没说', {}],
]) {
  const p = planCoverScope(args);
  console.log(`  ${label.padEnd(28)} ${JSON.stringify(p)}`);
}

console.log('\n=== 2. 真实原曲量全长 ===');
const cands = [
  path.join(ROOT, 'songs', 'raw', '牵丝戏.m4a'),
  path.join(ROOT, 'songs', 'raw', '牵丝戏.mp3'),
  path.join(ROOT, 'songs', 'raw', '孤勇者 - 陈奕迅.m4a'),
];
const src = cands.find((p) => fs.existsSync(p));
if (!src) {
  console.log('  跳过：找不到测试原曲');
  process.exit(0);
}
console.log('  原曲:', path.basename(src));

const s = await resolveCoverScope({
  src,
  full: true,          // ← 就是群里那个参数
  log: (m) => console.log('  ' + m),
});
console.log('  →', JSON.stringify(s));
console.log('  →', describeCoverScope(s.scope, s.dur));

const ok = s.scope === 'whole' && s.dur > 45;
console.log(ok ? '\n✅ 「完整版」现在会唱整首，不再只唱 45 秒' : '\n❌ 还是 45 秒');
process.exit(ok ? 0 : 1);
