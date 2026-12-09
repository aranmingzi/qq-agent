// 动作级工具权限：把"能不能做这个动作"从散落的 if 收敛成一张表。
//
// 为什么要有它（2026-10-31 同赛道对标 P0-1）：
//   全仓只有一处权限判断 —— orchestrator 里那行 `if (d.masterOnly && !isMaster) return false;`，
//   而 `masterOnly: true` 只标了 3 个工具（schedule_task / send_file / dsh_task）。
//   剩下 38 个（含 dsh_task 之外真正能碰本机的、能改记忆的、能联网抓网页的）
//   对所有白名单用户全开。`executeTool` 里**没有任何第二道检查**。
//   后果不是"现在就会出事"，而是：主人号一旦被盗，等于把整台机器交出去。
//
//   同类项目把这件事做成了产品特性：
//     · dsh-qqbot（tencent-connect 官方）有 approval-channel，restrictPaths 默认 true；
//     · qq-agent 的 `allowSend` **默认 false**，`--dry-run` 永远可用。
//   我们反过来 —— 默认全开。这张表就是把默认改回来的落点。
//
// 三条纪律：
//   ① **表必须覆盖全部内置工具**（test/test-tool-policy.mjs 第 1 条锁死）。
//      以后新加工具忘了登记，测试直接红 —— 不靠自觉。
//   ② **判定结果必须能说给模型听**：reason 是中文明珠，会被直接回灌。
//      静默把工具从列表里抹掉，模型只会以为"我没有这个能力"然后跟群友说没有，
//      那是另一种幻觉（见 src/tool-scene.js 头注释里"她说自己不会唱歌"那次）。
//   ③ **默认值等于今天的行为**：policy.enabled=false、deny/allow 都空时，
//      判定结果与旧 switchAllowed 逐条一致（测试里有 41×6 的等价回归锁）。
//
// 纯函数，无 IO，可单独测。

/** 判定码：稳定枚举，日志与面板统计都按它聚合，改文案不许改它。 */
export const POLICY_CODES = Object.freeze({
  OK: 'ok',
  UNKNOWN_TOOL: 'unknown-tool',
  DENIED_BY_CONFIG: 'denied-by-config',
  NOT_MASTER: 'not-master',
  WRONG_PLACE: 'wrong-place',
  FEATURE_OFF: 'feature-off',
  NOT_IN_ALLOWLIST: 'not-in-allowlist'
});

/** 需要在 ctx.flags 里预先算好的能力开关（与旧 switchAllowed 的 6 个 if 一一对应）。 */
export const POLICY_NEEDS = Object.freeze({
  VISION: 'vision',        // 能不能看图（含原生多模态与 qwen 通道）
  QWEN_VISION: 'qwenVision', // qwen_vision 这一条独立通道有没有 key
  AUDIO: 'audio',          // 语音识别
  SEARCH: 'search',        // 联网
  VIDEO: 'video',          // 看视频
  ROUTING: 'routing',      // 复杂模型路由（escalate_reasoning）
  SCENE_TRIM: 'sceneTrim'  // 工具按场景装载（load_tools 只在这种情况下有意义）
});

/** 能力开关没打开时给人看的一句话（reason 会进模型上下文）。 */
const NEED_TEXT = Object.freeze({
  [POLICY_NEEDS.VISION]: '视觉功能没开，看不了图',
  [POLICY_NEEDS.QWEN_VISION]: '没有配置独立的视觉模型 key',
  [POLICY_NEEDS.AUDIO]: '语音识别没开，听不了语音',
  [POLICY_NEEDS.SEARCH]: '联网搜索被关掉了',
  [POLICY_NEEDS.VIDEO]: '看视频被关掉了',
  [POLICY_NEEDS.ROUTING]: '没有开启复杂模型路由',
  [POLICY_NEEDS.SCENE_TRIM]: '这个会话工具全挂着，不需要装载'
});

/**
 * 44 个内置工具的动作策略表。
 *
 * 字段：
 *   scope  动作性质 —— read（只看）/ write（对外或对记忆产生副作用）/ control（改本轮的运行方式）/ master（只有主人能做）
 *   risk   展示与统计用，不参与判定 —— low / medium / high
 *   where  哪里能用 —— any / group / private
 *   needs  前置能力（见 POLICY_NEEDS），缺一个就 feature-off
 *   why    一句话说清"为什么要限它"，面板上会显示
 */
