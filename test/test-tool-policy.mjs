// 动作级工具权限（tool-policy.js）的自测。
// 跑：node test/test-tool-policy.mjs（秒级、不碰网络、不读数据目录）
//
// 背景（2026-10-31 同赛道对标的 P0-1）：
//   全仓原本只有一行权限判断 —— `d.masterOnly && !isMaster`，而 masterOnly 只标了
//   3 个工具（schedule_task / send_file / dsh_task）。剩下三十多个对所有白名单用户全开，
//   executeTool 里没有第二道检查。这个文件锁死四件事：
//     ① 每个内置工具**全部**登记了策略（以后新加工具忘了登记，这里直接红）
//     ② 高危动作（本机执行/发文件/收文件/定时任务）非主人一律拒，且拒的理由是中文
//     ③ 能力开关（视觉/联网/视频/语音/路由/场景裁剪）与改动前的 if 链逐条等价
//     ④ 配置三件套（enabled / deny / allow / denyByDefault）真的能改判定
import assert from 'node:assert';
import { buildToolDefs } from '../src/tools.js';
import {
  TOOL_POLICY,
  POLICY_CODES,
  policyOf,
  policyConfigOf,
  decideToolPolicy,
  describePolicyDenial,
  renderPolicyDenials,
} from '../src/tool-policy.js';

let pass = 0;
function ok(name, fn) {
  fn();
  pass += 1;
  console.log('  ✓', name);
}

console.log('[tool-policy]');

const defs = buildToolDefs();
const allNames = defs.map((d) => d.name);

/** 默认能力全开、非主人、群聊。 */
const baseCtx = (over = {}) => ({
  kind: 'group',
  chatId: '100',
  isMaster: false,
  cfg: {},
  flags: {
    vision: true,
    qwenVision: true,
    audio: true,
    search: true,
    video: true,
    routing: true,
    sceneTrim: true,
  },
  ...over,
});
const decide = (name, over = {}) => decideToolPolicy({ name, def: defs.find((d) => d.name === name), ctx: baseCtx(over) });

// ── 1. 覆盖率：这张表必须跟 tools.js 一模一样 ────────────────────────
ok(`全部 ${allNames.length} 个内置工具都登记了策略（漏一个就红）`, () => {
  const missing = allNames.filter((n) => !policyOf(n));
  assert.deepEqual(missing, [], `没登记策略的工具：${missing.join(', ')}`);
  assert.equal(Object.keys(TOOL_POLICY).length, allNames.length);
});

ok('策略里没有多余的孤儿条目（工具删了但表没删）', () => {
  const ghost = Object.keys(TOOL_POLICY).filter((n) => !allNames.includes(n));
  assert.deepEqual(ghost, [], `表里有、工具里没有：${ghost.join(', ')}`);
});

ok('每条策略的字段都是合法枚举，why 非空', () => {
  for (const [name, p] of Object.entries(TOOL_POLICY)) {
    assert.ok(['read', 'write', 'control', 'master'].includes(p.scope), `${name}.scope=${p.scope}`);
    assert.ok(['low', 'medium', 'high'].includes(p.risk), `${name}.risk=${p.risk}`);
    assert.ok(['any', 'group', 'private'].includes(p.where), `${name}.where=${p.where}`);
    assert.ok(String(p.why || '').trim().length > 4, `${name}.why 太短`);
  }
});

// ── 2. 高危动作：非主人一律拒 ──────────────────────────────────────
ok('本机执行/发文件/收文件/定时任务 → 非主人 not-master', () => {
  for (const name of ['dsh_task', 'send_file', 'receive_file', 'schedule_task']) {
    const v = decide(name);
    assert.equal(v.allow, false, `${name} 不该放行`);
    assert.equal(v.code, POLICY_CODES.NOT_MASTER, `${name} 的 code`);
  }
});

ok('拒绝理由是中文明珠，不含"错误"二字，且能直接回灌模型', () => {
  const v = decide('dsh_task');
  assert.ok(/主人/.test(v.reason), `reason=${v.reason}`);
  assert.ok(!v.reason.includes('错误'), 'reason 不该带"错误："前缀（外层会加）');
  assert.ok(v.reason.length > 8, 'reason 太短，模型看不懂');
});

ok('主人触发时这四个放行', () => {
  for (const name of ['dsh_task', 'send_file', 'receive_file', 'schedule_task']) {
    assert.equal(decide(name, { isMaster: true }).allow, true, `${name} 主人应放行`);
  }
});

