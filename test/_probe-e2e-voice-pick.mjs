// E2E 探针：验证「显式指定 hu'bao → 真的用胡桃唱」，而且回执/报告里报的是 hu'tao。
//
// 为什么必须真跑一遍：这次的 bug 全是"配置串起来才出错"的类型 ——
// 单测只能守住写法，守不住"参数一路传到底"。
// 用 dry（只出干声）跑 12 秒，省掉混音母带和质检，2 分钟内能出结果。
import path from 'node:path';
import fs from 'node:fs';
import { ROOT } from '../src/config.js';

const SONG = path.join(ROOT, 'songs', 'raw', '我的悲伤是token做的.mp3');
if (!fs.existsSync(SONG)) {
  console.log('跳过：找不到测试原曲', SONG);
  process.exit(0);
}

const { coverSong } = await import('../src/cover-song.js');
const { svcConfig } = await import('../src/svc-voice.js');

console.log('配置里的唱歌音色 =', svcConfig().voiceModel);
console.log('这次显式要求   = hutao');
console.log('原曲 =', path.basename(SONG));

const t0 = Date.now();
try {
  const r = await coverSong({
    src: SONG,
    name: 'e2e-voice-pick',
    dur: 12,
    start: 0,
    dry: true,
    model: 'hutao',            // ★ 显式点胡桃
    separator: 'htdemucs',
    log: (m) => console.log('   ', m),
  });
  console.log('\n=== 结果 ===');
  console.log('实际用的音色 :', r.voiceModel);
  console.log('实际引擎     :', r.voiceMode);
  console.log('换声成功     :', r.voiceSwapped);
  console.log('报告 engine  :', r.report?.rvc?.engine);
  console.log('报告 model   :', r.report?.rvc?.model);
  console.log('耗时         :', ((Date.now() - t0) / 1000).toFixed(0) + 's');

  const ok = r.voiceModel === 'hutao' && String(r.report?.rvc?.engine || '').includes('hutao');
  console.log(ok ? '\n✅ 选胡桃 → 真的是胡桃在唱' : '\n❌ 还是没按选择走');
  process.exit(ok ? 0 : 1);
} catch (e) {
  console.log('\n跑失败（可能引擎没起）：', e?.message || e);
  process.exit(2);
}