export const TOOL_POLICY = Object.freeze({
  // ── 对外发消息：write，但谁都能用（这是它存在的意义） ────────────────
  send_message: {
    scope: 'write', risk: 'low', where: 'any',
    why: '发文字是主通道，不限制'
  },
  send_sticker: {
    scope: 'write', risk: 'low', where: 'any',
    why: '发表情有独立的每轮/每分钟额度，由 sticker-quota 管'
  },
  send_image: {
    scope: 'write', risk: 'medium', where: 'any',
    why: '会往群里贴外链图片，图片本身走 egress 的安全校验'
  },
  send_voice: {
    scope: 'write', risk: 'medium', where: 'any',
    why: '语音合成要烧算力，且有独立的每分钟额度'
  },
  send_poke: {
    scope: 'write', risk: 'low', where: 'any',
    why: '拍一拍有拍人冷却与"刚拍过会被拦"，由 gesture 层管'
  },
  send_file: {
    scope: 'master', risk: 'high', where: 'any',
    why: '把本机磁盘上的文件发出去 —— 唯一能"外带"的通道，只能主人用'
  },

  // ── 点歌/唱歌：write，会占用长任务队列 ──────────────────────────────
  play_song: {
    scope: 'write', risk: 'medium', where: 'any',
    why: '会往群里推音频文件并占用点歌队列'
  },
  cancel_song: {
    scope: 'write', risk: 'low', where: 'any',
    why: '只影响本会话队列，安全'
  },
  queue_status: {
    scope: 'read', risk: 'low', where: 'any',
    why: '只查点歌队列状态，不改任何东西'
  },
  sing_lyrics: {
    scope: 'write', risk: 'medium', where: 'any',
    why: '要调 TTS/歌声模型，耗时且花钱'
  },
  sing_convert: {
    scope: 'write', risk: 'medium', where: 'any',
    why: '要跑音色转换，是重任务'
  },
  sing_cover: {
    scope: 'write', risk: 'medium', where: 'any',
    why: '要分轨+转换+混音，最重的一条链路'
  },

  // ── 打探当前会话：read，全部安全 ──────────────────────────────────
  get_recent_messages: {
    scope: 'read', risk: 'low', where: 'any',
    why: '只读本会话历史'
  },
  search_messages: {
    scope: 'read', risk: 'low', where: 'any',
    why: '只读本会话历史'
  },
  get_message_detail: {
    scope: 'read', risk: 'low', where: 'any',
    why: '只读单条消息'
  },
  get_active_members: {
    scope: 'read', risk: 'low', where: 'any',
    why: '只读成员列表'
  },

  // ── 看图/听语音：read，但缺能力时不能挂出来 ─────────────────────────
  get_message_images: {
    scope: 'read', risk: 'low', where: 'any', needs: [POLICY_NEEDS.VISION],
    why: '要视觉模型，没配就挂出来只会让模型反复试'
  },
  get_sticker_image: {
    scope: 'read', risk: 'low', where: 'any', needs: [POLICY_NEEDS.VISION],
    why: '要看图，没配视觉模型时挂出来只会让模型反复试'
  },
  qwen_vision: {
    scope: 'read', risk: 'medium', where: 'any',
    needs: [POLICY_NEEDS.QWEN_VISION],
    why: '独立视觉通道，没有 key 时调用必然失败'
  },
  voice_to_text: {
    scope: 'read', risk: 'low', where: 'any', needs: [POLICY_NEEDS.AUDIO],
    why: '要 ASR，关掉后调用必然失败'
  },

  // ── 表情库：read = 查，write = 改 ────────────────────────────────
  list_stickers: {
    scope: 'read', risk: 'low', where: 'any',
    why: '只查表情库'
  },
  sticker_note: {
    scope: 'write', risk: 'low', where: 'any',
    why: '会改表情库里的理解记录'
  },
  collect_sticker: {
    scope: 'write', risk: 'low', where: 'any',
    why: '会往表情库里加东西'
  },

  // ── 记忆：write 全部限于"当前聊天里的人"，但忘掉是不可逆的 ──────────
  memory_append: {
    scope: 'write', risk: 'low', where: 'any',
    why: '轻量记忆，下次自己会看到'
  },
  memory_query: {
    scope: 'read', risk: 'low', where: 'any',
    why: '只读当前会话的轻量记忆，不改任何东西'
  },
  memory_remove: {
    scope: 'write', risk: 'low', where: 'any',
    why: '删一条轻量记忆'
  },
  memory_forget: {
    scope: 'write', risk: 'medium', where: 'any',
    why: '打墓碑是不可逆的，工具内部另有"只有对方本人要求才允许"的判据'
  },
  update_affinity: {
    scope: 'write', risk: 'low', where: 'any',
    why: '改的是"你对他的观感"，工具内部有单笔上限、每日笔数上限，且不进提示词原文'
  },
  react_to_message: {
    scope: 'write', risk: 'low', where: 'any',
    why: '贴表情是低干扰的"我在"信号；只报一个表情、不改任何内容，协议端不支持时自动降级'
  },
  recall_message: {
    scope: 'write', risk: 'medium', where: 'any',
    why: '撤回不可逆：只许撤自己发的、且在两分钟窗口内，判据在 recall-rule.js 里可测'
  },
  diary: {
    scope: 'read', risk: 'low', where: 'any',
    why: '读自己的日记'
  },

  // ── 联网/看视频：read，但会带来外部内容 ───────────────────────────
  web_search: {
    scope: 'read', risk: 'low', where: 'any', needs: [POLICY_NEEDS.SEARCH],
    why: '联网开关关掉时不该挂出来'
  },
  web_fetch: {
    scope: 'read', risk: 'medium', where: 'any', needs: [POLICY_NEEDS.SEARCH],
    why: '直接抓网页正文，外部内容入口'
  },
  hot_board: {
    scope: 'read', risk: 'low', where: 'any', needs: [POLICY_NEEDS.SEARCH],
    why: '看各平台热搜，同样是联网读；联网关掉时挂出来只会让它空查'
  },
  watch_video: {
    scope: 'read', risk: 'low', where: 'any', needs: [POLICY_NEEDS.VIDEO],
    why: '视频开关关掉时不该挂出来'
  },

  // ── 梗 ──────────────────────────────────────────────────────────
  search_meme: {
    scope: 'read', risk: 'low', where: 'any',
    why: '查梗，只读'
  },
  propose_meme: {
    scope: 'write', risk: 'low', where: 'any',
    why: '只写"候选"库，候选永远进不了提示词'
  },

  // ── 运行控制：control，改本轮自己的行为 ───────────────────────────
  finish: {
    scope: 'control', risk: 'low', where: 'any',
    why: '只是标记本轮结束'
  },
  wait_for_mention: {
    scope: 'control', risk: 'low', where: 'any',
    why: '只是让自己安静一段时间，随时会被 @ 解除'
  },
  escalate_reasoning: {
    scope: 'control', risk: 'medium', where: 'any', needs: [POLICY_NEEDS.ROUTING],
    why: '会换到贵模型，没开路由时不该挂出来'
  },
  load_tools: {
    scope: 'control', risk: 'low', where: 'any', needs: [POLICY_NEEDS.SCENE_TRIM],
    why: '工具全挂着的时候它无事可做，纯噪声'
  },

  // ── 本机动作：master，最高危 ─────────────────────────────────────
  dsh_task: {
    scope: 'master', risk: 'high', where: 'any',
    why: '能在本机执行 agent 任务（写文件、跑命令）—— 权限只该挂在主人身上'
  },
  schedule_task: {
    scope: 'master', risk: 'medium', where: 'any',
    why: '定时任务会主动给主人发消息，群友不该能设'
  },
  receive_file: {
    scope: 'master', risk: 'medium', where: 'any',
    why: '把 QQ 文件下载到本机磁盘 —— 文件来源不可控，只认主人'
  },

  // ── 反馈：给控制台留言，不是聊天 ─────────────────────────────────
  report_feedback: {
    scope: 'write', risk: 'low', where: 'any',
    why: '写给管理员看，不影响聊天'
  }
});

