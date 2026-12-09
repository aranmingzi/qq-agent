// 表情包整包导入：把一个目录里的 GIF/图片表情批量识图 + 写进 data/stickers.json。
//
// 为什么要有这个脚本
// ------------------
// 以前加表情包是手工一条条写 desc/localNote/tags（data/dayu-tags-batch*.json 那三批 149 张），
// 几十张还行，整包 80 张就是纯体力活，而且漏标的图在「按场景检索」里等于不存在：
// 模型只会看到 id 和空描述，选不准，最后永远糊那两三张有描述的。这里把拆帧识图
// （src/gif-frames.js + src/vision-client.js，与线上同一套）和写库（src/stickers.js）
// 串成一条命令，保证新包的字段口径和旧库完全一致。
//
// 三条纪律（都是被坑出来的）
// -------------------------
// ① 发送上限是硬约束：sender.#stickerSource 只肯把 ≤4MB 的本地副本转 base64，
//    超了会退回 url —— 而本地包的 url 是空的，于是那张图**永远发不出去**，
//    还不会报错，只在 send_sticker 里静默失败。所以入库前先压到 3.8MB 以内。
// ② 识图结果落缓存（_scratch/<prefix>-captions.json）：识图要钱，重跑脚本
//    只补没识过的，不重跑已经识过的。
// ③ 按 md5 去重：同一个包导两次不该变成两份；但 id 撞了不清空别人的笔记 ——
//    已存在且 md5 相同的条目原样保留。
//
// 用法：
//   node tools/import-sticker-pack.mjs --dir=data/sticker-files/dsn --prefix=dsn --label=DS娘
//   可选：--limit=3 先小样试跑；--dry 只识图不写库；--concurrency=4
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, ROOT } from '../src/config.js';
import { loadStickerStore, saveStickerStore, normalizeStickerEntry, STICKER_FILES_DIR,
  isStickerSendable } from '../src/stickers.js';
import { splitGifFrames, gifInfo } from '../src/gif-frames.js';
import { resolveFfmpeg, runProcToFile } from '../src/media-tools.js';
import { analyzeWithVision, visionRoute } from '../src/vision-client.js';

const argv = process.argv.slice(2);
const flag = (name, dflt = '') => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const DIR = flag('dir', 'data/sticker-files/dsn');
const PREFIX = flag('prefix', 'dsn');
const LABEL = flag('label', PREFIX);
const LIMIT = Math.max(0, Number(flag('limit', '0')) || 0);
const CONC = Math.max(1, Math.min(8, Number(flag('concurrency', '4')) || 4));
const DRY = argv.includes('--dry');
// sender.#stickerSource 只肯把 ≤4MB 的本地副本转 base64（超了就退回 url，而本地包 url 是空的
// → 静默发不出去）。所以判定线就是 4MB 硬上限；压的时候多压一点，别卡在边界上。
const SEND_CAP = 4 * 1024 * 1024;
const MAX_BYTES = Math.floor(SEND_CAP * 0.95);

const absDir = path.isAbsolute(DIR) ? DIR : path.join(ROOT, DIR);
const cacheFile = path.join(ROOT, '_scratch', `${PREFIX}-captions.json`);

const SCENE_WORDS = ['夸赞', '自夸', '嘲讽', '怼人', '无语', '大笑', '开心', '害羞', '撒娇', '委屈',
  '哭', '震惊', '疑惑', '拒绝', '同意', '鼓励', '摆烂', '困', '吃瓜', '害怕',
  '打招呼', '道别', '道谢', '道歉', '吐槽', 'AI话题', '穷', '催促', '装傻', '嫌弃'];

