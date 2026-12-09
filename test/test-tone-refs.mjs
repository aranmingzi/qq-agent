// test-tone-refs.mjs 更新到 2026-11-10：白名单是按各音色**当前权重下的实机合成**重测的。
//   · 2026-11-09 版：sparkle/march7/liuying 情绪条全部不如新默认 → 空白名单；robin 5 条全留。
//   · 2026-11-10 版：流萤换 v4 LoRA 权重 + 包内参考音频，只有【开心】n=3 均值 +0.048 为正，
//     故 liuying 从 [] 改为 ['开心']（中立 −0.006、难过 −0.031、恐惧 −0.048 仍不开）。
// 逐条 margin 数据：_scratch/emo-retest-eval.txt（旧）、_scratch/v4emo3/（新，n=3）。
import assert from 'node:assert/strict';
import {
  GSV_VOICES, EMOTION_REF_ALLOWLIST, CHAT_REF_VOICE_OFF,
  toneRefMode, emotionRefAllowed, chatRefAllowed, pickRefPlan, resolveVoiceFiles,
} from '../src/gpt-sovits.js';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.log('  ✗ ' + name); throw e; }
}

console.log('[1] 白名单本身');
ok('8 个音色都在白名单里（新增音色漏写会走老行为，这里只钉现有的）', () => {
  for (const key of Object.keys(GSV_VOICES)) {
    assert.ok(Array.isArray(EMOTION_REF_ALLOWLIST[key]), `${key} 没有白名单`);
  }
});
ok('白名单里的情绪必须真的存在于该音色的 emotions 表', () => {
  for (const [key, list] of Object.entries(EMOTION_REF_ALLOWLIST)) {
    const emos = Object.keys(GSV_VOICES[key]?.emotions || {});
    for (const e of list) {
      assert.ok(emos.includes(e), `${key} 的白名单里有 ${e}，但 emotions 表没有`);
    }
  }
});
ok('新参考集下实测为负的音色是空白名单（全走默认）', () => {
  // sparkle/march7：official-refs 情绪条实测全部 < 新默认 → 空
  for (const k of ['sparkle', 'march7']) {
    assert.deepEqual(EMOTION_REF_ALLOWLIST[k], [], `${k} 应为空白名单`);
  }
});
ok('流萤 v4 仅放行实测 margin 非负四档（2026-12-08 撤回负 margin 的难过/恐惧）', () => {
  // 2026-11-12 ERes2NetV2 实测：开心 +0.0877 / 默认 +0.0436 / 中立 +0.0397，
  // 而难过 -0.0229、恐惧 -0.0294 均为负（换参考会拉偏本音）；
  // 2026-12-08 撤回难过/恐惧的换参考（保留其韵律参数），白名单收敛为四档。
  assert.deepEqual(EMOTION_REF_ALLOWLIST.liuying, ['中立', '开心', '生气', '吃惊']);
  for (const e of ['中立', '开心', '生气', '吃惊']) {
    assert.equal(emotionRefAllowed('liuying', e), true, `${e} 应放行`);
  }
  for (const e of ['难过', '恐惧', '厌恶']) {
    assert.equal(emotionRefAllowed('liuying', e), false, `${e} 应留在默认参考`);
  }
});