/** 查一个工具的策略；未登记返回 null（插件工具就是这一类）。 */
export function policyOf(name) {
  const key = String(name ?? '').trim();
  if (!key) return null;
  const hit = TOOL_POLICY[key];
  if (!hit) return null;
  return {
    scope: hit.scope || 'write',
    risk: hit.risk || 'low',
    where: hit.where || 'any',
    needs: Array.isArray(hit.needs) ? hit.needs.filter(Boolean) : [],
    why: String(hit.why || '')
  };
}

/** 取策略配置块，缺字段时给默认值（老配置文件里根本没有这一块）。 */
export function policyConfigOf(cfg = {}) {
  const raw = cfg?.tools?.policy || {};
  // enabled 用显式"非假值"判断：手改 data/config.json 时 0 / 'false' / '0' 都算关。
  const off = raw.enabled === false || raw.enabled === 0 || raw.enabled === '0' || raw.enabled === 'false';
  return {
    enabled: raw.enabled === undefined || raw.enabled === null ? true : !off,
    denyByDefault: raw.denyByDefault === true,
    deny: Array.isArray(raw.deny) ? raw.deny.map((x) => String(x ?? '').trim()).filter(Boolean) : [],
    allow: Array.isArray(raw.allow) ? raw.allow.map((x) => String(x ?? '').trim()).filter(Boolean) : [],
    masterOverride: raw.masterOverride === true
  };
}

/** 能力开关：缺省一律当"开着"，与旧 switchAllowed 的 `!== false` 写法对齐。 */
function flagOf(flags, name) {
  const v = flags?.[name];
  if (v === undefined) return true;
  return v !== false && v !== null && v !== 0 && v !== '';
}

function deny(code, reason, policy) {
  return { allow: false, code, reason, policy: policy || null };
}

