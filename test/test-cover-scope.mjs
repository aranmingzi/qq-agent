// 翻唱规格（短版语音条 / 整首文件）的自测。
//
// 这里守的是「听感」而不是「能不能跑」：
//   · 默认 60 秒 → 正好一条语音条发完（以前默认 45、上限按 55 算，60 秒会被切成 55+5）；
//   · 说「整首 / 完整版」却没地方表达 → 模型只能猜一个 dur，猜 60 就是只唱一句；
//   · 模型漏传 whole 时，群友原话里的「完整版/整首」也要能顶上去；
//   · 整首量不出来时长 → 不能因为 ffprobe 失败就整单失败，要有兜底。
import assert from 'node:assert';
import {
  planCoverScope, resolveCoverScope, describeCoverScope, askedWhole,
  SHORT_SEC, WHOLE_MAX_SEC, WHOLE_FALLBACK_SEC, MIN_SEC,
} from '../src/cover-scope.js';

let pass = 0;
function ok(name, fn) { fn(); pass += 1; console.log('  ✓', name); }
const aok = async (name, fn) => { await fn(); pass += 1; console.log('  ✓', name); };

// ── 1. 同步决策 ──────────────────────────────────────────────
ok('什么都没说 → 短版 60 秒，不强制文件', () => {
  const p = planCoverScope({});
  assert.equal(p.scope, 'short');
  assert.equal(p.dur, SHORT_SEC);
  assert.equal(SHORT_SEC, 60, '默认 60 秒：正好一条语音条装得下');
  assert.equal(p.full, undefined, 'full 不传就保持 undefined，让 deliverSing 自己按秒数判');
});

ok('dur=30 → 短版', () => {
  const p = planCoverScope({ dur: 30 });
  assert.equal(p.scope, 'short');
  assert.equal(p.dur, 30);
});

ok('dur=60 → short（默认值正好一条语音条，不该被判成要切段）', () => {
  const p = planCoverScope({ dur: 60 });
  assert.equal(p.scope, 'short');
  assert.equal(p.dur, 60);
});

ok('dur=90 → clip（超过语音条上限，要分段）', () => {
  const p = planCoverScope({ dur: 90 });
  assert.equal(p.scope, 'clip');
  assert.equal(p.dur, 90);
});

ok('dur=61 → clip（刚过上限一点也算分段）', () => {
  assert.equal(planCoverScope({ dur: 61 }).scope, 'clip');
});

ok('dur 是字符串数字也认', () => {
  assert.equal(planCoverScope({ dur: '45' }).dur, 45);
});

ok('dur=0 / 负 / NaN / 乱码 → 回落到短版', () => {
  for (const bad of [0, -5, NaN, 'abc', undefined, null]) {
    const p = planCoverScope({ dur: bad });
    assert.equal(p.scope, 'short', `dur=${String(bad)} 应回落短版`);
    assert.equal(p.dur, SHORT_SEC);
  }
});

ok('dur 超长被夹到 8 分钟上限', () => {
  assert.equal(planCoverScope({ dur: 9999 }).dur, WHOLE_MAX_SEC);
  assert.equal(planCoverScope({ dur: 3 }).dur, MIN_SEC, '太短夹到 10 秒，避免空转');
});

ok('whole=true → 整首，强制发文件', () => {
  const p = planCoverScope({ whole: true });
  assert.equal(p.scope, 'whole');
  assert.equal(p.full, true);
  assert.equal(p.dur, 0, 'dur=0 表示还没量，交给 resolveCoverScope');
});

ok('whole=true 且同时给了 dur → 仍然整首（whole 优先）', () => {
  const p = planCoverScope({ whole: true, dur: 45 });
  assert.equal(p.scope, 'whole');
  assert.equal(p.full, true);
});

ok('full=false 透传（明确不要文件）', () => {
  assert.equal(planCoverScope({ dur: 30, full: false }).full, false);
  assert.equal(planCoverScope({ dur: 30, full: true }).full, true);
});

// ── 2. 异步决策（整首量原曲时长）────────────────────────────
const probeOf = (duration, ok2 = true) => async () => (
  ok2 ? { ok: true, duration } : { ok: false, error: 'ffprobe 挂了' }
);

await aok('整首：量到 270 秒就用 270', async () => {
  const s = await resolveCoverScope({ src: 'a.m4a', whole: true, probe: probeOf(270) });
  assert.equal(s.scope, 'whole');
  assert.equal(s.dur, 270);
  assert.equal(s.full, true);
  assert.equal(s.source, 'ffprobe');
});

await aok('整首：量到的秒数取整并夹上限', async () => {
  assert.equal((await resolveCoverScope({ src: 'a.m4a', whole: true, probe: probeOf(269.6) })).dur, 270);
  assert.equal((await resolveCoverScope({ src: 'a.m4a', whole: true, probe: probeOf(7200) })).dur, WHOLE_MAX_SEC);
});

await aok('整首：ffprobe 失败 → 240 秒兜底，不抛错', async () => {
  const s = await resolveCoverScope({ src: 'a.m4a', whole: true, probe: probeOf(0, false) });
  assert.equal(s.scope, 'whole');
  assert.equal(s.dur, WHOLE_FALLBACK_SEC);
  assert.equal(s.source, 'fallback');
});

await aok('整首：probe 自己抛异常也不炸', async () => {
  const boom = async () => { throw new Error('boom'); };
  const s = await resolveCoverScope({ src: 'a.m4a', whole: true, probe: boom });
  assert.equal(s.dur, WHOLE_FALLBACK_SEC);
  assert.equal(s.full, true);
});

