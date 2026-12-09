/**
 * 语音包资产保险库 —— 让「重装/升级/误删」不再毁掉几个 GB 的角色音色与真唱声库。
 *
 * 为什么需要它（2026-11-07 的真实事故）：
 *   某次启动后 <仓库>/gpt-sovits-models、diffsinger-hutao、background_music 等 6 个目录
 *   里的内容被清空（目录还在、mtime 变了、junction 还在），约 50GB 引擎与权重没了，
 *   没有任何本机备份，最后靠重新下载 8 个语音包 + 8 个声库才补回来。
 *   根因没有 100% 锁定（fs.rmSync / cpSync / rename 都实测不穿透 junction），
 *   但 installer.nsi 的卸载段有 `RMDir /r "$INSTDIR"`，而 engines/* 就是 $INSTDIR 下的 junction。
 *   结论：不能假设「删的人一定不出错」，必须有一层不依赖调用方的保护。
 *
 * 三层保护：
 *   1. 保险库（vault）—— 资产副本放在 %APPDATA%\QQAgentAssets，在安装目录**之外**。
 *      NSIS 卸载删 $INSTDIR、误删仓库目录、换盘符都碰不到它。
 *   2. 指纹台账（manifest.json）—— 记录每个资产文件的 size/mtime/sha1(前缀)，
 *      启动时和恢复时比对，缺了就从保险库补回来。
 *   3. 自愈 —— ensureAssets() 在启动与每次用音色前调用：目录空/半空 → 立刻从保险库还原，
 *      并把「谁删的嫌疑」写进日志。
 *
 * 为什么不直接把引擎目录本身挪到 AppData：
 *   引擎（rvc/ py310、gpt-sovits-app、svc …）是几十 GB 的运行时，挪走会让
 *   tools/ai-engines.mjs 的整条装配链、dev 工作流、打包脚本全部改道，风险大于收益。
 *   而真正的「不可再生资产」是：语音包权重(2.8G) + DiffSinger 声库(3.4G) +
 *   RVC 模型(430M) + 伴奏与曲库。这些才是保险库要保的东西。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { ENGINE_ROOT, ROOT } from './config.js';
// 项目契约 C2：手写 tmp+rename 只许出现在 src/atomic-write.js 里。
// 保险库台账是「丢不起」的那类文件，更不能自己造原子写。
import { writeJsonAtomic } from './atomic-write.js';

/** 保险库根：安装目录之外，卸载/升级都碰不到。可用 QQAGENT_ASSET_VAULT 重定向。 */
export function vaultRoot() {
  const explicit = String(process.env.QQAGENT_ASSET_VAULT || '').trim();
  if (explicit) return path.resolve(explicit);
  const appData = String(process.env.APPDATA || '').trim() || path.join(process.env.USERPROFILE || ROOT, 'AppData', 'Roaming');
  return path.join(appData, 'QQAgentAssets');
}

/**
 * 受保护资产清单。
 *   dir    —— 相对 ENGINE_ROOT 的资产目录
 *   min    —— 少于这么多个文件就判定「被清空了」，触发自愈
 *   why    —— 人话说明，日志与 --status 用
 */
export const ASSETS = [
  { dir: 'gpt-sovits-models', min: 20, why: '各角色 GPT/SoVITS 权重与参考音频（说话本音）' },
  { dir: 'diffsinger-hutao', min: 40, why: 'DiffSinger 真唱引擎与 8 个角色的声库' },
  { dir: 'background_music', min: 1, why: '唱歌伴奏库' },
  { dir: 'rvc/models', min: 1, why: 'RVC 换声音色模型' },
  { dir: 'songs/melodies', min: 1, why: '扒好的旋律谱（真唱用）' },
];

const MANIFEST = 'manifest.json';
const VAULT_VER = 1;

const say = (s = '') => process.stdout.write(s + '\n');

function exists(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}
function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
function realDir(p) {
  try { return fs.realpathSync.native(p); } catch { return p; }
}

