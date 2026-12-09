// 群友人格画像（member-profile.js）：MaiBot"心理学人格模型"的本地降维版。
// 只测纯函数 + 按 QQ 持久化，不碰网络、不碰真实 data/（用临时数据目录）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-member-profile-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const {
  buildMemberProfile,
  formatMemberProfile,
  observeProfile,
  getProfile,
  formatProfileForPrompt,
  DEFAULT_MIN_SAMPLES,
  MAX_PROFILE_SAMPLES
} = await import('../src/member-profile.js');

let pass = 0;
const ok = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}\n    ${error?.message ?? error}`);
    process.exitCode = 1;
  }
};

// 工具：造一批消息。self 的会被自动排除；senderId 可指定。
const msg = (text, senderId = '10001', extra = {}) => ({
  mid: null, ts: 0, senderId, senderName: '小明', text, self: false,
  read: true, reply: false, media: false, atSelf: false, atOthers: [], ...extra
});
// seed 接受字符串数组或 {text,...extra} 数组；统一用给定 senderId。
const seed = (arr, senderId = '10001') => arr.map((t, i) => {
  if (typeof t === 'string') return msg(t, senderId, { ts: i * 1000 });
  return msg(t.text, senderId, { ts: i * 1000, ...t });
});

// ── 纯函数 ──────────────────────────────────────────────────────────────
ok('样本不足 → enough=false 且不硬给画像', () => {
  const p = buildMemberProfile(seed(['谢谢', '哈哈', '好耶']), { minSamples: 12 });
  assert.equal(p.enough, false);
  assert.equal(formatMemberProfile(p), '');
});

ok('暖词多 → warm 偏高（亲热方向）', () => {
  const texts = [];
  for (let i = 0; i < 20; i++) texts.push('谢谢你们啦，太棒了哈哈哈');
  const p = buildMemberProfile(seed(texts));
  assert.equal(p.enough, true);
  assert.ok(p.warm > 0.7, `期望 warm>0.7，实际 ${p.warm}`);
  assert.ok(p.lively > 0.5, `期望 lively>0.5，实际 ${p.lively}`);
});

ok('刺词多 → warm 偏低（带刺方向）', () => {
  const texts = [];
  for (let i = 0; i < 20; i++) texts.push('滚啊，傻不傻，无语了');
  const p = buildMemberProfile(seed(texts));
  assert.ok(p.warm < 0.3, `期望 warm<0.3，实际 ${p.warm}`);
});

ok('全是短问句 → direct 偏高、lively 内敛', () => {
  const texts = [];
  for (let i = 0; i < 20; i++) texts.push('在吗？');
  const p = buildMemberProfile(seed(texts));
  assert.ok(p.direct > 0.6, `期望 direct>0.6，实际 ${p.direct}`);
  assert.ok(p.lively <= 0.2, `期望 lively<=0.2，实际 ${p.lively}`);
});

ok('@人/引用多 → engaged 偏高', () => {
  const texts = [];
  for (let i = 0; i < 20; i++) texts.push({ text: '@小红 你看这个', atOthers: ['10002'] });
  const p = buildMemberProfile(seed(texts));
  assert.ok(p.engaged > 0.45, `期望 engaged>0.45，实际 ${p.engaged}`);
});

ok('formatMemberProfile 样本足够时输出四维标签', () => {
  const texts = [];
  for (let i = 0; i < 20; i++) texts.push('谢谢啦，好耶！');
  const s = formatMemberProfile(buildMemberProfile(seed(texts)));
  assert.ok(s.includes('【他这人'), `期望标题，实际 ${s}`);
  assert.ok(s.includes('性子'), '应有性子');
  assert.ok(s.includes('情绪'), '应有情绪');
  assert.ok(s.includes('说话'), '应有说话');
  assert.ok(s.includes('群里'), '应有群里');
});

ok('samples 正好 = minSamples 时给画像（边界）', () => {
  const p = buildMemberProfile(seed(Array(DEFAULT_MIN_SAMPLES).fill('谢谢啦')), { minSamples: DEFAULT_MIN_SAMPLES });
  assert.equal(p.enough, true);
  assert.equal(p.samples, DEFAULT_MIN_SAMPLES);
});

// ── 持久化 ──────────────────────────────────────────────────────────────
ok('observeProfile 样本不足 → 不落盘', () => {
  const r = observeProfile('10001', seed(['哈哈', '嗯', '好']), { minSamples: 12 });
  assert.equal(r.ok, false);
  assert.ok(r.reason.includes('样本不足'));
  assert.equal(getProfile('10001').enough, false);
});

ok('observeProfile 落盘后可读回，且按样本量加权平均', () => {
  // 第一次观察：暖词多
  const warmTexts = [];
  for (let i = 0; i < 20; i++) warmTexts.push('谢谢你们啦，好耶！');
  observeProfile('20001', seed(warmTexts, '20001'));
  const p1 = getProfile('20001');
  assert.equal(p1.enough, true);
  const warm1 = p1.warm;
  // 第二次观察：刺词多 → 加权后 warm 应该下降，但不至于掉到底（老样本还在）
  const sharpTexts = [];
  for (let i = 0; i < 20; i++) sharpTexts.push('滚啊，无语了');
  observeProfile('20001', seed(sharpTexts, '20001'));
  const p2 = getProfile('20001');
  assert.ok(p2.warm < warm1, `期望 warm 下降（${warm1} → ${p2.warm}）`);
  assert.ok(p2.warm > 0.2, `期望老样本仍托底，实际 ${p2.warm}`);
});

ok('formatProfileForPrompt 空画像返回空串', () => {
  assert.equal(formatProfileForPrompt('99999'), '');
});

ok('样本上限：超出 MAX_PROFILE_SAMPLES 被钳制', () => {
  const r = observeProfile('30001', seed(Array(600).fill('谢谢啦'), '30001'), { minSamples: 1 });
  assert.equal(r.ok, true);
  assert.ok(r.samples <= MAX_PROFILE_SAMPLES);
});

// 清理
fs.rmSync(TMP, { recursive: true, force: true });

console.log(`\nmember-profile: ${pass} 通过`);
if (process.exitCode) {
  console.error('有断言失败');
  process.exit(1);
}
