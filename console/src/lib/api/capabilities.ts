import type { Capabilities, ToolParam, ToolPolicy } from '@/types';
import { asNumber, asRecord, asString } from './primitives';

function normalizeParam(param: unknown): ToolParam {
  // 老版本后端只回参数名，继续可读；新版本回完整 JSON Schema 投影。
  if (typeof param === 'string') {
    return { name: param, type: undefined, required: undefined, description: undefined };
  }
  const record = asRecord(param);
  const options = Array.isArray(record.options)
    ? record.options.filter(
        (option): option is string | number | boolean =>
          ['string', 'number', 'boolean'].includes(typeof option),
      )
    : undefined;
  return {
    name: asString(record.name),
    type: record.type == null ? undefined : String(record.type),
    required: typeof record.required === 'boolean' ? record.required : undefined,
    description: asString(record.description) || undefined,
    options: options?.length ? options : undefined,
  };
}

export function normalizeCapabilities(raw: unknown): Capabilities {
  const value = asRecord(raw);
  const features = asRecord(value.features);
  const search = asRecord(features.search);
  const scheduled = asRecord(features.scheduled);
  const tools = Array.isArray(value.tools)
    ? value.tools.map((item) => {
        const entry = asRecord(item);
        const policyRaw = asRecord(entry.policy);
        const policyScope = asString(policyRaw.scope);
        const policyRisk = asString(policyRaw.risk);
        const policyWhere = asString(policyRaw.where);
        return {
          name: asString(entry.name),
          group: asString(entry.group, '其它'),
          description: asString(entry.description),
          masterOnly: Boolean(entry.masterOnly),
          params: Array.isArray(entry.params) ? entry.params.map(normalizeParam) : [],
          policy: policyScope
            ? {
                scope: policyScope as ToolPolicy['scope'],
                risk: (policyRisk || 'low') as ToolPolicy['risk'],
                where: (policyWhere || 'any') as ToolPolicy['where'],
                why: asString(policyRaw.why),
              }
            : null,
        };
      })
    : [];

  return {
    total: asNumber(value.total, tools.length),
    tools,
    features: {
      identityModes: Array.isArray(features.identityModes)
        ? features.identityModes.map((mode) => {
            // 兼容老接口的 id 列表和当前接口的 { id, label, ... } 列表。
            const record = asRecord(mode);
            return asString(record.label, asString(record.id, asString(mode)));
          })
        : [],
      kb: asString(features.kb, 'missing'),
      search: {
        enabled: Boolean(search.enabled),
        provider: asString(search.provider, 'auto'),
        anysearchAvailable: Boolean(search.anysearchAvailable),
        effective: asString(search.effective, '—'),
      },
      scheduled: {
        count: asNumber(scheduled.count),
        items: Array.isArray(scheduled.items) ? scheduled.items : [],
      },
    },
  };
}