ok('receive_file 虽然没标 masterOnly，也按 hero 级别收紧（本次唯一的语义变化）', () => {
  const def = defs.find((d) => d.name === 'receive_file');
  assert.equal(!!def.masterOnly, false, '前提：tools.js 里它确实没标 masterOnly');
  assert.equal(policyOf('receive_file').scope, 'master');
  assert.equal(decide('receive_file').allow, false);
});

// ── 3. 能力开关：与改动前的 if 链逐条等价 ──────────────────────────
// 这份旧实现是从 orchestrator.js 改动前逐字抄下来的，作为回归锁。
function legacySwitchAllowed(d, ctx) {
  const f = ctx.flags;
  if (!f.vision && (d.name === 'get_message_images' || d.name === 'get_sticker_image')) return false;
  if (!f.audio && d.name === 'voice_to_text') return false;
  if (d.name === 'qwen_vision' && !f.qwenVision) return false;
  if (!f.search && (d.name === 'web_search' || d.name === 'web_fetch' || d.name === 'hot_board')) return false;
  if (d.name === 'watch_video' && !f.video) return false;
  if (d.masterOnly && !ctx.isMaster) return false;
  if (d.name === 'escalate_reasoning' && !f.routing) return false;
  if (d.name === 'load_tools' && !f.sceneTrim) return false;
  return true;
}

ok(`${defs.length} 工具 × 6 开关组合下，新判定与旧 if 链逐条一致`, () => {
  const flagSets = [
    { vision: true, qwenVision: true, audio: true, search: true, video: true, routing: true, sceneTrim: true },
    { vision: false, qwenVision: true, audio: true, search: true, video: true, routing: true, sceneTrim: true },
    { vision: true, qwenVision: false, audio: false, search: true, video: true, routing: true, sceneTrim: true },
    { vision: true, qwenVision: true, audio: true, search: false, video: false, routing: true, sceneTrim: true },
    { vision: true, qwenVision: true, audio: true, search: true, video: true, routing: false, sceneTrim: true },
    { vision: true, qwenVision: true, audio: true, search: true, video: true, routing: true, sceneTrim: false },
  ];
  const diffs = [];
  for (const isMaster of [false, true]) {
    for (const flags of flagSets) {
      for (const d of defs) {
        const ctx = baseCtx({ flags, isMaster });
        const oldWay = legacySwitchAllowed(d, ctx);
        const newWay = decideToolPolicy({ name: d.name, def: d, ctx }).allow;
        // receive_file 是**故意的**收紧：旧实现放行，新实现非主人拒。
        // 除了它，其余必须字字相同。
        if (d.name === 'receive_file' && !isMaster) {
          if (oldWay !== true || newWay !== false) diffs.push(`receive_file 预期(旧true/新false)，实际(${oldWay}/${newWay})`);
          continue;
        }
        if (oldWay !== newWay) diffs.push(`${d.name} @ ${JSON.stringify(flags)} master=${isMaster}: 旧=${oldWay} 新=${newWay}`);
      }
    }
  }
  assert.deepEqual(diffs, []);
});

ok('feature-off 的 code 只在能力关掉时出现，且不会被记进"被拒"', () => {
  const v = decide('get_message_images', { flags: { ...baseCtx().flags, vision: false } });
  assert.equal(v.allow, false);
  assert.equal(v.code, POLICY_CODES.FEATURE_OFF);
  assert.ok(/视觉/.test(v.reason));
});

// ── 4. 配置三件套 ────────────────────────────────────────────────
ok('policy.enabled=false 时退回改动前语义（只认 masterOnly）', () => {
  const cfg = { tools: { policy: { enabled: false } } };
  assert.equal(decide('send_message', { cfg }).allow, true);
  assert.equal(decide('dsh_task', { cfg }).allow, false);
  // receive_file 没标 masterOnly，关掉总开关后它回到"放行"（旧行为）
  assert.equal(decide('receive_file', { cfg }).allow, true);
});

ok('deny 黑名单最高优先级：主人也被拒', () => {
  const cfg = { tools: { policy: { deny: ['send_poke'] } } };
  const v = decide('send_poke', { cfg, isMaster: true });
  assert.equal(v.allow, false);
  assert.equal(v.code, POLICY_CODES.DENIED_BY_CONFIG);
});