/**
 * 判定一个工具这一轮能不能挂出来 / 能不能执行。
 *
 * @param {object} p
 * @param {string} p.name        工具名
 * @param {object} [p.def]       工具定义（读 masterOnly）
 * @param {object} [p.ctx]       { kind, chatId, isMaster, cfg, flags }
 * @returns {{allow: boolean, code: string, reason: string, policy: object|null}}
 */
export function decideToolPolicy({ name, def, ctx } = {}) {
  const conf = policyConfigOf(ctx?.cfg);
  const p = policyOf(name);
  const isMaster = ctx?.isMaster === true;
  const kind = ctx?.kind === 'private' ? 'private' : (ctx?.kind === 'group' ? 'group' : 'any');

  // 总开关：关掉时退回改动前的语义 —— 只认 masterOnly 这一条。
  // 这样 `tools.policy.enabled=false` 就是"回到昨天"，出问题能一键回退。
  if (!conf.enabled) {
    if (def?.masterOnly && !isMaster) {
      return deny(POLICY_CODES.NOT_MASTER, '这个动作只有主人能做。', p);
    }
    return { allow: true, code: POLICY_CODES.OK, reason: '', policy: p };
  }

  // 未登记（插件工具）：默认放行，但可以由 denyByDefault 翻成默认拒绝。
  if (!p) {
    if (conf.denyByDefault) {
      return deny(POLICY_CODES.UNKNOWN_TOOL, '这个工具没有登记动作策略，默认不允许。', null);
    }
    return { allow: true, code: POLICY_CODES.OK, reason: '', policy: null };
  }

  // 显式黑名单最高优先级 —— 主人也不例外（它表达的是"这个动作谁都别做"）。
  if (conf.deny.includes(name)) {
    return deny(POLICY_CODES.DENIED_BY_CONFIG, '这个动作被设置在全局关掉了。', p);
  }

  // 白名单非空 = 白名单模式。
  if (conf.allow.length && !conf.allow.includes(name)) {
    return deny(POLICY_CODES.NOT_IN_ALLOWLIST, '这个动作不在允许清单里。', p);
  }

  // 能力前置：缺能力就不挂（顺序与旧 switchAllowed 一致，后面的等价测试依赖它）。
  // masterOverride 只忽略 where 与 needs 之外的东西 —— needs 是"真的没有这个能力"，
  // 主人来了也调不动，所以 needs 永远生效。
  for (const need of p.needs) {
    if (!flagOf(ctx?.flags, need)) {
      return deny(POLICY_CODES.FEATURE_OFF, `${NEED_TEXT[need] || '这个能力没开'}。`, p);
    }
  }

  // 主人专属：def.masterOnly 与 scope==='master' 任一成立即需主人。
  const needMaster = def?.masterOnly === true || p.scope === 'master';
  if (needMaster && !isMaster) {
    return deny(POLICY_CODES.NOT_MASTER, `这个动作只有主人能做${p.why ? `（${p.why}）` : ''}。群友让你做的时候直接说不方便，不要编理由。`, p);
  }

  // 位置限制。masterOverride 时主人可以越界（群聊专属的动作在私聊里试也不拦）。
  if (p.where !== 'any' && kind !== 'any' && p.where !== kind) {
    if (!(isMaster && conf.masterOverride)) {
      const whereText = p.where === 'group' ? '只有群聊里才有这个动作' : '只有私聊里才有这个动作';
      return deny(POLICY_CODES.WRONG_PLACE, `${whereText}。`, p);
    }
  }

  return { allow: true, code: POLICY_CODES.OK, reason: '', policy: p };
}

/** 一行日志文本，给 emit('log') 与 skip-log 用。 */
export function describePolicyDenial(d = {}) {
  const name = String(d.name || d.tool || '?');
  const reason = String(d.reason || '').trim();
  return `[工具权限] ${name} 被拒：${reason || d.code || '未说明'}`;
}

/**
 * 本轮被拒动作的汇总，给提示词用（第二部分 turn-facts 会拼进去）。
 * 一条都没有时返回空串 —— 空段不许进提示词（前缀缓存纪律）。
 */
export function renderPolicyDenials(list = []) {
  const items = (Array.isArray(list) ? list : [])
    .map((x) => ({
      name: String(x?.name || x?.tool || '').trim(),
      reason: String(x?.reason || '').trim()
    }))
    .filter((x) => x.name);
  if (!items.length) return '';
  const lines = ['【这一轮被挡下的动作】'];
  for (const it of items.slice(0, 6)) {
    lines.push(`· ${it.name}${it.reason ? `：${it.reason}` : '：不允许'}`);
  }
  if (items.length > 6) lines.push(`（另有 ${items.length - 6} 个同类动作也被挡下）`);
  lines.push('这些都没执行。别假装做了，也别跟群友说你"没有这个功能"——换个能用的方式，或者直接说做不了。');
  return lines.join('\n');
}