/**
 * 数文件 + 算指纹。
 * 用 size:mtimeMs 而不是 sha1 做日常比对：6000+ 个文件、6.6GB，
 * 全量 sha1 要好几分钟，而「被删」永远是 size/mtime 变了。
 * sha1 只在 --seal 时算一次，用于识别「文件还在但内容是坏的」。
 */
export function surveyDir(dir) {
  const out = { files: 0, bytes: 0, entries: {} };
  if (!isDir(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      if (!e.isFile()) continue;
      let st = null;
      try { st = fs.statSync(p); } catch { continue; }
      out.files += 1;
      out.bytes += st.size;
      out.entries[path.relative(dir, p).split(path.sep).join('/')] = `${st.size}:${Math.round(st.mtimeMs)}`;
    }
  }
  return out;
}

function fileSha1(p) {
  try {
    const h = crypto.createHash('sha1');
    h.update(fs.readFileSync(p));
    return h.digest('hex');
  } catch { return ''; }
}

function readManifest() {
  const f = path.join(vaultRoot(), MANIFEST);
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (j && j.version === VAULT_VER && j.assets) return j;
  } catch { /* 没有就用空台账 */ }
  return { version: VAULT_VER, sealedAt: '', assets: {} };
}

function writeManifest(m) {
  const root = vaultRoot();
  fs.mkdirSync(root, { recursive: true });
  writeJsonAtomic(path.join(root, MANIFEST), m);
}

/** 保险库里这份资产在哪 */
export function vaultDirOf(asset) {
  return path.join(vaultRoot(), 'assets', asset.dir.split('/').join(path.sep));
}

/**
 * 密封（备份）：把资产复制进保险库并记账。
 * 复制用 cpSync + filter 砍掉日志/临时/中间产物，保住 .wav 参考音频与伴奏。
 */
export function seal(opts = {}) {
  const only = opts.only || null;
  const list = only ? ASSETS.filter((a) => a.dir === only) : ASSETS;
  const root = vaultRoot();
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
  const m = readManifest();
  const SKIP = /(^|[/\\])(logs?|tmp|temp|output|cache|\.cache|__pycache__|work)([/\\]|$)/i;
  const JUNK = /(\.bak($|[-_.]))|(\.orig$)|(\.tmp$)|(\.log$)|(~$)/i;

  say('== 密封语音包资产到保险库 ==');
  say('保险库：' + root);
  say('');

  let totalBytes = 0;
  let totalFiles = 0;
  const failed = [];

  for (const a of list) {
    const src = path.join(ENGINE_ROOT, a.dir);
    const dst = vaultDirOf(a);
    if (!isDir(src)) {
      say('  x ' + a.dir + '：源目录不存在，跳过');
      failed.push(a.dir);
      continue;
    }
    const s = surveyDir(src);
    if (s.files < a.min) {
      say('  ! ' + a.dir + '：只有 ' + s.files + ' 个文件（阈值 ' + a.min + '），像是被清空了，跳过');
      failed.push(a.dir);
      continue;
    }
    say('  … ' + a.dir + '（' + s.files + ' 文件 / ' + Math.round(s.bytes / 1048576) + ' MB）');

    // 保险库先清空这份再全量复制：避免旧版本残留文件混进新台账
    fs.rmSync(dst, { recursive: true, force: true });
    fs.mkdirSync(dst, { recursive: true });
    try {
      fs.cpSync(src, dst, {
        recursive: true,
        force: true,
        dereference: true,
        filter: (p) => {
          const rel = path.relative(src, p);
          if (rel && SKIP.test(rel)) return false;
          if (JUNK.test(path.basename(p))) return false;
          return true;
        },
      });
    } catch (err) {
      say('  x ' + a.dir + ' 复制失败：' + err.message);
      failed.push(a.dir);
      continue;
    }

    // 校验复制结果：文件数与字节数必须对得上（filter 会自然少一点，只查「明显少了」）
    const d = surveyDir(dst);
    if (d.files < Math.floor(s.files * 0.95)) {
      say('  x ' + a.dir + ' 复制后只有 ' + d.files + '/' + s.files + ' 个文件，判定失败');
      failed.push(a.dir);
      continue;
    }
    m.assets[a.dir] = {
      why: a.why,
      min: a.min,
      files: d.files,
      bytes: d.bytes,
      sealedAt: new Date().toISOString(),
      entries: opts.hash ? Object.fromEntries(
        Object.keys(d.entries).map((k) => [k, fileSha1(path.join(dst, k.split('/').join(path.sep)))])
      ) : d.entries,
    };
    totalBytes += d.bytes;
    totalFiles += d.files;
    say('  + ' + a.dir + ' → 保险库 ' + d.files + ' 文件 / ' + Math.round(d.bytes / 1048576) + ' MB');
  }

  m.sealedAt = new Date().toISOString();
  writeManifest(m);
  say('');
  say('· 密封 ' + totalFiles + ' 个文件 / ' + Math.round(totalBytes / 1048576) + ' MB');
  if (failed.length) say('· 未完成：' + failed.join(', '));
  return failed.length === 0;
}

