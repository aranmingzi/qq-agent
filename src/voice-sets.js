// 语音集（训练集）注册表
//
// 背景：用户给的 .7z「语音包」不是成品模型，而是 **训练集**：1150 条 flac + 同名 .lab 标注，
// 合计 100+ 分钟。已经成品化的引擎吃的是权重（gpt-sovits-models/*.pth、diffsinger 声库），
// 训练集是给「需要自己训」的引擎用的（RVC / DDSP-SVC / GPT-SoVITS 微调 / svc）。
//
// 这里只做「认出来 + 报实情」：扫 ENGINE_ROOT/voice-sets/<key>/dataset.json，
// 把条数、分钟数、参考音频、够不够训 RVC 一并吐给 /api/sing 与控制台。
// 真正导入用 tools/voice-set-import.mjs（解压 → 校验 → 抽参考 → 写 dataset.json）。
import fs from 'node:fs';
import path from 'node:path';
import { ENGINE_ROOT } from './config.js';

export const VOICE_SET_ROOT = path.join(ENGINE_ROOT, 'voice-sets');
export const VOICE_SET_MIN_RVC_MINUTES = 10;

let _cache = { at: 0, root: '', data: [] };

/** 读一个 voice-set 的 manifest（读不到就返回 null，不抛）。 */
export function readVoiceSet(key) {
  if (!/^[a-z0-9_-]+$/i.test(String(key || ''))) return null;
  const dir = path.join(VOICE_SET_ROOT, key);
  const file = path.join(dir, 'dataset.json');
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...m, dir, file };
  } catch { return null; }
}

/**
 * 扫全部 voice-set。
 * @param {{fresh?: boolean}} opts
 * @returns {{root: string, count: number, totalMinutes: number, sets: object[]}}
 */
export function scanVoiceSets({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && _cache.data.length && _cache.root === VOICE_SET_ROOT && now - _cache.at < 5000) return shape(_cache.data);
  let dirs = [];
  try {
    dirs = fs.readdirSync(VOICE_SET_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch { dirs = []; }
  const sets = [];
  for (const key of dirs) {
    const m = readVoiceSet(key);
    if (!m) continue;
    const refs = Array.isArray(m.refs) ? m.refs : [];
    const minutes = Number(m.minutes) || 0;
    sets.push({
      key: m.key || key,
      name: m.name || key,
      dir: m.dir,
      clips: Number(m.clips) || 0,
      minutes,
      srDist: m.srDist || {},
      labs: m.labs || { total: 0, missing: 0, empty: 0 },
      refs: refs.length,
      refFiles: refs.map((r) => r.file),
      // 训练就绪度：RVC 官方建议 ≥10 分钟；GPT-SoVITS 微调有标注就能做，但少量数据只能学音色
      training: {
        rvc: { ok: minutes >= VOICE_SET_MIN_RVC_MINUTES, minMinutes: VOICE_SET_MIN_RVC_MINUTES },
        gptSovits: { ok: minutes >= 1 && (m.labs?.total || 0) > 0 },
      },
      builtAt: m.builtAt || '',
    });
  }
  sets.sort((a, b) => b.minutes - a.minutes);
  _cache = { at: now, root: VOICE_SET_ROOT, data: sets };
  return shape(sets);
}

function shape(sets) {
  return {
    root: VOICE_SET_ROOT,
    count: sets.length,
    totalMinutes: +sets.reduce((s, x) => s + (x.minutes || 0), 0).toFixed(1),
    sets,
  };
}

/** 某个角色的 voice-set（可能不存在）。 */
export function voiceSetFor(key) {
  return scanVoiceSets().sets.find((s) => s.key === key) || null;
}

/** 参考音频绝对路径列表（Seed-VC / 试听用；没有就返回空数组）。 */
export function voiceSetRefFiles(key) {
  const s = readVoiceSet(key);
  if (!s || !Array.isArray(s.refs)) return [];
  return s.refs.map((r) => path.join(s.dir, r.file)).filter((p) => { try { return fs.existsSync(p); } catch { return false; } });
}
