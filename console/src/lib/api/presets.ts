import type { BrainPreset } from '@/types';
import { demoPresets } from '@/lib/demo-data';
import { asNumber, asRecord, asString } from './primitives';

/**
 * 新接口的数值是唯一事实源；demoPresets 只兼容只回名称的旧后端与演示模式。
 * 配置接口只接受内置 PresetId，因此忽略服务端未知 id，而不是显示一个无法应用的选项。
 */
export function normalizePresets(raw: unknown): BrainPreset[] {
  const value = asRecord(raw);
  const list = Array.isArray(value.presets) ? value.presets : [];
  if (!list.length) return demoPresets;
  return list
    .map((item): BrainPreset | null => {
      const entry = asRecord(item);
      const id = asString(entry.id);
      if (!id) return null;
      const base = demoPresets.find((preset) => preset.id === id);
      if (!base) return null;
      return {
        ...base,
        name: asString(entry.name, base.name),
        description: asString(entry.desc, base.description),
        temperature: asNumber(entry.temperature, base.temperature),
        maxOutputTokens: asNumber(entry.maxOutputTokens, base.maxOutputTokens),
        complexMaxOutputTokens: asNumber(
          entry.complexMaxOutputTokens,
          base.complexMaxOutputTokens,
        ),
        thinkingMode: entry.thinkingMode === 'off' ? 'off' : 'auto',
        maxRounds: asNumber(entry.maxRounds, base.maxRounds),
      };
    })
    .filter((preset): preset is BrainPreset => Boolean(preset));
}
