import { watchVideo } from '../src/video-intel.js';
const url = process.argv[2];
const t0 = Date.now();
const r = await watchVideo(url, { log: () => {}, timeoutMs: 60000 });
console.log('ok=', r.ok, '耗时', ((Date.now()-t0)/1000).toFixed(1)+'s');
console.log('材料', r.materials, '| 缺', r.missing);
console.log('---');
console.log(r.text || r.error);