function md5Of(file) {
  return crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

function loadCache() {
  try { return JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { return {}; }
}
function saveCache(obj) {
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(obj, null, 2));
}

const PROMPT = [
  '这是同一张 QQ 表情包动图的 3 个关键帧（前 / 中 / 后），不是三张不同的图。',
  '用中文说清楚：画面里是谁或什么形象、在做什么动作、什么表情，以及图上有没有文字（有就照抄原话）。',
  '只输出一行 JSON，不要代码块、不要解释：',
  '{"desc":"不超过100字的画面描述","note":"情绪=…；场景=…","tags":["…","…"]}',
  `tags 优先从这些词里挑 2-4 个：${SCENE_WORDS.join(' ')}。`
].join('\n');

/** 识图 → {desc, note, tags}；失败重试一次，再失败给一条能用的兜底。 */
async function caption(file, name) {
  const buf = fs.readFileSync(file);
  const info = gifInfo(buf);
  const want = info && info.frames > 1 ? 3 : 1;
  const { frames } = await splitGifFrames(buf, { maxFrames: want });
  // 拆帧失败（没 ffmpeg / 结构怪）就退回原图：视觉模型读不了 gif，但有时能读——至少别整条丢。
  const dataUrls = frames.length
    ? frames.map((b) => `data:image/jpeg;base64,${b.toString('base64')}`)
    : [`data:image/gif;base64,${buf.toString('base64')}`];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const r = await analyzeWithVision({ dataUrls, prompt: PROMPT, kind: 'sticker' });
      const text = String(r.text || '').trim();
      const jsonText = (/[{\[][\s\S]*[}\]]/.exec(text) || [])[0] || text;
      const parsed = JSON.parse(jsonText);
      const tags = (Array.isArray(parsed.tags) ? parsed.tags : [])
        .map((t) => String(t ?? '').trim()).filter(Boolean).slice(0, 8);
      return {
        desc: String(parsed.desc || '').trim().slice(0, 160),
        note: String(parsed.note || '').trim().slice(0, 160),
        tags,
        provider: r.provider,
        frames: frames.length
      };
    } catch (error) {
      if (attempt === 2) return { desc: `${LABEL} 表情 ${name}（识图失败，待人工补描述）`, note: '', tags: [], provider: '', frames: frames.length, error: String(error?.message ?? error) };
      await new Promise((s) => setTimeout(s, 1500));
    }
  }
}

/** 超上限的动图压到 3.8MB 以内：先降帧率/尺寸，不够再降，最多三档。 */
async function shrinkIfNeeded(file, name) {
  const before = fs.statSync(file).size;
  if (before <= SEND_CAP) return { changed: false, before, after: before };
  const ff = resolveFfmpeg();
  if (!ff) return { changed: false, before, after: before, error: 'ffmpeg 缺失' };
  const tiers = [
    { fps: 12, w: 400 },
    { fps: 10, w: 320 },
    { fps: 8, w: 260 }
  ];
  const out = path.join(path.dirname(file), `${PREFIX}-shrunk-${name}`);
  for (const t of tiers) {
    const vf = `fps=${t.fps},scale=w='min(${t.w}\\,iw)':h=-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`;
    // 走 stdout 管道落盘（见 media-tools.runProcToFile：子进程直写某些目录会被宿主拒）
    const r = await runProcToFile(ff, ['-y', '-v', 'error', '-i', file, '-vf', vf, '-loop', '0', '-f', 'gif', 'pipe:1'], out,
      { timeoutMs: 180000 });
    if (r.code !== 0) {
      try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
      continue;
    }
    const size = fs.existsSync(out) ? fs.statSync(out).size : 0;
    if (size > 0 && size <= MAX_BYTES) {
      fs.copyFileSync(out, file);
      try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
      return { changed: true, before, after: size, tier: `${t.fps}fps/${t.w}px` };
    }
    try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
  }
  return { changed: false, before, after: before, error: '压缩三档都没压到上限以内' };
}