ok('allow 非空 = 白名单模式，其余全拒', () => {
  const cfg = { tools: { policy: { allow: ['send_message', 'finish'] } } };
  assert.equal(decide('send_message', { cfg }).allow, true);
  assert.equal(decide('finish', { cfg }).allow, true);
  const v = decide('play_song', { cfg });
  assert.equal(v.allow, false);
  assert.equal(v.code, POLICY_CODES.NOT_IN_ALLOWLIST);
});

ok('未登记工具：默认放行；denyByDefault=true 才拒', () => {
  const plug = 'plugin_weather';
  assert.equal(decideToolPolicy({ name: plug, def: undefined, ctx: baseCtx() }).allow, true);
  const v = decideToolPolicy({
    name: plug,
    def: undefined,
    ctx: baseCtx({ cfg: { tools: { policy: { denyByDefault: true } } } })
  });
  assert.equal(v.allow, false);
  assert.equal(v.code, POLICY_CODES.UNKNOWN_TOOL);
  assert.equal(v.policy, null, '未登记工具的 policy 必须是 null，别假装它是 read');
});

ok('where 限制：仅群聊/仅私聊，主人可越界（masterOverride）', () => {
  const onlyGroup = Object.entries(TOOL_POLICY).find(([, p]) => p.where === 'group');
  const onlyPrivate = Object.entries(TOOL_POLICY).find(([, p]) => p.where === 'private');
  // 目前表里可能没有 where!=any 的条目；有就测，没有就确认全部是 any（防止表被写歪）
  if (onlyGroup) {
    const v = decide(onlyGroup[0], { kind: 'private' });
    assert.equal(v.allow, false);
    assert.equal(v.code, POLICY_CODES.WRONG_PLACE);
    const cfg = { tools: { policy: { masterOverride: true } } };
    assert.equal(decide(onlyGroup[0], { kind: 'private', isMaster: true, cfg }).allow, true);
  }
  if (onlyPrivate) {
    const v = decide(onlyPrivate[0], { kind: 'group' });
    assert.equal(v.allow, false);
    assert.equal(v.code, POLICY_CODES.WRONG_PLACE);
  }
  if (!onlyGroup && !onlyPrivate) {
    assert.ok(Object.values(TOOL_POLICY).every((p) => p.where === 'any'), '全是 any 也要确认');
  }
});

ok('policyConfigOf 对脏值/缺字段给安全默认', () => {
  assert.deepEqual(policyConfigOf({}), {
    enabled: true, denyByDefault: false, deny: [], allow: [], masterOverride: false
  });
  assert.deepEqual(policyConfigOf({ tools: { policy: null } }).deny, []);
  assert.equal(policyConfigOf({ tools: { policy: { enabled: 0 } } }).enabled, false);
  assert.deepEqual(
    policyConfigOf({ tools: { policy: { deny: [' a ', '', null, 'b'] } } }).deny,
    ['a', 'b']
  );
});

// ── 5. 渲染 ─────────────────────────────────────────────────────
ok('describePolicyDenial 一行带工具名与原因', () => {
  const line = describePolicyDenial({ name: 'send_file', code: 'not-master', reason: '这个动作只有主人能做。' });
  assert.ok(line.includes('send_file'));
  assert.ok(line.includes('只有主人'));
  assert.ok(line.startsWith('[工具权限]'));
});

ok('renderPolicyDenials：空列表返回空串（空段不许进提示词）', () => {
  assert.equal(renderPolicyDenials([]), '');
  assert.equal(renderPolicyDenials(null), '');
  assert.equal(renderPolicyDenials([{}]), '');
});

ok('renderPolicyDenials 列动作 + 纪律句，超 6 条折叠', () => {
  const list = Array.from({ length: 8 }, (_, i) => ({ name: `t${i}`, reason: '不行' }));
  const text = renderPolicyDenials(list);
  assert.ok(text.startsWith('【这一轮被挡下的动作】'));
  assert.ok(text.includes('t0') && text.includes('t5'));
  assert.ok(!text.includes('t6'), '第 7 条应该被折叠');
  assert.ok(text.includes('另有 2 个'));
  assert.ok(text.includes('别假装做了'));
});

ok('policyOf 对空/非字符串输入不抛', () => {
  assert.equal(policyOf(''), null);
  assert.equal(policyOf(undefined), null);
  assert.equal(policyOf({}), null);
});

console.log(`\n[tool-policy] ${pass} 项通过`);
