// 后处理旋钮 → route_a 参数的分档规则。
// 背景：2026-11-16「胡桃唱得难听」——配置里 coverEngine 早已是 seedvc，
// 但 route_a 的默认 0.68/3.0/8.0 是给 RVC vocoder 调的，零样本换声的产物
// 照旧吃这副药：de_electro 把 rms 砍 7.7dB、hf_splice 把 8k 以上从 14% 拉到 34%。
// 这组测试锁住「Seed-VC 不吃 RVC 的药、RVC 路线一点不改」这条契约。
import assert from 'node:assert/strict';
import { postProcessArgs } from '../src/cover-song.js';
import { normalizeSeparator, isRoformerSeparator } from '../src/svc-voice.js';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.log('  ✗ ' + name); throw e; }
}
const nul = { deElectro: null, hfAir: null, toneMaxDb: null, deBright: null, deScoop: null };
const pairs = (arr) => {
  const o = {};
  for (let i = 0; i < arr.length; i++) {
    const k = arr[i];
    if (!k.startsWith('--')) continue;
    const v = arr[i + 1];
    if (v === undefined || v.startsWith('--')) o[k] = true;
    else { o[k] = v; i++; }
  }
  return o;
};

console.log('[1] Seed-VC 默认：只做去亮薄 + 中频回调 + 音色校正');
ok('关掉 de-electro 与高频嫁接', () => {
  const a = pairs(postProcessArgs(nul, true));
  assert.equal(a['--no-de-electro'], true);
  assert.equal(a['--no-hf'], true);
  assert.equal(a['--de-electro'], undefined);
  assert.equal(a['--hf-air'], undefined);
});
ok('de-bright 10（实测甜点，16 会闷）', () => {
  assert.equal(pairs(postProcessArgs(nul, true))['--de-bright'], '10');
});
ok('de-scoop 8（1.5k 削 8dB，2.5k 跟着削一半）', () => {
  assert.equal(pairs(postProcessArgs(nul, true))['--de-scoop'], '8');
});
ok('tone 8 两侧一致', () => {
  assert.equal(pairs(postProcessArgs(nul, true))['--tone-max-db'], '8');
});

// 2026-11-18 起 RVC 档也全关：0.68 / +3.0 / 8.0 那套是配旧 hutao.pth
// （32k 权重套 48k 外壳、只训 8 epoch、4k 以上全塌）调的。换重训的 hutao_rvc2
// （30 epoch、32k、高频到位）之后同一段红昭愿消融（_probe\p1-e2e\）：
//   裸输出 3-6k 相对源 1.65×  → 8/9 通过
//   ＋de_electro 0.68         → 3-6k 3.67× → 7/9（刺）
// 所以现在 RVC 只保留音色校正的可选项，三个老旋钮默认全关。
console.log('[2] RVC 路线：老旋钮默认全关（de_electro 0.68 / hf 3 / tone 8 是给旧权重的）');
ok('默认 de-electro 关、hf 关、tone 关', () => {
  const a = pairs(postProcessArgs(nul, false));
  assert.equal(a['--no-de-electro'], true);
  assert.equal(a['--no-hf'], true);
  assert.equal(a['--no-tone'], true);
  assert.equal(a['--de-electro'], undefined);
  assert.equal(a['--hf-air'], undefined);
  assert.equal(a['--tone-max-db'], undefined);
});
ok('想回旧行为就显式传 0.68 / 3 / 8', () => {
  const a = pairs(postProcessArgs({ deElectro: 0.68, hfAir: 3, toneMaxDb: 8 }, false));
  assert.equal(a['--de-electro'], '0.68');
  assert.equal(a['--hf-air'], '3');
  assert.equal(a['--tone-max-db'], '8');
});
ok('不给 de-bright / de-scoop（RVC 有谐波结构，不需要这两刀）', () => {
  const a = pairs(postProcessArgs(nul, false));
  assert.equal(a['--de-bright'], undefined);
  assert.equal(a['--de-scoop'], undefined);
});

console.log('[3] 显式配置：0 与「不填」语义不同');
ok('deElectro:0 → --no-de-electro（不是跳过参数）', () => {
  const a = pairs(postProcessArgs({ ...nul, deElectro: 0 }, false));
  assert.equal(a['--no-de-electro'], true);
  assert.equal(a['--de-electro'], undefined);
});
ok('hfAir:0 → --hf-air 0（保留这一级，只是不加料）', () => {
  const a = pairs(postProcessArgs({ ...nul, hfAir: 0 }, true));
  assert.equal(a['--hf-air'], '0');
  assert.equal(a['--no-hf'], undefined);
});
ok('toneMaxDb:0 → --no-tone', () => {
  const a = pairs(postProcessArgs({ ...nul, toneMaxDb: 0 }, true));
  assert.equal(a['--no-tone'], true);
  assert.equal(a['--tone-max-db'], undefined);
});
ok('显式值优先于引擎默认', () => {
  const a = pairs(postProcessArgs({ deElectro: 0.4, hfAir: -6, toneMaxDb: 12, deBright: 14, deScoop: 12 }, true));
  assert.equal(a['--de-electro'], '0.4');
  assert.equal(a['--hf-air'], '-6');
  assert.equal(a['--tone-max-db'], '12');
  assert.equal(a['--de-bright'], '14');
  assert.equal(a['--de-scoop'], '12');
});

console.log('[4] 分离后端白名单（含 RoFormer GPU 后端）');
ok('roformer / roformer_deverb 合法且被识别为 RoFormer 后端', () => {
  assert.equal(normalizeSeparator('roformer'), 'roformer');
  assert.equal(normalizeSeparator('roformer_deverb'), 'roformer_deverb');
  assert.equal(isRoformerSeparator('roformer'), true);
  assert.equal(isRoformerSeparator('roformer_deverb'), true);
  assert.equal(isRoformerSeparator('htdemucs'), false);
  assert.equal(normalizeSeparator('unknown_sep'), 'htdemucs');
});

console.log(`\n[cover-post] 结果 ${pass} 通过 / 0 失败`);
