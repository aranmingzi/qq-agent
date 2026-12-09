/**
 * /api/capabilities 的只读投影。
 *
 * 路由负责收集 tools/config/scheduled，这里只负责白名单与展示契约：
 * - 不把 execute、处理器上下文或完整配置交给浏览器；
 * - 参数元数据直接来自 JSON Schema，前端不再猜类型和必填项；
 * - 进程环境变量只投影成 hasAnyKey 布尔值，不进入这个模块。
 */

const GROUP_RULES = [
  ['消息与互动', /^(send_message|send_sticker|send_image|send_file|send_poke|receive_file|list_stickers|get_sticker_image|sticker_note|collect_sticker)$/],
  ['信息获取', /^(get_recent_messages|get_active_members|get_message_detail|get_message_images|web_search|web_fetch|hot_board)$/],
  ['记忆', /^(memory_append|memory_query|memory_remove)$/],
  ['主人专属', /^(dsh_task)$/],
  ['其它', /.*/],
];

const asRecord = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

function declaredType(schema) {
  const direct = Array.isArray(schema.type) ? schema.type : [schema.type];
  const variants = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : (Array.isArray(schema.anyOf) ? schema.anyOf : []);
  const nested = variants.flatMap((variant) => {
    const type = asRecord(variant).type;
    return Array.isArray(type) ? type : [type];
  });
  return [...new Set([...direct, ...nested].filter((type) => typeof type === 'string' && type))]
    .join(' | ');
}

/** 把 JSON Schema 投影成控制台可消费的参数清单，不修改原 Schema。 */
export function projectToolParameters(parameters) {
  const schema = asRecord(parameters);
  const properties = asRecord(schema.properties);
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  return Object.entries(properties).map(([name, raw]) => {
    const rule = asRecord(raw);
    const projected = { name, required: required.has(name) };
    const type = declaredType(rule);
    const description = String(rule.description || '').trim().slice(0, 240);
    if (type) projected.type = type;
    if (description) projected.description = description;
    if (Array.isArray(rule.enum)) {
      const options = rule.enum.filter((value) => ['string', 'number', 'boolean'].includes(typeof value));
      if (options.length) projected.options = options;
    }
    return projected;
  });
}

function projectTool(definition, policyOf) {
  const name = String(definition.name);
  const group = GROUP_RULES.find(([, pattern]) => pattern.test(name))?.[0] || '其它';
  const policy = policyOf(name);
  return {
    name,
    group,
    description: String(definition.description || '').slice(0, 200),
    masterOnly: Boolean(definition.masterOnly),
    params: projectToolParameters(definition.parameters),
    policy: policy
      ? { scope: policy.scope, risk: policy.risk, where: policy.where, why: policy.why }
      : null,
  };
}

function searchFeature(config, hasAnyKey) {
  const provider = String(config.webSearch?.provider || 'auto');
  return {
    enabled: config.webSearch?.enabled !== false,
    provider,
    anysearchAvailable: hasAnyKey,
    effective: provider === 'bing'
      ? 'Bing 网页抓取'
      : (provider === 'anysearch'
        ? (hasAnyKey ? 'AnySearch' : 'AnySearch（未配置 key，会失败）')
        : (hasAnyKey ? 'AnySearch（失败自动回退 Bing）' : 'Bing（未配置 AnySearch key）')),
  };
}

/**
 * 生成完整响应。所有运行时服务都通过参数注入，保证这里是可单测的纯投影层。
 */
export function buildCapabilitiesView({
  defs,
  config,
  scheduled,
  hasAnyKey,
  policyOf = () => null,
}) {
  const cfg = asRecord(config);
  const tools = (Array.isArray(defs) ? defs : [])
    .filter((definition) => definition && definition.name)
    .map((definition) => projectTool(definition, policyOf));
  const customPersonas = Array.isArray(cfg.customPersonas) ? cfg.customPersonas : [];
  return {
    tools,
    total: tools.length,
    features: {
      identityModes: Object.entries(asRecord(cfg.identityModes)).map(([id, value]) => ({
        id,
        label: asRecord(value).label || id,
        enter: asRecord(value).enter || [],
        exit: asRecord(value).exit || [],
      })),
      personaModes: asRecord(cfg.personaModes),
      customPersonas: customPersonas.map((persona) => asRecord(persona).name).filter(Boolean),
      search: searchFeature(cfg, Boolean(hasAnyKey)),
      scheduled,
    },
  };
}
