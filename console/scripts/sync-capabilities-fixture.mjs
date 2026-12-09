#!/usr/bin/env node
/**
 * 重新生成 src/lib/capabilities.fixture.json。
 *
 * 演示模式下能力总览页用的是这份离线快照，它必须和真实 /api/capabilities 的
 * 形状一致（工具数量、分组、参数名），否则页面上的「41 个工具」「分组计数」
 * 会慢慢漂移成假的。之前它就漂移过：后端从 34 个工具长到 41 个，快照还停在 34。
 *
 * 用法：node scripts/sync-capabilities-fixture.mjs
 */
import { writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const outFile = path.resolve(here, '../src/lib/capabilities.fixture.json');
const loadFromRepo = (relative) => import(pathToFileURL(path.join(repoRoot, relative)).href);

const { buildToolDefs } = await loadFromRepo('src/tools.js');
const { policyOf } = await loadFromRepo('src/tool-policy.js');

// 与 src/app.js 的 /api/capabilities 保持同一套分组规则。
const GROUP_RULES = [
  ['消息与互动', /^(send_message|send_sticker|send_image|send_file|send_poke|receive_file|list_stickers|get_sticker_image|sticker_note|collect_sticker)$/],
  ['信息获取', /^(get_recent_messages|get_active_members|get_message_detail|get_message_images|web_search|web_fetch|hot_board)$/],
  ['记忆', /^(memory_append|memory_query|memory_remove)$/],
  ['主人专属', /^(dsh_task)$/],
  ['其它', /.*/],
];

const tools = buildToolDefs()
  .filter((def) => def && def.name)
  .map((def) => {
    let group = '其它';
    for (const [name, pattern] of GROUP_RULES) {
      if (pattern.test(def.name)) {
        group = name;
        break;
      }
    }
    const policy = policyOf(def.name);
    return {
      name: def.name,
      group,
      description: String(def.description || '').slice(0, 200),
      masterOnly: !!def.masterOnly,
      params: Object.keys(def.parameters?.properties || {}),
      policy: policy ? { scope: policy.scope, risk: policy.risk, where: policy.where, why: policy.why } : null,
    };
  });

const payload = { total: tools.length, tools };
await writeFile(outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

const byGroup = new Map();
for (const tool of tools) byGroup.set(tool.group, (byGroup.get(tool.group) ?? 0) + 1);
console.log(`写入 ${path.relative(repoRoot, outFile)}：${tools.length} 个工具`);
for (const [group, count] of byGroup) console.log(`  ${group}: ${count}`);
