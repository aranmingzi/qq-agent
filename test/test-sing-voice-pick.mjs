// 唱歌音色选择的自测：守「选谁就唱谁」。
//
// 群里实际踩到的坑（2026-11-14）：
//   界面上音色选的是胡桃，出来的成品却是知更鸟的声音。
// 根因不是模型坏了，是三处逻辑串起来把「胡桃」吃掉了：
//   ① coverSong() 的 model 默认值写成 'hutao'，而解析时又把 'hutao' 当成
//      「调用方没点名」→ 显式传 hutao 被 audio.svc.voiceModel（robin）覆盖；
//   ② submitCover() 压根不看音色，runCover() 调 coverSong() 时也不传 model；
//   ③ 缓存键里没有音色维度 → 换音色还会命中上一版别人唱的成品。
// 这个文件把这三条各钉一个断言，以后谁把「默认值 = 一个合法值」写回来就会红。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0;
function ok(name, fn) { fn(); pass += 1; console.log('  ✓', name); }

// 取 tools.js 里某个工具声明的完整块。
// 以前这里是 `src.slice(at, at + 4000)`，字面量偏移量 —— 工具描述一涨就截断到半句，
// 断言随之报「找不到 voice 参数」，看起来像功能坏了，其实是测试自己脆。
// 改成按「下一个 name: ' 在本工具之后第一次出现」为界，涨多少都不影响。
function toolBlock(src, name) {
  const at = src.indexOf(`name: '${name}'`);
  if (at < 0) return '';
  const next = src.indexOf("name: '", at + 10);
  return src.slice(at, next > 0 ? next : src.length);
}

// ── 1. model 的默认值不能是一个合法音色名 ────────────────────────
// 默认 'hutao' 会让「传了 hutao」和「没传」在函数里长得一模一样，
// 靠 === 'hutao' 去区分是注定出错的写法（这正是这次的 bug）。
ok('coverSong 的 model 默认值是空串，不是 hutao', () => {
  const src = read('src/cover-song.js');
  const m = src.match(/export async function coverSong\(\{[\s\S]{0,400}?\}\s*=\s*\{\}\)/);
  assert.ok(m, '找不到 coverSong 的参数解构，签名可能改过了');
  assert.match(m[0], /model\s*=\s*''/, "model 默认值必须是 ''（空串=没点名），写成 'hutao' 会把显式选择吃掉");
  assert.doesNotMatch(m[0], /model\s*=\s*'hutao'/, "model 默认值不能是 'hutao'");
});

ok('解析音色时不按名字排除任何合法值', () => {
  const src = read('src/cover-song.js');
  // 老写法：explicitModel !== 'hutao' ? explicit : cfg —— 直接把胡桃判成「没选」
  assert.doesNotMatch(
    src,
    /!==\s*'hutao'\s*\)\s*\?\s*explicitModel/,
    '不能再用「名字等于 hutao 就当没传」的写法'
  );
  assert.match(src, /String\(model \?\? ''\)/, '应当用 ?? 区分 undefined/null 与空串');
});