console.log('\n[2] emotionRefAllowed 三档口径');
ok('measured：只放行白名单里、且磁盘上真有这条参考的情绪', () => {
  // ★ 2026-11-20：hutao/nahida/ayaka 的白名单已对齐成 []。理由：2026-11-15 重装后
  //   gpt-sovits-models/<key>/official-refs/ 那批【中立】【难过】【吃惊】wav 全没了，
  //   磁盘上只剩一条【默认】（gsv-registry.json: refs=1、emotions=['默认']），
  //   旧断言里「只留中立/难过/吃惊」是在钉一批不存在的文件。
  assert.equal(emotionRefAllowed('hutao', '中立'), false);
  assert.equal(emotionRefAllowed('hutao', '难过'), false);
  assert.equal(emotionRefAllowed('hutao', '吃惊'), false);
  // 反过来验「有料才放」：robin 6 档参考都在磁盘上，白名单留了 margin 为正的 5 档，
  // 生气那条实测不如默认，必须继续被挡。
  assert.equal(emotionRefAllowed('robin', '中立'), true);
  assert.equal(emotionRefAllowed('robin', '恐惧'), true);
  assert.equal(emotionRefAllowed('robin', '生气'), false);
});
ok("all：回到老行为，命中就换", () => {
  const cfg = { toneRefMode: 'all' };
  assert.equal(emotionRefAllowed('hutao', '开心', cfg), true);
  assert.equal(emotionRefAllowed('nahida', '难过', cfg), true);
});
ok("off：全程默认参考", () => {
  const cfg = { toneRefMode: 'off' };
  assert.equal(emotionRefAllowed('hutao', '难过', cfg), false);
  assert.equal(emotionRefAllowed('sparkle', '恐惧', cfg), false);
});
ok('脏值 / 空配置一律落回 measured', () => {
  for (const raw of [undefined, null, '', 'MEASURED', '  all ', 'bogus', 0, {}]) {
    const mode = toneRefMode(typeof raw === 'object' && raw ? raw : { toneRefMode: raw });
    assert.ok(['measured', 'all', 'off'].includes(mode), `toneRefMode=${String(raw)} → ${mode}`);
  }
  assert.equal(toneRefMode({ toneRefMode: 'ALL' }), 'all');
  assert.equal(toneRefMode({ toneRefMode: ' Off ' }), 'off');
  assert.equal(toneRefMode({ toneRefMode: 'wat' }), 'measured');
});
ok('没写进白名单的音色按老行为放行（不替新角色做决定）', () => {
  // 用「表里压根没有的 key」验兜底分支本身（!Array.isArray → true）。
  // 原来拿 furina 当样本，2026-11-20 它已被显式列成 []（磁盘只有【默认】一条参考），
  // 这条断言就不能再借它表达「未列入」了。
  assert.equal(emotionRefAllowed('some_new_voice', '开心'), true);
  assert.equal(emotionRefAllowed('some_new_voice', '开心', { toneRefMode: 'measured' }), true);
});
ok('没有情绪时永远 false（别把空字符串当情绪）', () => {
  assert.equal(emotionRefAllowed('hutao', ''), false);
  assert.equal(emotionRefAllowed('hutao', null), false);
});

console.log('\n[3] chatRefAllowed');
ok('默认关掉的音色全在名单里，名单外的默认放行', () => {
  for (const k of CHAT_REF_VOICE_OFF) assert.equal(chatRefAllowed(k), false);
  // 名单外的角色（新加的音色 / 后来解禁的）按老行为放行，不替它做决定
  assert.equal(chatRefAllowed('furina'), true);
});
ok('2026-11-10 实测后只剩 hutao 吃聊天参考，其余七个全关', () => {
  // 判据：跳幅 g = 官方参考余弦 − chat 参考余弦（σ = 该角色 GT 簇 LOO sd）。
  // g > 1.5σ 就是能听出来的换人：liuying 1.6σ / robin 2.1σ / xiadie 3.5σ /
  // sparkle 3.8σ / march7 4.0σ / nahida 5.6σ / ayaka 6.8σ，只有 hutao 0.3σ。
  // 详见 docs/语音-chat参考决策-8角色-2026-11-10.md。
  // 锁名单本身是因为它由一次性实机配对测量决定 —— 改之前必须重测，不能顺手调。
  assert.equal(chatRefAllowed('hutao'), true);
  for (const k of ['liuying', 'robin', 'nahida', 'ayaka', 'sparkle', 'march7']) {
    assert.equal(chatRefAllowed(k), false, `${k} 实测 g > 1.5σ，该关`);
  }
});
ok('配置可覆盖成空数组 = 全开', () => {
  assert.equal(chatRefAllowed('nahida', { chatRefVoiceOff: [] }), true);
});
ok('大小写/空格脏值也能匹配', () => {
  assert.equal(chatRefAllowed('Nahida', { chatRefVoiceOff: [' nahida '] }), false);
  assert.equal(chatRefAllowed('', { chatRefVoiceOff: [] }), true);
});

