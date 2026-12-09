import assert from 'node:assert/strict';
import { BRAIN_PRESETS, presetList, presetPatch } from '../src/brain-presets.js';
import { buildCapabilitiesView, projectToolParameters } from '../src/capabilities-view.js';

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`✓ ${name}`);
}

ok('预设接口返回完整参数，但不泄露内部模型提示', () => {
  const list = presetList();
  assert.equal(list.length, BRAIN_PRESETS.length);
  for (const preset of list) {
    const source = BRAIN_PRESETS.find((item) => item.id === preset.id);
    for (const key of ['temperature', 'maxOutputTokens', 'complexMaxOutputTokens', 'thinkingMode', 'maxRounds']) {
      assert.equal(preset[key], source[key], `${preset.id}.${key}`);
      assert.equal(presetPatch(source)[key], source[key], `${preset.id} 展示值必须等于实际应用值`);
    }
    assert.equal('modelHint' in preset, false);
    assert.equal('complexModelHint' in preset, false);
  }
});

ok('参数投影保留必填、联合类型、oneOf、说明和枚举', () => {
  const parameters = {
    type: 'object',
    properties: {
      messageId: { type: ['integer', 'string'], description: '消息 id' },
      messages: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
      mode: { type: 'string', enum: ['auto', 'manual'], description: '模式' },
      optional: { type: 'boolean' },
    },
    required: ['messageId', 'messages'],
  };
  const before = JSON.stringify(parameters);
  const params = projectToolParameters(parameters);
  assert.deepEqual(params.map((param) => param.name), ['messageId', 'messages', 'mode', 'optional']);
  assert.deepEqual(params[0], { name: 'messageId', required: true, type: 'integer | string', description: '消息 id' });
  assert.deepEqual(params[1], { name: 'messages', required: true, type: 'string | array' });
  assert.deepEqual(params[2], { name: 'mode', required: false, type: 'string', description: '模式', options: ['auto', 'manual'] });
  assert.deepEqual(params[3], { name: 'optional', required: false, type: 'boolean' });
  assert.equal(JSON.stringify(parameters), before, '投影不得修改工具原 Schema');
});

ok('能力投影按既有规则分组并白名单化策略', () => {
  const view = buildCapabilitiesView({
    defs: [
      { name: 'send_message', description: '发消息', parameters: { properties: {} }, execute() {} },
      { name: 'memory_query', description: '查记忆', parameters: { properties: {} } },
      { name: 'plugin_custom', description: '插件', parameters: { properties: {} } },
      null,
    ],
    config: {},
    scheduled: { count: 0, items: [] },
    hasAnyKey: false,
    policyOf: (name) => name === 'send_message'
      ? { scope: 'write', risk: 'medium', where: 'any', why: '会发消息', internal: '不下发' }
      : null,
  });
  assert.deepEqual(view.tools.map((tool) => tool.group), ['消息与互动', '记忆', '其它']);
  assert.deepEqual(view.tools[0].policy, { scope: 'write', risk: 'medium', where: 'any', why: '会发消息' });
  assert.equal(view.tools[2].policy, null);
  assert.equal('execute' in view.tools[0], false);
  assert.equal(view.total, 3);
});

ok('功能投影不携带人设正文、密钥或环境变量', () => {
  const view = buildCapabilitiesView({
    defs: [],
    config: {
      customPersonas: [{ name: '小Q', roleText: 'PRIVATE_PROMPT', apiKey: 'PRIVATE_KEY' }],
      identityModes: { normal: { label: '常态', enter: ['进入'], exit: ['退出'] } },
      personaModes: { normal: true },
      webSearch: { enabled: true, provider: 'anysearch' },
    },
    scheduled: { count: 1, items: ['每天问候'] },
    hasAnyKey: false,
  });
  const serialized = JSON.stringify(view);
  assert.equal(serialized.includes('PRIVATE_PROMPT'), false);
  assert.equal(serialized.includes('PRIVATE_KEY'), false);
  assert.equal(serialized.includes('ANYSEARCH_API_KEY'), false);
  assert.deepEqual(view.features.customPersonas, ['小Q']);
  assert.equal(view.features.search.effective, 'AnySearch（未配置 key，会失败）');
  assert.deepEqual(view.features.scheduled, { count: 1, items: ['每天问候'] });
});

console.log(`\n控制台契约：${passed} 项通过`);