// ── 2. 音色必须从入口一路传到 coverSong ─────────────────────────
ok('submitCover 读 args.voice 并写进 meta', () => {
  const src = read('src/song-jobs.js');
  assert.match(src, /const wantVoice\s*=\s*String\(args\.voice/, 'submitCover 要从 args.voice 取音色');
  assert.match(src, /voiceModel,\s*milestoneSent/, '音色必须进 meta，runCover 才拿得到');
});

ok('runCover 把音色显式传给 coverSong', () => {
  const src = read('src/song-jobs.js');
  const m = src.match(/const r = await coverSong\(\{[\s\S]*?\}\);/);
  assert.ok(m, '找不到 runCover 里对 coverSong 的调用');
  assert.match(m[0], /model:\s*voiceModel/, 'runCover 必须把 meta.voiceModel 传下去，否则界面上选谁都没用');
});

// ── 3. 缓存键要带音色 + 引擎 ────────────────────────────────────
// 不带的话：换成胡桃唱一遍，再切回知更鸟，会命中胡桃那版并当成「知更鸟」投递出去。
ok('缓存的 key 里有音色和引擎', () => {
  const src = read('src/song-jobs.js');
  const m = src.match(/const key = `cover\|[\s\S]*?`;/);
  assert.ok(m, '找不到 submitCover 的缓存键');
  assert.match(m[0], /\$\{engineTag\}/, '缓存键必须带引擎（rvc / ddsp 出的东西不是一份）');
  assert.match(m[0], /\$\{effectiveVoice\}/, '缓存键必须带音色');
});

// ── 4. 回执不许拿配置的音色名去顶实际结果 ────────────────────────
ok('coverSong 回报实际用的音色（voiceModel / voiceMode）', () => {
  const src = read('src/cover-song.js');
  assert.match(src, /voiceModel:\s*rvcModel,/, '返回值要带实际用的模型名');
  assert.match(src, /voiceMode:\s*rvcMode,/, '返回值要带实际用的引擎');
});

ok('doneCover 按实际音色播报', () => {
  const src = read('src/song-jobs.js');
  assert.match(src, /const sangBy = rvcModelLabel\(result\.voiceModel/, '回执要用 result.voiceModel 取名字');
  assert.doesNotMatch(
    src,
    /翻唱好了[^`]*\$\{?rvcModelLabel\(String\(svcConfig\(\)\.voiceModel/,
    '不能在回执里直接读配置的音色名（配置 ≠ 这次实际唱的人）'
  );
});

ok('sing_cover 工具声明了 voice 参数', () => {
  const src = read('src/tools.js');
  const block = toolBlock(src, 'sing_cover');
  assert.ok(block, '找不到 sing_cover 工具');
  assert.match(block, /voice:\s*\{/, 'sing_cover 要能接受 voice（群友点名某个角色唱）');
  assert.match(block, /hutao/, 'voice 的 enum 要含 hutao');
});

// ── 5. 「完整版」必须等于「整首」，不能只换交付形式 ──────────────
// 2026-11-14 第二个 bug：用户说「唱完整版」，模型传 {"full":true}（没传 whole、没传 dur），
// 出来是 45 秒的文件。根因是工具描述把「要完整版」教成了传 full ——
// full 只改"怎么发"，whole 才改"唱多久"。
{
  const src = read('src/tools.js');
  const block = toolBlock(src, 'sing_cover');

  ok('sing_cover 的 whole 描述里包含「完整版」', () => {
    const m = block.match(/whole:\s*\{[^}]*\}/);
    assert.ok(m, '找不到 whole 参数描述');
    assert.match(m[0], /完整版/, '「完整版」这种说法必须被点名归到 whole，否则模型不会传它');
  });

  ok('sing_cover 的 full 描述里明确「不改时长」', () => {
    const m = block.match(/full:\s*\{[^}]*\}/);
    assert.ok(m, '找不到 full 参数描述');
    assert.match(m[0], /不改时长|只管.*形式|只唱 45 秒/,
      'full 必须写清它只管交付形式，否则模型会拿它当"整首"');
  });

  ok('full 的描述不再把「完整版」教成传 full', () => {
    const m = block.match(/full:\s*\{[^}]*\}/);
    assert.ok(m, '找不到 full 参数描述');
    // 老文案：'群友说「要完整版/发文件/下载」时传'
    assert.doesNotMatch(m[0], /说「[^」]*完整版[^」]*」时传/,
      '不能再说「说完整版时传 full」—— 那正是模型把 45 秒当成完整版的原因');
  });
}

// ── 6. scope 要一路传到交付层 ───────────────────────────────────
ok('submitCover 的 meta 带 scope', () => {
  const src = read('src/song-jobs.js');
  assert.match(src, /scope:\s*args\.scope\s*\|\|/, 'meta 要能拿到 scope（整首/短版）');
});

ok('doneCover 交付时按 scope 决定发文件', () => {
  const src = read('src/song-jobs.js');
  const m = src.match(/await deliverCover\(sender[\s\S]*?\}\);/);
  assert.ok(m, '找不到 doneCover 里的 deliverCover 调用');
  assert.match(m[0], /meta\.scope === 'whole'/, '整首必须强制发文件，不能靠时长去猜');
});

ok('四个 submitCover 分支都传了 scope 和 voice', () => {
  const src = read('src/tools.js');
  const n = (src.match(/scope:\s*spec\.scope/g) || []).length;
  assert.ok(n >= 4, `submitCover 的 spec 分支应都带 scope，实际只有 ${n} 处`);
  const nv = (src.match(/\.\.\.\(args\.voice \? \{ voice: args\.voice \} : \{\}\)/g) || []).length;
  assert.ok(nv >= 4, `submitCover 的 4 个分支都应透传 args.voice，实际只有 ${nv} 处`);
});

ok('send_voice 不再硬编码拦截 robin 走 GSV，且 singDry 不取反 noAcc', () => {
  const src = read('src/tools.js');
  assert.doesNotMatch(src, /voiceKey\s*===\s*'robin'/, '知更鸟已装 GSV 模型，不应硬编码拦截');
  assert.match(src, /svcConfig\(\)\.singDry\s*:\s*args\.noAcc\s*===\s*true/, 'args.noAcc=true 才是干声（singDry=true）');
});

console.log(`\n[sing-voice-pick] 结果 ${pass} 通过 / 0 失败`);
