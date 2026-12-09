// 动态参与度（src/reply-gate.js 的 selfTalkMul + src/prompt.js 的 participationText）自检。
// 全离线，rng/时钟全注入，不碰磁盘、不调模型。
//
// 断言锁的是「用户能感知的后果」：
//   这个群她刚刷过屏 → 少说点；一晚上一句话没有 → 该出声了；窗口太短 → 一律不动。
import assert from 'node:assert';

import { decideWake, selfTalkMul, wakeSignals } from '../src/reply-gate.js';
import { participationText } from '../src/prompt.js';

const NOW = 1792500000000;
let n = 0;
const ok = (msg) => { n += 1; console.log(`  ok ${msg}`); };

const seqRng = (...vals) => { let i = 0; return () => (i < vals.length ? vals[i++] : 0); };

/** 造窗口：mine 条自己的 + his 条别人的，交给 wakeSignals 数。 */
function win(mine, his) {
  const out = [];
  for (let i = 0; i < his; i += 1) out.push({ self: false, text: '随便说点啥', ts: NOW - (his + mine - i) * 1000 });
  for (let i = 0; i < mine; i += 1) out.push({ self: true, text: '我在说', ts: NOW - (mine - i) * 1000 });
  return out;
}

const GATE = { selfTalk: { enabled: true, minWindow: 8, highRatio: 0.5, highFactor: 0.6, lowMinWindow: 20, lowRatio: 0.08, lowFactor: 1.4 } };

// 1. 窗口太短时一动不动 —— 3 条消息里 2 条是自己，不该因此被判成话痨
{
  const s = wakeSignals({ entries: [], recent: win(2, 1), now: NOW });
  assert.strictEqual(s.windowN, 3, 'windowN 要数整个窗口（含自己）');
  assert.strictEqual(s.selfRatio, 0.667, 'selfRatio = 2/3，保留三位');
  assert.strictEqual(selfTalkMul(s, GATE), 1, '窗口不到 8 条时一律不调制');
  ok('窗口太短不调制（3 条里 2 条是自己，不做任何降权）');
}

// 2. 刷屏 → 降权
{
  const s = wakeSignals({ entries: [], recent: win(6, 4), now: NOW });
  assert.strictEqual(s.windowN, 10);
  assert.strictEqual(s.selfRatio, 0.6);
  assert.strictEqual(selfTalkMul(s, GATE), 0.6, '占比 ≥50% 时降到 0.6 倍');
  ok('我话太多时降权（10 条里 6 条是我 → ×0.6）');
}

// 3. 一句话没有 + 窗口够长 → 提权
{
  const s = wakeSignals({ entries: [], recent: win(0, 30), now: NOW });
  assert.strictEqual(s.selfRatio, 0);
  assert.strictEqual(selfTalkMul(s, GATE), 1.4, '30 条里我 0 条 → 该出声了，×1.4');
  ok('我太久没说话时提权（30 条里我 0 条 → ×1.4）');
}

// 4. 中间地带不动 —— 这是绝大多数时候的状态，改它就是改全局话量
{
  const s = wakeSignals({ entries: [], recent: win(2, 10), now: NOW });
  assert.strictEqual(s.selfRatio, 0.167);
  assert.strictEqual(selfTalkMul(s, GATE), 1, '不入档就原样放行');
  ok('中间地带原样放行（12 条里我 2 条 → ×1）');
}

// 5. 20 条门槛：19 条时"我一句话没说"也不算数（样本不够，宁可不判）
{
  const s19 = wakeSignals({ entries: [], recent: win(0, 19), now: NOW });
  assert.strictEqual(selfTalkMul(s19, GATE), 1, '19 条还不到 lowMinWindow');
  const s20 = wakeSignals({ entries: [], recent: win(0, 20), now: NOW });
  assert.strictEqual(selfTalkMul(s20, GATE), 1.4, '20 条起才算数');
  ok('提权有下限窗口（19 条不提权，20 条才提）');
}

// 6. 开关关掉 = 完全退回旧行为；没配这一段 = 走默认（开）
{
  const s = wakeSignals({ entries: [], recent: win(6, 4), now: NOW });
  assert.strictEqual(selfTalkMul(s, { selfTalk: { enabled: false } }), 1, '关掉就恒为 1');
  assert.strictEqual(selfTalkMul(s, {}), 0.6, '没配这一段时走默认值（默认是开的）');
  // ⚠️ 真正的兼容性保证在**入口**上：老调用不传 recent → windowN=0 → 乘数恒 1。
  //    所以既有测试（只传 gate、不传 recent）逐位一致，一个字节都不用改。
  const legacy = wakeSignals({ entries: [], lastSelfAt: 0, lastOtherAt: 0, now: NOW });
  assert.strictEqual(legacy.windowN, 0, '不传 recent 时窗口为空');
  assert.strictEqual(selfTalkMul(legacy, {}), 1, '老调用恒为 1（不传 recent 就什么都不变）');
  assert.strictEqual(selfTalkMul({}, GATE), 1, '信号缺失也是 1');
  ok('关掉 / 老调用不传 recent / 没信号 三种情况都恒为 1（既有调用逐位一致）');
}

