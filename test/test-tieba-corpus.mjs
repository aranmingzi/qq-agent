// 贴吧语料库（src/tieba-corpus.js）自检 —— 全离线，不联网、不调模型。
//
// 断言锁的是「用户能感知的后果」：
//   开关关上 → 提示词里那一段必须逐字消失（不是变空段占位）；
//   语料文件坏了 → 这一轮照常说话，不许因为它卡死；
//   例句再多 → 也只给几条（多了就变成台词本，她会逐条复述）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  TIEBA_CORPUS_DEFAULTS, corpusPath, loadTiebaCorpus, resetTiebaCorpusCache,
  buildTiebaCorpusText, tiebaCorpusText, tiebaCorpusSummary
} from '../src/tieba-corpus.js';

let n = 0;
const ok = (m) => { n += 1; console.log('  ok ' + m); };

// 1. 出厂默认：开、both、配额可控
{
  assert.strictEqual(TIEBA_CORPUS_DEFAULTS.enabled, true, '默认开着（装了就要有味道）');
  assert.strictEqual(TIEBA_CORPUS_DEFAULTS.mode, 'both', '默认画像 + 例句');
  assert.ok(TIEBA_CORPUS_DEFAULTS.chars <= 500, '整段不该超过 500 字（每轮都要付这笔钱）');
  assert.ok(TIEBA_CORPUS_DEFAULTS.maxSamples >= 1 && TIEBA_CORPUS_DEFAULTS.maxSamples <= 8, '例句数有上下限');
  ok('默认开、both、配额与例句数都有上下限');
}

// 2. 位置：必须在 src/data —— 安装包会带 src/，但 data/ 是用户数据、补丁不覆盖
{
  const p = corpusPath();
  assert.ok(p.includes(path.join('src', 'data', 'tieba-corpus')), '语料必须随程序发布，不能放用户 data/');
  assert.ok(fs.existsSync(p), '语料文件应已由 tools/tieba-corpus.mjs 构建');
  ok('语料位于 src/data/tieba-corpus（升包能带上）');
}

// 3. 结构合规：字段齐、例句干净
{
  const c = loadTiebaCorpus();
  assert.ok(c && c.stats, '能读到语料');
  for (const k of ['total', 'avgLen', 'shortRatio', 'questionRatio', 'noEndPunctRatio']) {
    assert.strictEqual(typeof c.stats[k], 'number', 'stats.' + k + ' 必须是数字');
  }
  assert.ok(c.stats.total >= 60, '语料太少就不叫画像了');
  assert.ok(Array.isArray(c.samples) && c.samples.length >= 20, '例句至少 20 条');
  assert.ok(Array.isArray(c.enders) && c.enders.length >= 3, '句尾语气词至少 3 个');
  assert.ok(Array.isArray(c.sources) && c.sources.length >= 1, '必须写清语料从哪来');
  for (const s of c.samples) {
    assert.ok(typeof s === 'string' && s.length <= 24, '例句不超过 24 字');
    assert.ok(!/https?:\/\//.test(s), '例句不许带链接');
    assert.ok(!/加微信|约炮|包夜|博彩/.test(s), '例句不许带广告');
  }
  ok('corpus.json 字段齐、例句长度与去广告合规');
}

// 4. 三种模式各司其职
{
  const c = loadTiebaCorpus();
  const both = buildTiebaCorpusText(c, { mode: 'both' });
  assert.ok(both.startsWith('【贴吧的说话习惯'), '段头固定，面板上认得出');
  assert.ok(both.includes('只学语气'), '必须写明只学语气（防抄例句）');
  assert.ok(both.includes('例句'), 'both 要带例句');

  const hint = buildTiebaCorpusText(c, { mode: 'hint' });
  assert.ok(!hint.includes('例句'), 'hint 不给例句');
  assert.ok(hint.length < both.length, 'hint 更短');

  const sample = buildTiebaCorpusText(c, { mode: 'sample' });
  assert.ok(sample.includes('例句'), 'sample 带例句');
  assert.ok(!sample.includes('开口先给态度'), 'sample 不给规则画像');
  ok('hint/sample/both 三种模式各给各的，段头统一');
}

// 5. 例句数与整段字数都能钳住
{
  const c = loadTiebaCorpus();
  const few = buildTiebaCorpusText(c, { maxSamples: 2 });
  const line = few.split('\n').find((l) => l.startsWith('- 例句'));
  assert.ok(line, 'maxSamples>0 时要有例句行');
  assert.ok(line.split(' / ').length <= 2, 'maxSamples=2 生效');

  const tiny = buildTiebaCorpusText(c, { chars: 160 });
  assert.ok(tiny.length <= 160, '整段硬上限生效');
  assert.ok(tiny.startsWith('【贴吧的说话习惯'), '截断也保留段头（能一眼看出是哪段被砍）');
  ok('例句数与整段上限都会被钳住，截断保留段头');
}

// 6. 开关：关上就是空串（整段不出现，不是空段占位）
{
  assert.strictEqual(tiebaCorpusText({ tiebaCorpus: { enabled: false } }), '', '关掉必须空串');
  const open = tiebaCorpusText({ tiebaCorpus: { enabled: true } });
  assert.ok(open.length > 80, '开着要有内容');
  assert.strictEqual(buildTiebaCorpusText(null), '', '没有语料 → 空串');
  assert.strictEqual(buildTiebaCorpusText({}), '', '缺 stats → 空串');
  ok('开关关掉/语料缺失都返回空串，整段消失');
}

// 7. 坏文件 fail-open：不许抛
{
  const tmp = path.join(os.tmpdir(), 'tieba-corpus-broken-' + process.pid + '.json');
  fs.writeFileSync(tmp, '{ not json', 'utf8');
  resetTiebaCorpusCache();
  assert.strictEqual(loadTiebaCorpus({ file: tmp }), null, '坏 JSON → null');
  fs.writeFileSync(tmp, JSON.stringify({ hello: 1 }), 'utf8');
  resetTiebaCorpusCache();
  assert.strictEqual(loadTiebaCorpus({ file: tmp }), null, '没有 stats → null');
  fs.unlinkSync(tmp);
  resetTiebaCorpusCache();
  ok('损坏/结构不对的语料返回 null，不抛；缓存可重置');
}

// 8. 摘要：面板拿到的字段够用，且 text 和运行时一致
{
  const s = tiebaCorpusSummary();
  assert.strictEqual(s.installed, true);
  assert.ok(s.samples.length <= 24, '摘要不把整个语料塞给浏览器');
  assert.ok(s.text.length > 80, '摘要带实际注入文本');
  assert.ok(Array.isArray(s.sources) && s.sources.length >= 1);
  ok('摘要字段齐（installed/stats/sources/samples/text）');
}

console.log('\n贴吧语料库：' + n + ' 组断言通过');
