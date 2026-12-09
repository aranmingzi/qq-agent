// 8 个音色逐个实测：gsvSpeak + listGsvVoices 可用性
import fs from 'node:fs';
import { GSV_VOICES, gsvSpeak, listGsvVoices, gsvHealth } from 'file:///C:/QQAgent/src/gpt-sovits.js';

const health = await gsvHealth();
console.log('health:', JSON.stringify(health));
const list = listGsvVoices();
for (const v of list) {
  console.log(`${v.key.padEnd(9)} ${v.name.padEnd(5)} avail=${v.available} ver=${v.version} emo=[${v.emotions.join('/')}]${v.missing.length ? ' missing=' + v.missing.join(',') : ''}`);
}

const TEXT = '你好呀，我是测试语音，今天天气真不错。';
const only = process.argv.slice(2);
for (const key of Object.keys(GSV_VOICES)) {
  if (only.length && !only.includes(key)) continue;
  const t0 = Date.now();
  try {
    const r = await gsvSpeak(TEXT, { voice: key });
    const out = `cache/vtest-${key}.wav`;
    fs.writeFileSync(out, r.buffer);
    console.log(`OK   ${key.padEnd(9)} ${r.seconds.toFixed(2)}s ${r.buffer.length}B cost=${Date.now() - t0}ms emo=${r.emotion || '-'} speed=${r.speed} -> ${out}`);
  } catch (e) {
    console.log(`FAIL ${key.padEnd(9)} cost=${Date.now() - t0}ms ${String(e?.message || e).slice(0, 200)}`);
  }
}
