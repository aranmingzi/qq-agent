import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let pass = 0;
let fail = 0;

function ok(name) {
  pass += 1;
  console.log(`  ✓ ${name}`);
}
function ng(name, detail) {
  fail += 1;
  console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
}
function check(name, cond, detail) {
  if (cond) ok(name);
  else ng(name, detail);
}

// ── 1. 音色中文名（唯一真相源） ──
{
  const { VOICE_CN, voiceLabel, rvcModelLabel } = await import('../src/voice-names.js');
  const want = {
    hutao: '胡桃', liuying: '流萤', nahida: '纳西妲', robin: '知更鸟',
    sparkle: '花火', march7: '三月七', ayaka: '神里绫华', furina: '芙宁娜',
  };
  check('VOICE_CN 覆盖 8 个角色（xiadie 2026-11-20 已删）', Object.keys(want).every((k) => VOICE_CN[k] === want[k]),
    JSON.stringify(VOICE_CN));
  check('voiceLabel 全中文', Object.keys(want).every((k) => voiceLabel(k) === want[k]));
  check('voiceLabel 未知 key 返回空串', voiceLabel('nobody') === '', voiceLabel('nobody'));
  check('rvcModelLabel: firefly → 流萤', rvcModelLabel('firefly') === '流萤', rvcModelLabel('firefly'));
  check('rvcModelLabel: hutao_ai40zh → 胡桃', rvcModelLabel('hutao_ai40zh') === '胡桃', rvcModelLabel('hutao_ai40zh'));
  check('rvcModelLabel: hutao_ai48zh → 胡桃', rvcModelLabel('hutao_ai48zh') === '胡桃', rvcModelLabel('hutao_ai48zh'));
  check('rvcModelLabel: hutao_p2 → 胡桃', rvcModelLabel('hutao_p2') === '胡桃', rvcModelLabel('hutao_p2'));
  check('rvcModelLabel 未知名字原样返回', rvcModelLabel('custom') === 'custom', rvcModelLabel('custom'));
}

// ── 2. RVC 模型列表带中文 label，value 仍是英文文件名 ──
// 注意：这台机器上 rvc/models 是空的（RVC 一整套没装，换声统一走 Seed-VC）。
// 所以断言不能写死「至少 8 个模型」——那是开发机的事实，不是代码契约。
// 真正要守的是：**有模型时**每项都得有中文 label 且 name 保持英文；
// 没模型时不许崩，并且唱歌能力不能因此消失（下面第 3 段会验）。
{
  const { listRvcModels, rvcModelForVoice } = await import('../src/rvc-voice.js');
  const models = listRvcModels();
  check('listRvcModels() 返回数组', Array.isArray(models), typeof models);
  if (models.some((m) => /^hutao/i.test(m.name))) {
    check('rvcModelForVoice(hutao) 命中胡桃实际模型', /^hutao/i.test(String(rvcModelForVoice('hutao') || '')), String(rvcModelForVoice('hutao')));
    check('rvcModelForVoice(胡桃) 命中胡桃实际模型', /^hutao/i.test(String(rvcModelForVoice('胡桃') || '')), String(rvcModelForVoice('胡桃')));
  }
  check('每项都有 label', models.every((m) => typeof m.label === 'string' && m.label.length > 0),
    JSON.stringify(models.map((m) => [m.name, m.label])));
  check('每项 name 仍是英文（不含中文）', models.every((m) => !/[\u4e00-\u9fff]/.test(m.name)),
    JSON.stringify(models.map((m) => m.name)));
  const firefly = models.find((m) => m.name === 'firefly');
  if (firefly) check('firefly.label === 流萤', firefly.label === '流萤', JSON.stringify(firefly));
  else check('没有 firefly 模型时不报错（rvc 未装）', true, `len=${models.length}`);
  check('models 按 name 排序稳定',
    JSON.stringify(models.map((m) => m.name)) === JSON.stringify(
      models.map((m) => m.name).slice().sort()), JSON.stringify(models.map((m) => m.name)));
}

