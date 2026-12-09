// E2E 探针 2：不传 model 时应当跟随配置（现在配置是 hutao）。
// 与探针 1 互补：那个守"显式指定要生效"，这个守"不指定时别乱改默认"。
import path from 'node:path';
import fs from 'node:fs';
import { ROOT } from '../src/config.js';

const SONG = path.join(ROOT, 'songs', 'raw', '我的悲伤是token做的.mp3');
if (!fs.existsSync(SONG)) { console.log('跳过：找不到测试原曲'); process.exit(0); }

const { coverSong } = await import('../src/cover-song.js');
const { svcConfig } = await import('../src/svc-voice.js');

console.log('配置里的唱歌音色 =', svcConfig().voiceModel);
console.log('这次不传 model（应当跟随配置）');

const r = await coverSong({
  src: SONG, name: 'e2e-voice-default', dur: 8, start: 0, dry: true,
  separator: 'htdemucs',
  log: (m) => console.log('   ', m),
});

console.log('\n=== 结果 ===');
console.log('实际音色   :', r.voiceModel);
console.log('报告 engine:', r.report?.rvc?.engine);
const ok = r.voiceModel === (svcConfig().voiceModel || 'hutao');
console.log(ok ? '\n✅ 不传 model → 跟随配置' : '\n❌ 没跟随配置');
process.exit(ok ? 0 : 1);
