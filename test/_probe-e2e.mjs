// 端到端：watchVideo 全链路（抓材料 → 转写 → 判断要不要补画面 → 总结）。
// 目的不是"跑通"，是看总结**像不像人说的**、有没有编、有没有抓重点。
import { watchVideo, videoSupportSummary } from '../src/video-intel.js';

const targets = process.argv.slice(2);
const urls = targets.length ? targets : ['BV1q8x56uEDU'];

console.log('能力说明：', videoSupportSummary());
console.log('');

for (const url of urls) {
  const t0 = Date.now();
  console.log('='.repeat(70));
  console.log('URL:', url);
  const r = await watchVideo(url, { log: (m) => console.log('  [log]', m) });
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n耗时 ${sec}s  ok=${r.ok}`);
  if (r.intel) {
    console.log('标题:', r.intel.title);
    console.log('时长:', r.intel.duration, '秒');
    console.log('材料:', (r.intel.materials || []).join('、'));
    console.log('缺:', (r.intel.missing || []).join('、'));
    console.log('转写:', r.intel.transcript?.ok
      ? `${r.intel.transcript.text.length} 字 / ${r.intel.transcript.chunks} 段 / 密度 ${r.intel.transcript.density?.toFixed?.(1)} 字每分`
      : `失败(${r.intel.transcript?.error || '未尝试'})`);
    console.log('画面:', r.intel.frames?.text ? `有描述 ${r.intel.frames.text.length} 字${r.intel.frames.autoReason ? '（自动补：' + r.intel.frames.autoReason + '）' : ''}` : '无');
  }
  console.log('\n--- 总结 ---');
  console.log(r.text || '(空)');
  console.log('');
  if (r.error) console.log('error:', r.error);
}
