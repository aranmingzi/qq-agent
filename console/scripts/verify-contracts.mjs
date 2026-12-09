import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const server = await createServer({
  root,
  logLevel: 'error',
  appType: 'custom',
  server: { middlewareMode: true },
});

try {
  const { normalizePresets } = await server.ssrLoadModule('/src/lib/api/presets.ts');
  const { normalizeCapabilities } = await server.ssrLoadModule(
    '/src/lib/api/capabilities.ts',
  );

  const current = normalizePresets({
    presets: [
      {
        id: 'balanced',
        name: '服务端均衡',
        desc: '参数完全由接口提供',
        temperature: 1.1,
        maxOutputTokens: 1234,
        complexMaxOutputTokens: 2345,
        thinkingMode: 'off',
        maxRounds: 9,
      },
    ],
  });
  assert.deepEqual(current, [
    {
      id: 'balanced',
      name: '服务端均衡',
      description: '参数完全由接口提供',
      temperature: 1.1,
      maxOutputTokens: 1234,
      complexMaxOutputTokens: 2345,
      thinkingMode: 'off',
      maxRounds: 9,
    },
  ]);
  assert.equal(normalizePresets({ presets: [] }).length, 4, '空列表走演示回退');

  const legacy = normalizePresets({ presets: [{ id: 'fast', name: '旧版极速' }] });
  assert.equal(legacy[0].name, '旧版极速');
  assert.equal(typeof legacy[0].temperature, 'number', '旧接口保留数值回退');
  assert.deepEqual(
    normalizePresets({ presets: [{ id: 'unknown', name: '不可应用' }] }),
    [],
    '配置接口不接受的预设不出现在选项中',
  );
  console.log('✓ 预设新字段优先、旧接口回退、未知 id 安全忽略');

  const capabilities = normalizeCapabilities({
    tools: [
      {
        name: 'music_download',
        group: '娱乐',
        description: '下载音乐',
        params: [
          {
            name: 'quality',
            type: 'integer | string',
            required: true,
            description: '音质或兼容模式',
            options: [320, '128k'],
          },
          'legacyParam',
        ],
        policy: { scope: 'none', risk: 'low', where: 'any', why: '只读' },
      },
    ],
    features: {
      identityModes: [{ id: 'default', label: '默认人格' }, 'legacyMode'],
      kb: 'ready',
      search: { enabled: true, provider: 'auto', effective: 'bing' },
      scheduled: { count: 0, items: [] },
    },
  });
  assert.equal(capabilities.total, 1);
  assert.deepEqual(capabilities.tools[0].params[0], {
    name: 'quality',
    type: 'integer | string',
    required: true,
    description: '音质或兼容模式',
    options: [320, '128k'],
  });
  assert.deepEqual(capabilities.tools[0].params[1], {
    name: 'legacyParam',
    type: undefined,
    required: undefined,
    description: undefined,
  });
  assert.deepEqual(capabilities.features.identityModes, ['默认人格', 'legacyMode']);
  console.log('✓ 能力完整参数、旧字符串参数与人格对象列表均可归一化');
} finally {
  await server.close();
}