async function main() {
  if (!fs.existsSync(absDir)) throw new Error(`目录不存在：${absDir}`);
  let files = fs.readdirSync(absDir)
    .filter((f) => /\.(gif|png|jpe?g|webp)$/i.test(f) && !f.startsWith(PREFIX + '-shrunk-'))
    .sort();
  if (LIMIT) files = files.slice(0, LIMIT);
  console.log(`[pack] 目录 ${path.relative(ROOT, absDir)}：${files.length} 个文件`);
  console.log(`[pack] 识图路由 ${JSON.stringify(visionRoute({ kind: 'sticker' }))}`);

  // ① 压缩超限的（发送链路的硬约束，见文件头 ① ）
  const shrink = {};
  for (const f of files) {
    const r = await shrinkIfNeeded(path.join(absDir, f), f);
    if (r.changed) {
      shrink[f] = r;
      console.log(`[pack] 压缩 ${f}: ${(r.before / 1048576).toFixed(2)}MB → ${(r.after / 1048576).toFixed(2)}MB（${r.tier}）`);
    } else if (r.error) {
      console.warn(`[pack] ⚠ ${f} 压缩失败：${r.error}（发送会失败，需要人工处理）`);
    }
  }

  // ② 识图（带缓存 + 有限并发）
  const cache = loadCache();
  let done = 0;
  const results = new Map();
  const queue = [...files];
  const worker = async () => {
    while (queue.length) {
      const f = queue.shift();
      if (!f) return;
      const key = `${PREFIX}/${f}`;
      if (cache[key] && cache[key].desc && !cache[key].error) {
        results.set(f, cache[key]);
        done += 1;
        continue;
      }
      const cap = await caption(path.join(absDir, f), f);
      cache[key] = cap;
      saveCache(cache);
      results.set(f, cap);
      done += 1;
      console.log(`[pack] 识图 ${done}/${files.length} ${f} → ${cap.desc.slice(0, 48)}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, files.length) }, worker));

  // ③ 写库
  const entries = loadStickerStore();
  const byMd5 = new Map(entries.filter((e) => e.md5).map((e) => [e.md5, e]));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const now = new Date().toISOString();
  const added = [];
  const skipped = [];
  for (const f of files) {
    const file = path.join(absDir, f);
    const md5 = md5Of(file);
    if (byMd5.has(md5)) { skipped.push(`${f} 已存在(${byMd5.get(md5).id})`); continue; }
    const id = path.basename(f, path.extname(f));
    if (byId.has(id)) { skipped.push(`${f} id 冲突(${id})`); continue; }
    const cap = results.get(f) || {};
    const entry = normalizeStickerEntry({
      id,
      resId: id,
      url: '',
      localPath: file,
      md5,
      desc: cap.desc || `${LABEL} 表情 ${id}`,
      localNote: cap.note || '',
      tags: cap.tags || [],
      usage: '',
      source: 'manual',
      createdAt: now,
      updatedAt: now
    });
    if (!entry) { skipped.push(`${f} 条目非法`); continue; }
    entries.push(entry);
    byId.set(id, entry);
    byMd5.set(md5, entry);
    added.push(entry);
  }

  const bad = added.filter((e) => !isStickerSendable(e));
  console.log(`[pack] 新增 ${added.length} 条，跳过 ${skipped.length} 条，不可发送 ${bad.length} 条`);
  if (skipped.length) console.log('[pack] 跳过详情：', skipped.join(' | '));
  if (bad.length) console.log('[pack] ⚠ 不可发送：', bad.map((e) => e.id).join(', '));

  if (DRY) {
    console.log('[pack] --dry：不写库');
    console.log(JSON.stringify(added.slice(0, 3), null, 2));
    return;
  }
  const storeFile = path.join(DATA_DIR, 'stickers.json');
  const backup = `${storeFile}.bak-pack-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(storeFile, backup);
  saveStickerStore(entries);
  console.log(`[pack] 库 ${backup.replace(/\\/g, '/').split('/').pop()} 已备份；stickers.json 现在 ${entries.length} 条`);
}

main().catch((e) => { console.error('[pack] 失败：', e); process.exitCode = 1; });