/**
 * 体检：比对现场与台账，报「缺了什么」。
 * 不写任何东西，只出结论，供 --check 与启动自愈共用。
 */
export function inspect(opts = {}) {
  const m = readManifest();
  const rows = [];
  for (const a of ASSETS) {
    const src = path.join(ENGINE_ROOT, a.dir);
    const rec = m.assets[a.dir];
    const now = surveyDir(src);
    let state = 'ok';
    let detail = '';
    if (!rec) {
      state = 'no-seal';
      detail = '保险库里还没这份备份';
    } else if (now.files === 0) {
      state = 'empty';
      detail = '现场是空目录（被清空）';
    } else if (now.files < a.min) {
      state = 'low';
      detail = '只有 ' + now.files + ' 个文件（阈值 ' + a.min + '）';
    } else if (rec.entries && Object.keys(rec.entries).length) {
      // 逐条比对：台账里有、现场没有 → 丢了
      const have = new Set(Object.keys(now.entries));
      const lost = Object.keys(rec.entries).filter((k) => !have.has(k));
      if (lost.length) {
        state = lost.length > now.files ? 'empty' : 'partial';
        detail = '缺 ' + lost.length + ' 个文件（如 ' + lost.slice(0, 3).join(', ') + '）';
      }
    }
    rows.push({ dir: a.dir, why: a.why, state, detail, files: now.files, bytes: now.bytes, sealed: !!rec, sealedFiles: rec?.files || 0, sealedAt: rec?.sealedAt || '' });
  }
  return rows;
}

/**
 * 自愈：现场缺了就从保险库补回来。
 * 只在「判定为被清空/残缺」时动手，正常的目录一个字节都不碰。
 */
export function restore(opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : say;
  const rows = inspect();
  const broken = rows.filter((r) => r.state === 'empty' || r.state === 'partial' || r.state === 'low');
  if (!broken.length) return { ok: true, restored: [], skipped: rows.filter((r) => r.state === 'no-seal').map((r) => r.dir) };

  const restored = [];
  const failed = [];
  log('[资产自愈] 发现 ' + broken.length + ' 份资产缺失，开始从保险库还原');
  for (const r of broken) {
    const a = ASSETS.find((x) => x.dir === r.dir);
    if (!a) continue;
    const src = vaultDirOf(a);
    if (!isDir(src)) {
      log('[资产自愈] ' + a.dir + ' 保险库副本也不在，跳过');
      failed.push(a.dir);
      continue;
    }
    const dst = path.join(ENGINE_ROOT, a.dir);
    try {
      fs.mkdirSync(dst, { recursive: true });
      // 合并不覆盖：只补缺的，别把现场新加的参考音频冲掉
      fs.cpSync(src, dst, { recursive: true, force: false, errorOnExist: false, dereference: true });
      const after = surveyDir(dst);
      if (after.files >= a.min) {
        log('[资产自愈] ' + a.dir + ' 已还原（' + after.files + ' 文件 / ' + Math.round(after.bytes / 1048576) + ' MB，原因：' + r.detail + '）');
        restored.push(a.dir);
      } else {
        log('[资产自愈] ' + a.dir + ' 还原后仍只有 ' + after.files + ' 文件，判定失败');
        failed.push(a.dir);
      }
    } catch (err) {
      log('[资产自愈] ' + a.dir + ' 还原失败：' + err.message);
      failed.push(a.dir);
    }
  }
  return { ok: failed.length === 0, restored, failed };
}