// 7. 真的改变了唤醒结果：同一批消息、同一个随机数，刷屏时不接、冷场时接
{
  const entries = [{ senderId: 'u1', senderName: '张三', text: '这个怎么弄啊', mid: 1, id: 1, ts: NOW }];
  const cfg = { gate: { ...GATE, enabled: true, probability: 0.5, dryRun: false } };
  const hot = decideWake({
    kind: 'group', entries, cfg, now: NOW, rng: seqRng(0.5),
    recent: win(6, 4)
  });
  assert.strictEqual(hot.selfTalkMul, 0.6, '返回值里要能看到这次乘了多少');
  assert.strictEqual(hot.wake, false, '刷屏时这次不接（同一个 0.5 的随机数本来会接）');
  const cold = decideWake({
    kind: 'group', entries, cfg, now: NOW, rng: seqRng(0.5),
    recent: win(0, 30)
  });
  assert.strictEqual(cold.selfTalkMul, 1.4, 'cold 档要提权');
  assert.strictEqual(cold.wake, true, '冷场时该出声了');
  // 内容分对两者相同，所以两个概率之比必须正好等于 0.6/1.4
  const ratio = hot.probability / cold.probability;
  assert.ok(Math.abs(ratio - 0.6 / 1.4) < 1e-9, `两个概率之比应等于 0.6/1.4（实际 ${ratio}）`);
  ok('同一批消息、同一个随机数，刷屏时不接、冷场时接（乘数真的落到了唤醒结果上）');
}

// 8. 明确触发不看这个乘数 —— 被 @ 了就是被叫了，跟我刚才说了多少无关
{
  const entries = [{ senderId: 'u1', senderName: '张三', text: '@小鲸鱼 你来', atSelf: true, mid: 1, id: 1, ts: NOW }];
  const d = decideWake({
    kind: 'group', entries, cfg: { gate: { ...GATE, enabled: true, probability: 0.001 } },
    aliases: ['小鲸鱼'], selfNickname: '小鲸鱼', now: NOW, rng: seqRng(0.99),
    recent: win(9, 1)
  });
  assert.strictEqual(d.wake, true, '被 @ 必醒');
  assert.strictEqual(d.reason, 'at', '仍是 at，没有被降权改道');
  assert.strictEqual(d.selfTalkMul, undefined, '明确触发的返回值不带乘数（形状不变）');
  ok('被 @ 时刷屏也照样醒（明确触发不看自我占比）');
}

// 9. 提示词侧：三档原文一字不改，只在后面追加一行实测
{
  const low = participationText('low');
  const high = participationText('high');
  const mid = participationText('medium');
  assert.ok(low.startsWith('你的参与度风格：安静型。'), 'quiet 档原文必须完整保留');
  assert.ok(high.startsWith('你的参与度风格：活跃型。'), '活跃档原文必须完整保留');
  assert.ok(mid.startsWith('你的参与度风格：普通群友。'), '默认档原文必须完整保留');
  assert.ok(!low.includes('实测'), '没传统计时不许凭空多出一行');
  ok('三档风格原文一字未改（不传统计时与旧版逐字相同）');

  const withStats = participationText('medium', { windowN: 30, mineN: 9, selfAgoMin: 12 });
  assert.ok(withStats.startsWith(mid), '统计行只能追加在原文之后');
  assert.ok(withStats.includes('最近 30 条消息里你说了 9 条（30%）'), '数字要说清：多少条里几条、占几成');
  assert.ok(withStats.includes('12 分钟前'), '要说上次发言是多久之前');
  assert.ok(withStats.includes('别把这句话说出来'), '必须禁止它把这段念出来');
  ok('统计行写清了「30 条里我说了 9 条（30%）、上次发言 12 分钟前」并禁止照念');

  const never = participationText('high', { windowN: 25, mineN: 0, selfAgoMin: NaN });
  assert.ok(never.includes('还没在这个群开过口'), '"一句没说"和"刚说过"不能混成一句');
  const empty = participationText('low', { windowN: 0, mineN: 0, selfAgoMin: 5 });
  assert.ok(!empty.includes('实测'), '空窗口不编数据');
  ok('从没开过口时说"还没开过口"；窗口为空时一个字都不加');
}

console.log(`\n动态参与度：${n} 组断言通过`);