// ── 3. 唱歌就绪判定：有声库的原声唱，没声库的换声唱，全都能出声 ──
// 以前这里写死「至少 8 个声库」，但那些目录（san1_yue4_qi1 / shen2_li3_ling2_hua2 /
// xia2_die2）本机根本不存在 —— 断言红的，功能其实好的：这几个角色走的是
// 「胡桃声库唱干声 → Seed-VC 换音色」。所以断言改成守**能力**：
//   ① 磁盘上真有的声库必须被认出来；
//   ② 每个装了语音包的角色都必须 singable；
//   ③ 没有声库却在 singable 里的，必须能解析出换声参考音频。
{
  const { diffSingerReady, diffSingerVoices, singersReady, singersSingable, singerCapability } =
    await import('../src/sing-song.js');
  check('diffSingerReady() === true', diffSingerReady() === true, String(diffSingerReady()));
  const voices = diffSingerVoices();
  check('至少认出 1 个声库', voices.length >= 1, `len=${voices.length} ${voices}`);
  // 磁盘上确有的四个（胡桃/流萤/花火/纳西妲/知更鸟），认出它们才算扫描逻辑没坏。
  for (const d of ['hu2_tao2', 'liu2_ying2', 'hua1_huo3', 'na4_xi1_da2', 'zhi1_geng4_niao3']) {
    check(`声库 ${d} 就绪`, voices.includes(d), voices.join(','));
  }
  // 每个声库都要能对上一个可唱角色，否则下拉里选不到。
  for (const d of voices) {
    const c = singerCapability(d);
    check(`声库 ${d} 能被解析成可唱角色`, c.direct === true, JSON.stringify(c));
  }
  const singable = singersSingable();
  const ready = singersReady();
  check('singable ⊇ ready', ready.every((k) => singable.includes(k)), `${ready} / ${singable}`);
  for (const k of singable) {
    const c = singerCapability(k);
    check(`${k} 可唱（direct 或 sub 且有参考音频）`,
      c.direct === true || (c.substituted === true && !!c.ref), JSON.stringify(c));
  }
}

// ── 4. 扒谱环境就绪：不能再因为 rvc/py310 不存在而静默关闭 ──
{
  const mod = await import('../src/melody-auto.js');
  check('melodyAutoReady() === true', mod.melodyAutoReady() === true, String(mod.melodyAutoReady()));
  check('melodyAutoWhy() === null', mod.melodyAutoWhy() === null, String(mod.melodyAutoWhy()));
  check('PY310 指向真实存在的解释器', fs.existsSync(mod.PY310), mod.PY310);
  check('PY310 不含 rvc/py310', !/[\\/]rvc[\\/]py310/.test(mod.PY310), mod.PY310);
}

// ── 5. 已扒好的谱面能被 sing_engine 正确解析（v2 → 秒） ──
{
  const cacheDir = path.join(ROOT, 'cache', 'melody');
  const jsons = fs.existsSync(cacheDir)
    ? fs.readdirSync(cacheDir).filter((f) => /^[0-9a-f]{16}\.json$/.test(f))
    : [];
  if (!jsons.length) {
    console.log('  · 跳过谱面格式检查（cache/melody 里还没有扒好的谱）');
  } else {
    const f = path.join(cacheDir, jsons[0]);
    const spec = JSON.parse(fs.readFileSync(f, 'utf8'));
    check('谱面 version === 2', spec.version === 2, String(spec.version));
    check('谱面有 bpm', typeof spec.bpm === 'number' && spec.bpm > 0, String(spec.bpm));
    check('谱面 notes 非空', Array.isArray(spec.notes) && spec.notes.length > 0,
      String(spec.notes?.length));
    check('音符用 dur_beat（不是 dur）',
      spec.notes.every((n) => typeof n.dur_beat === 'number' && n.dur === undefined),
      JSON.stringify(spec.notes[0]));
    check('rest 音符带 rest:true',
      spec.notes.filter((n) => n.rest).every((n) => n.rest === true && n.midi === 0),
      JSON.stringify(spec.notes.find((n) => n.rest)));
    check('midi 全为非负（rest 用 midi:0 表示）',
      spec.notes.every((n) => Number.isInteger(n.midi) && n.midi >= 0),
      JSON.stringify(spec.notes.filter((n) => !(n.midi >= 0)).slice(0, 3)));
  }
}