await aok('整首：没有 src 就不去量，直接兜底', async () => {
  let called = false;
  const spy = async () => { called = true; return { ok: true, duration: 200 }; };
  const s = await resolveCoverScope({ src: '', whole: true, probe: spy });
  assert.equal(called, false);
  assert.equal(s.dur, WHOLE_FALLBACK_SEC);
});

await aok('非整首时完全不碰 ffprobe（省一次 IO）', async () => {
  let called = false;
  const spy = async () => { called = true; return { ok: true, duration: 200 }; };
  const s = await resolveCoverScope({ src: 'a.m4a', dur: 45, probe: spy });
  assert.equal(called, false);
  assert.equal(s.dur, 45);
});

// ── 3. 「完整版」必须等于「整首」────────────────────────────
// 2026-11-14 群里实测：用户说「唱完整版」，模型传了 {"full":true}（没传 whole、没传 dur），
// 旧逻辑只把 full 当"用什么形式发"，时长照旧 45 秒 —— 于是"完整版"= 45 秒的文件。
// full 这个词本身既可能指"完整"也可能指"文件"，光看字面区分不了，
// 所以规则定成：**没给 dur 的 full=true 就是整首**；给了 dur 就尊重 dur。
ok('full=true 且没给 dur → 整首（这是群里那个 bug）', () => {
  const p = planCoverScope({ full: true });
  assert.equal(p.scope, 'whole', "只传 full 必须被理解成整首，否则「完整版」只有 45 秒");
  assert.equal(p.dur, 0, '整首的 dur 留给 resolveCoverScope 去量');
  assert.equal(p.full, true);
});

ok('full=true 且给了 dur → 尊重 dur（不回退成整首）', () => {
  const p = planCoverScope({ full: true, dur: 300 });
  assert.equal(p.scope, 'clip');
  assert.equal(p.dur, 300);
});

ok('full=true + dur=45 → 还是 45 秒（他说的是「发我 45 秒的文件」）', () => {
  const p = planCoverScope({ full: true, dur: 45 });
  assert.equal(p.scope, 'short');
  assert.equal(p.dur, 45);
});

ok('full=true + dur=60 → 短版 60 秒（默认值 + 要文件）', () => {
  const p = planCoverScope({ full: true, dur: 60 });
  assert.equal(p.scope, 'short');
  assert.equal(p.dur, 60);
  assert.equal(p.full, true);
});

await aok('resolveCoverScope 吃 full 时也真的去量全长', async () => {
  let called = false;
  const spy = async () => { called = true; return { ok: true, duration: 213 }; };
  const s = await resolveCoverScope({ src: 'a.m4a', full: true, probe: spy });
  assert.equal(called, true, '整首就必须量原曲时长，不能默认 45');
  assert.equal(s.scope, 'whole');
  assert.equal(s.dur, 213);
  assert.equal(s.full, true);
});

// ── 3.5 「说完整版」= 整首（模型漏传 whole 时的兜底）───────
// 2026-11-19：默认改成 60 秒后，群里「唱个完整版」如果模型还是只传 full，
// 听到的就是「我说完整版，她只唱了 60 秒」。所以原话必须能自己顶上去。
ok('askedWhole：整首/完整版/全曲 都算整首', () => {
  for (const t of ['唱个完整版', '来整首', '全曲来一遍', '唱完整首', '从头到尾唱一遍', '别只唱一段', '整首歌']) {
    assert.equal(askedWhole(t), true, `${t} 应该被认成整首`);
  }
});

ok('askedWhole：短版说法不被误伤', () => {
  for (const t of ['唱两句', '来一小段', '发条语音', '唱个歌', '短一点的', '']) {
    assert.equal(askedWhole(t), false, `${t} 不是整首`);
  }
});

ok('askedWhole：否定式先挡（不用整首 = 他只要一小段）', () => {
  for (const t of ['不用整首', '不要完整版', '别唱全曲了', '没必要从头到尾', '这段听着不完整']) {
    assert.equal(askedWhole(t), false, `${t} 是否定，不能当整首`);
  }
});

await aok('resolveCoverScope：原话说「完整版」→ 就算没传 whole 也去量全长', async () => {
  let called = false;
  const spy = async () => { called = true; return { ok: true, duration: 240 }; };
  const s = await resolveCoverScope({ src: 'a.m4a', text: '胡桃唱个完整版', probe: spy });
  assert.equal(called, true, '「完整版」必须触发起量原曲时长');
  assert.equal(s.scope, 'whole');
  assert.equal(s.dur, 240);
  assert.equal(s.full, true);
});

await aok('resolveCoverScope：原话说「唱两句」→ 不量全长，走短版 60 秒', async () => {
  let called = false;
  const spy = async () => { called = true; return { ok: true, duration: 240 }; };
  const s = await resolveCoverScope({ src: 'a.m4a', text: '唱两句听听', probe: spy });
  assert.equal(called, false);
  assert.equal(s.scope, 'short');
  assert.equal(s.dur, SHORT_SEC);
});

// ── 4. 人话描述（会进日志和 note）────────────────────────────
ok('describeCoverScope 三种形态', () => {
  assert.match(describeCoverScope('short', 60), /短版.*60 秒.*语音条/);
  assert.match(describeCoverScope('short', 45), /短版.*45 秒.*语音条/);
  assert.match(describeCoverScope('whole', 270), /整首.*270 秒.*文件/);
  assert.match(describeCoverScope('clip', 90), /90 秒/);
});

console.log(`\n[cover-scope] 结果 ${pass} 通过 / 0 失败`);