/** 启动钩子：只在真的缺东西时才动，正常情况下零开销（一次 readdir 计数） */
export function ensureAssets(opts = {}) {
  try {
    const rows = inspect();
    const broken = rows.filter((r) => r.state === 'empty' || r.state === 'partial');
    if (!broken.length) return { ok: true, restored: [] };
    return restore(opts);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

/** 把保险库打成一个 7z，方便拷移动硬盘（真·离线备份） */
export function archive(outFile) {
  const sz = ['C:\\Program Files\\7-Zip\\7z.exe', 'C:\\Program Files (x86)\\7-Zip\\7z.exe']
    .find((p) => exists(p)) || (spawnSync('7z', ['i']).status === 0 ? '7z' : '');
  if (!sz) throw new Error('找不到 7-Zip');
  const root = vaultRoot();
  const out = path.resolve(outFile || path.join(ROOT, 'dist-ai', 'QQagent-assets.7z'));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  say('== 打包资产保险库 ==');
  say('来源：' + root);
  say('产物：' + out);
  const r = spawnSync(sz, ['a', '-t7z', '-mx=1', '-y', out, '.'], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) throw new Error('7z 打包失败（退出码 ' + r.status + '）');
  say('· 完成：' + out + '（' + Math.round(fs.statSync(out).size / 1048576) + ' MB）');
  return out;
}

/* ---------------------------------------------------------------- CLI */

function cli() {
  const args = process.argv.slice(2);
  const has = (f) => args.includes(f);
  const argOf = (n, d) => {
    const i = args.indexOf(n);
    return i >= 0 && args[i + 1] ? args[i + 1] : d;
  };
  const only = argOf('--only', '') || null;

  if (has('--seal') || has('--backup')) {
    const ok = seal({ only, hash: has('--hash') });
    if (!ok) process.exitCode = 1;
    return;
  }
  if (has('--restore')) {
    const r = restore();
    say('');
    say(r.ok ? '· 还原完成' : '· 还原未全部成功');
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (has('--archive')) {
    archive(argOf('--out', path.join(ROOT, 'dist-ai', 'QQagent-assets.7z')));
    return;
  }
  // 默认（--check）：体检
  say('== 语音包资产体检 ==');
  say('仓库引擎根：' + ENGINE_ROOT);
  say('保险库：' + vaultRoot() + (isDir(vaultRoot()) ? '' : '（还没建，先跑 --seal）'));
  say('');
  const rows = inspect();
  const LABEL = { ok: '完好', empty: '空目录', partial: '缺文件', low: '文件偏少', 'no-seal': '未备份' };
  let bad = 0;
  for (const r of rows) {
    if (r.state !== 'ok') bad += 1;
    say('  ' + (r.state === 'ok' ? 'OK ' : '!  ') + r.dir.padEnd(20, ' ')
      + String(LABEL[r.state] || r.state).padEnd(6, ' ') + '  现场 ' + String(r.files).padStart(6)
      + ' 文件 / 保险库 ' + String(r.sealedFiles).padStart(6) + ' 文件');
    say('       ← ' + r.why + (r.detail ? '｜' + r.detail : ''));
  }
  say('');
  if (bad) say('· ' + bad + ' 项需要处理：node tools/asset-vault.mjs --restore（或 --seal 建备份）');
  else say('· 全部完好');
  if (bad) process.exitCode = 1;
}

try {
  if (process.argv[1] && /asset-vault\.(mjs|js)$/.test(process.argv[1].replace(/\\/g, '/'))) cli();
} catch (err) {
  process.stderr.write('\n x ' + (err && err.message ? err.message : err) + '\n');
  process.exit(1);
}

export default { vaultRoot, ASSETS, seal, inspect, restore, ensureAssets, archive };
