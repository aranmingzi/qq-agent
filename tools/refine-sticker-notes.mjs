// 表情 localNote 精修：把识图模型给的那句「场景=聊天表情包/斗图」这种废话，
// 换成**具体聊天情境**。
//
// 为什么值得单独跑一趟
// --------------------
// 提示词里的【表情包】段只给模型看 desc + localNote + tags，场景索引是按 tag 数的。
// 识图模型很会描述画面（desc 够用），但一到「什么时候该甩这张」就写套话；
// 80 张全是「场景=表情包互动」，等于这 80 条笔记在选图时提供零信息，
// 挑图又退回「看谁名字眼熟」 —— 那正是自锁的前身。
//
// 用哪个模型：DeepSeek 文本（官方直连，思考必须显式关掉，否则 content 为空）。
// 为什么批量：一条一句、10 条一轮，80 条约 8 轮，几毛钱；单条跑 80 轮是白等。
//
// 用法：
//   node tools/refine-sticker-notes.mjs --prefix=dsn [--all] [--batch=10] [--dry]
//   默认只改「场景里带表情包/斗图/聊天」这类套话的条目；--all 全部重写。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ROOT, getConfig } from '../src/config.js';
import { loadStickerStore, saveStickerStore, canonicalScenes } from '../src/stickers.js';

const argv = process.argv.slice(2);
const flag = (name, dflt = '') => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const PREFIX = flag('prefix', 'dsn');
const BATCH = Math.max(1, Math.min(20, Number(flag('batch', '10')) || 10));
const ALL = argv.includes('--all');
const DRY = argv.includes('--dry');

const GENERIC = /场景\s*[=＝]\s*[^；;，,]*?(表情包|斗图|聊天|互动|互动时)/;

function textProvider() {
  const cfg = getConfig();
  const providers = Array.isArray(cfg.providers) ? cfg.providers : Object.values(cfg.providers || {});
  const ds = providers.find((p) => /api\.deepseek\.com/i.test(String(p?.baseURL || '')));
  const apiKey = String(ds?.apiKey || process.env.DEEPSEEK_API_KEY || '').trim();
  const model = String(flag('model', 'deepseek-flash')).trim();
  if (!apiKey) throw new Error('没找到 DeepSeek Key（providers 里 api.deepseek.com 那条）');
  return { baseUrl: 'https://api.deepseek.com', apiKey, model };
}

async function callText({ baseUrl, apiKey, model }, prompt) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 1400,
      stream: false,
      // 不显式关思考 = token 全烧在 reasoning，content 是空串（见 src/thinking-dialect.js）
      thinking: { type: 'disabled' }
    }),
    signal: AbortSignal.timeout(120000)
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status}：${String(payload?.error?.message ?? '').slice(0, 200)}`);
  const text = String(payload?.choices?.[0]?.message?.content ?? '').trim();
  if (!text) throw new Error('返回空正文（思考没关掉时会这样）');
  return text;
}

function buildPrompt(items) {
  return [
    '你在给 QQ 表情包写「用法笔记」，读的人是另一个 AI：她要靠这句笔记决定什么时候甩这张图。',
    '每条输出格式固定：情绪=…；场景=…（总长不超过 40 字，全中文，不要引号不要序号）',
    '场景必须是**具体聊天情境**：谁说了什么、她在回什么话的时候用。',
    '禁止写「表情包互动」「聊天斗图」「日常聊天」这类废话场景 —— 那种等于没写。',
    '只输出一个 JSON 数组，元素形如 {"id":"dsn_001","localNote":"情绪=…；场景=…"}，不要代码块。',
    '',
    '表情清单：',
    ...items.map((e, i) => `${i + 1}. id=${e.id}｜画面：${String(e.desc || '').slice(0, 90)}｜标签：${(e.tags || []).join('/')}｜原笔记：${e.localNote || '（无）'}`)
  ].join('\n');
}

function parseJsonArray(text) {
  const body = (/\[[\s\S]*\]/.exec(text) || [])[0] || '';
  if (!body) throw new Error('没找到 JSON 数组');
  return JSON.parse(body);
}

async function main() {
  const all = loadStickerStore();
  const targets = all.filter((e) => e.id.startsWith(PREFIX)
    && (ALL || GENERIC.test(String(e.localNote || '')) || !String(e.localNote || '').trim()));
  if (!targets.length) return console.log(`[notes] ${PREFIX} 没有需要精修的条目`);
  console.log(`[notes] 待精修 ${targets.length} 条，每轮 ${BATCH} 条`);
  const provider = textProvider();
  console.log(`[notes] 文本模型 ${provider.model}`);

  let wrote = 0;
  for (let i = 0; i < targets.length; i += BATCH) {
    const items = targets.slice(i, i + BATCH);
    let arr = null;
    for (let attempt = 1; attempt <= 2 && !arr; attempt += 1) {
      try {
        arr = parseJsonArray(await callText(provider, buildPrompt(items)));
      } catch (error) {
        if (attempt === 2) console.warn(`[notes] 第 ${i / BATCH + 1} 轮失败：${error?.message ?? error}`);
        else await new Promise((s) => setTimeout(s, 1200));
      }
    }
    if (!Array.isArray(arr)) continue;
    for (const row of arr) {
      const id = String(row?.id || '').trim();
      const note = String(row?.localNote || row?.note || '').trim()
        .replace(/^["'「]|["'」]$/g, '')
        .slice(0, 60);
      if (!id || !note) continue;
      const hit = items.find((e) => e.id === id);
      if (!hit) continue;
      if (note === hit.localNote) continue;
      console.log(`[notes] ${id}: ${hit.localNote || '(空)'} → ${note}`);
      hit.localNote = note;
      hit.updatedAt = new Date().toISOString();
      wrote += 1;
    }
    console.log(`[notes] 进度 ${Math.min(i + BATCH, targets.length)}/${targets.length}`);
  }

  if (DRY) return console.log(`[notes] --dry：改了 ${wrote} 条，不写库`);
  if (!wrote) return console.log('[notes] 没有变化');
  const storeFile = path.join(DATA_DIR, 'stickers.json');
  const backup = `${storeFile}.bak-notes-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(storeFile, backup);
  saveStickerStore(all);
  console.log(`[notes] 写入 ${wrote} 条；备份 ${path.basename(backup)}；库 ${all.length} 条`);
  // 抽查几条规范词覆盖（改完顺手看一眼场景索引还认不认）
  const sample = all.filter((e) => e.id.startsWith(PREFIX)).slice(0, 5)
    .map((e) => `${e.id} [${(e.tags || []).join('/')}] ${e.localNote}`);
  console.log(sample.join('\n'));
  void ROOT; void canonicalScenes;
}

main().catch((e) => { console.error('[notes] 失败：', e); process.exitCode = 1; });