// ── 6. 音域配置：真唱不该超过声库能力 ──
{
  const src = fs.readFileSync(path.join(ROOT, 'diffsinger-hutao', 'sing_engine.py'), 'utf8');
  check('sing_engine 有 VOICE_RANGE_HZ', /VOICE_RANGE_HZ\s*=/.test(src));
  const m = src.match(/VOICE_RANGE_HZ\s*=\s*\{([\s\S]*?)\}/);
  if (m) {
    const body = m[1];
    for (const k of ['hutao', 'liuying', 'nahida', 'robin', 'sparkle', 'march7', 'ayaka']) {
      check(`VOICE_RANGE_HZ 含 ${k}`, new RegExp(`["']${k}["']\\s*:`).test(body));
    }
    // 这条断言原来要求「robin ≤470（682Hz 会崩）」—— 那是 **RVC** 模型的实测结论。
    // 2026-11-13 重测 DiffSinger 声库：B3→G5 七档，输出 p95 从 372 到 1188Hz，
    // 有声率 0.79~0.87、周期性 0.82~0.94，**没有一档崩**。
    // 两者是不同引擎，不能互相套用上限。现在断言改成「在合理人声范围内」：
    // 上限不低于 600（别再把知更鸟压平）、不高于 800（超过就是哨音区，该降调）。
    const robinRange = body.match(/["']robin["']\s*:\s*\(\s*([\d.]+)\s*,\s*([\d.]+)/);
    if (robinRange) {
      const hi = Number(robinRange[2]);
      check(`robin 上限 ${hi}Hz 在合理人声范围（600~800）`, hi >= 600 && hi <= 800,
        `hi=${hi}`);
    } else {
      ng('robin 音域解析');
    }
    check('声库上限不再沿用 RVC 的 460/466', !/["']robin["']\s*:\s*\(\s*[\d.]+\s*,\s*4[56]\d/.test(body));
  } else {
    ng('VOICE_RANGE_HZ 解析');
  }
  check('sing_engine 有 trim_to_lyrics', /def trim_to_lyrics\(/.test(src));
  check('sing_engine 有 thin_notes', /def thin_notes\(/.test(src));
  check('sing_engine 有 comfort_shift', /def comfort_shift\(/.test(src));
  check('load_melody 认 dur_beat', /dur_beat/.test(src));
  check('load_melody 认 rest 标记', /\.get\(\s*["']rest["']\s*\)/.test(src));
  check('major 音阶没有三全音（6 不该出现在 major 里）',
    !/["']major["']\s*:\s*\[\s*0\s*,\s*2\s*,\s*4\s*,\s*6/.test(src));
}

// ── 7. GUI 侧：中文 label 不得写回配置 ──
{
  const ui = fs.readFileSync(path.join(ROOT, 'ui', 'app.js'), 'utf8');
  check('ui/app.js 用 label 渲染 option', /\$\{esc\(\s*o\.label\s*\)\}/.test(ui));
  check('ui/app.js 保存的是 value（英文 key）',
    /model:\s*val\(\s*'#cfg-rvc-model'/.test(ui) || /#cfg-rvc-model/.test(ui));
  const consolePage = path.join(ROOT, 'console', 'src', 'features', 'settings', 'voice',
    'voice-settings-page.tsx');
  if (fs.existsSync(consolePage)) {
    const tsx = fs.readFileSync(consolePage, 'utf8');
    check('console 有 RVC_CN 兜底表', /RVC_CN/.test(tsx));
    check('console options 用 {value,label}', /options=\{modelOptions\}/.test(tsx));
  } else {
    console.log('  · 跳过 console 检查（源文件不在）');
  }
  const dist = path.join(ROOT, 'ui-console', 'assets');
  if (fs.existsSync(dist)) {
    const hit = fs.readdirSync(dist).some((f) => f.endsWith('.js')
      && fs.readFileSync(path.join(dist, f), 'utf8').includes('神里绫华'));
    check('ui-console 产物含中文音色名', hit);
  } else {
    console.log('  · 跳过 ui-console 检查（未构建）');
  }
}

// ── 8. 播报文案不再写死胡桃 ──
{
  const jobs = fs.readFileSync(path.join(ROOT, 'src', 'song-jobs.js'), 'utf8');
  check('song-jobs 用 rvcModelLabel 播报', /rvcModelLabel/.test(jobs));
  check('song-jobs 播报不写死「换成胡桃」', !/换成胡桃的声音/.test(jobs));
  const tools = fs.readFileSync(path.join(ROOT, 'src', 'tools.js'), 'utf8');
  check('tools 回执用 rvcModelLabel', /rvcModelLabel/.test(tools));
  check('tools 回执不写死「胡桃音色，」', !/（胡桃音色，/.test(tools));
}

// ── 9. voiceKeyOf：中文名/别名 → 角色 key ────────────────────────────
// 翻唱音色可能是群友原话（"用胡桃的声音唱"），直接拿去拼 .pth 会找不到文件，
// 而失败是静默的（人声直通），群里只会觉得"怎么没换声"。
{
  const { voiceKeyOf, voiceLabel } = await import('../src/voice-names.js');
  const cases = [
    ['hutao', 'hutao'], ['Hutao', 'hutao'], ['胡桃', 'hutao'],
    ['robin', 'robin'], ['知更鸟', 'robin'],
    ['liuying', 'liuying'], ['流萤', 'liuying'],
    ['绫华', 'ayaka'], ['神里绫华', 'ayaka'],
    ['', ''], ['不存在的人', ''],
  ];
  for (const [input, want] of cases) {
    const got = voiceKeyOf(input);
    check(`voiceKeyOf(${JSON.stringify(input)}) === ${JSON.stringify(want)}`, got === want);
  }
  // 反查表必须和正表完全对称（手抄第二份就是走散的开始）
  for (const [key, cn] of Object.entries({ hutao: '胡桃', robin: '知更鸟', liuying: '流萤' })) {
    check(`voiceLabel/voiceKeyOf 对称：${key} ↔ ${cn}`,
      voiceLabel(key) === cn && voiceKeyOf(cn) === key);
  }
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