console.log('\n[4] pickRefPlan：参考与聊天腔的两条独立判断');
ok('演情绪且白名单内 → 换参考，不吃聊天腔', () => {
  // 2026-11-20：原来用 hutao+难过。hutao 的【难过】参考在 11-15 重装后已不在磁盘上
  // （只剩【默认】），白名单也已对齐成 []，改用 robin 的【恐惧】（白名单内、文件在）。
  const p = pickRefPlan({ voice: 'robin', emo: '恐惧', emotions: GSV_VOICES.robin.emotions });
  assert.equal(p.useEmoRef, true);
  assert.equal(p.chatAllowed, false);
  assert.equal(p.emo, '恐惧');
});
ok('演情绪但被白名单挡掉 → 留在默认参考，**仍然**不吃聊天腔', () => {
  const p = pickRefPlan({ voice: 'march7', emo: '难过', emotions: GSV_VOICES.march7.emotions });
  assert.equal(p.useEmoRef, false);
  assert.equal(p.chatAllowed, false);
});
ok('不演情绪 → 用默认参考 + 允许聊天腔', () => {
  const p = pickRefPlan({ voice: 'hutao', emo: '', emotions: GSV_VOICES.hutao.emotions });
  assert.equal(p.useEmoRef, false);
  assert.equal(p.chatAllowed, true);
});
ok('不演情绪但该音色被关掉聊天腔 → 只走默认参考', () => {
  const p = pickRefPlan({ voice: 'ayaka', emo: '', emotions: GSV_VOICES.ayaka.emotions });
  assert.equal(p.useEmoRef, false);
  assert.equal(p.chatAllowed, false);
});
ok('情绪在这角色上不存在（如胡桃的恐惧）→ 当作没情绪', () => {
  const p = pickRefPlan({ voice: 'hutao', emo: '恐惧', emotions: GSV_VOICES.hutao.emotions });
  assert.equal(p.useEmoRef, false);
  assert.equal(p.chatAllowed, false, 'emo 非空说明有意图在演，不该转聊天腔');
});
ok('脏输入不抛', () => {
  for (const bad of [undefined, null, {}, { voice: null, emo: null, emotions: null, audio: 'x' }]) {
    const p = pickRefPlan(bad);
    assert.equal(typeof p.useEmoRef, 'boolean');
    assert.equal(typeof p.chatAllowed, 'boolean');
  }
});
ok("toneRefMode='all' 时白名单外的情绪也换参考（可一键回退老行为）", () => {
  // mode=all 绕过白名单，但仍要求该情绪在该音色的 emotions 表里真有条目
  // （没条目就没得换，这不是白名单的事）。robin 的【生气】被 measured 挡着，
  // all 下必须放出来 —— 用 hutao 测不出来，它的 emotions 里只有【默认】。
  const p = pickRefPlan({ voice: 'robin', emo: '生气', emotions: GSV_VOICES.robin.emotions, audio: { toneRefMode: 'all' } });
  assert.equal(p.useEmoRef, true);
});

console.log('\n[5] resolveVoiceFiles 的兜底参考必须落在磁盘上真实存在的那条');
ok('胡桃兜底拿到 reference_audios 里的【默认】，不是已消失的 official-refs', () => {
  // 2026-11-15 重装后 official-refs/hutao_01.wav 已不存在，兜底改由注册表指向
  // reference_audios/中文/emotions/ 下的那一条（gsv-registry.json 里 emo=默认）。
  const f = resolveVoiceFiles('hutao');
  assert.ok(f?.refPath, '胡桃的参考音频应该存在');
  assert.ok(!f.refPath.includes('official-refs'), '兜底仍指向已删除的 official-refs：' + f.refPath);
  assert.ok(f.refPath.endsWith('.wav'), '兜底参考不是 wav：' + f.refPath);
});
ok('每个音色的兜底参考都等于注册表里的 ref（存在就一致）', () => {
  for (const [key, v] of Object.entries(GSV_VOICES)) {
    const f = resolveVoiceFiles(key);
    if (!f?.refPath) continue;
    assert.ok(
      f.refPath.endsWith(v.ref.replace(/\//g, '\\')) || f.refPath.endsWith(v.ref),
      `${key} 的兜底参考不是注册表里的 ref：${f.refPath}`
    );
  }
});

console.log(`\n全部通过：${pass} 项`);
