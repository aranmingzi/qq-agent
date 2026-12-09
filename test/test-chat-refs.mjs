// 聊天参考音频池的自测（阶段 4）。
//
// 为什么需要这个测试：pool.json 是**外部生成的**（tools/dev/rank-chat-refs.py），
// 里面的文件名、文本、相对路径都来自另一套工具链。运行时若照着读，一个手滑的
// 相对路径就能让 gsvSpeak 静默退回到台词参考 —— 表现是"开了聊天腔但一点没变"，
// 而这种失败在日志里几乎看不出来。这里把"读得对/退得干净"钉成断言。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadChatPool, pickChatRef } from '../src/chat-refs.js';

let pass = 0;
function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('  ✓', name);
  } catch (e) {
    console.error('  ✗', name);
    throw e;
  }
}

const voiceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatrefs-'));
const refDir = path.join(voiceDir, 'chat-refs');
fs.mkdirSync(refDir, { recursive: true });
fs.writeFileSync(path.join(refDir, 'a.wav'), Buffer.alloc(64));
fs.writeFileSync(path.join(refDir, 'b.wav'), Buffer.alloc(64));

function writePool(obj) {
  fs.writeFileSync(path.join(refDir, 'pool.json'), JSON.stringify(obj));
}

ok('没有 pool.json 时返回空池，不抛', () => {
  const p = loadChatPool(voiceDir);
  assert.equal(p.refs.length, 0);
  assert.equal(p.enabled, false);
});

ok('正常 pool.json 能读出来，且路径是绝对的', () => {
  writePool({ voice: 'hutao', refs: [
    { file: 'a.wav', text: '嗯，你说。', cat: 'filler', dist: 0.19 },
    { file: 'b.wav', text: '他还是没有办法弥补的。', cat: 'question', dist: 0.25 },
  ] });
  const p = loadChatPool(voiceDir);
  assert.equal(p.enabled, true);
  assert.equal(p.refs.length, 2);
  assert.ok(path.isAbsolute(p.refs[0].path), 'path 必须是绝对路径');
  assert.ok(p.refs[0].path.endsWith('a.wav'));
});

ok('文件被删掉的条目要被跳过（不能留个指向空气的 ref）', () => {
  writePool({ voice: 'hutao', refs: [
    { file: 'gone.wav', text: '不存在', cat: 'chat', dist: 0.1 },
    { file: 'b.wav', text: '在的', cat: 'chat', dist: 0.2 },
  ] });
  const p = loadChatPool(voiceDir);
  assert.equal(p.refs.length, 1);
  assert.equal(p.refs[0].text, '在的');
});

ok('没有 text 的条目要跳过（prompt_text 空着会让引擎自己去识别人声，容易跑偏）', () => {
  writePool({ voice: 'hutao', refs: [
    { file: 'a.wav', cat: 'chat', dist: 0.1 },
    { file: 'b.wav', text: '有文本', cat: 'chat', dist: 0.2 },
  ] });
  const p = loadChatPool(voiceDir);
  assert.equal(p.refs.length, 1);
  assert.equal(p.refs[0].file, 'b.wav');
});

ok('JSON 坏了当作没有，不抛（一个坏文件不该让整条语音链挂掉）', () => {
  fs.writeFileSync(path.join(refDir, 'pool.json'), '{ 这不是 json');
  const p = loadChatPool(voiceDir);
  assert.equal(p.enabled, false);
  assert.equal(p.refs.length, 0);
});

ok('pickChatRef 按情绪挑分类：sigh 优先 sigh 条', () => {
  writePool({ voice: 'hutao', refs: [
    { file: 'a.wav', text: '普通一句', cat: 'chat', dist: 0.1 },
    { file: 'b.wav', text: '唉', cat: 'sigh', dist: 0.5 },
  ] });
  const p = loadChatPool(voiceDir);
  const picked = pickChatRef(p, { emotion: '难过', random: () => 0 });
  assert.equal(picked.cat, 'sigh');
});

ok('pickChatRef 无情绪时优先 filler/chat（日常闲聊不像在念稿）', () => {
  writePool({ voice: 'hutao', refs: [
    { file: 'a.wav', text: '那个，就是', cat: 'filler', dist: 0.1 },
    { file: 'b.wav', text: '问句？', cat: 'question', dist: 0.2 },
    { file: 'c.wav', text: '唉', cat: 'sigh', dist: 0.2 },
  ] });
  const p = loadChatPool(voiceDir);
  const picked = pickChatRef(p, { random: () => 0 });
  assert.equal(picked.cat, 'filler');
});

ok('随机函数被约束在池子里，挑不出越界条目', () => {
  writePool({ voice: 'hutao', refs: [
    { file: 'a.wav', text: 'A', cat: 'filler', dist: 0.1 },
    { file: 'b.wav', text: 'B', cat: 'filler', dist: 0.1 },
  ] });
  const p = loadChatPool(voiceDir);
  for (const r of [0, 0.5, 0.999, 1, -1, 42]) {
    const picked = pickChatRef(p, { random: () => r });
    assert.ok(picked, '必须总能挑出一条');
    assert.ok(['a.wav', 'b.wav'].includes(picked.file), `越界: ${picked.file}`);
  }
});

ok('enabled:false 的 pool 当作关闭，不参与挑', () => {
  writePool({ voice: 'hutao', enabled: false, refs: [
    { file: 'a.wav', text: 'A', cat: 'filler', dist: 0.1 },
  ] });
  const p = loadChatPool(voiceDir);
  assert.equal(p.enabled, false);
  assert.equal(pickChatRef(p, {}), null);
});

console.log(`\nchat-refs: ${pass} 项通过`);
