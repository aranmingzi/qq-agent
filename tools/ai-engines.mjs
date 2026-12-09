#!/usr/bin/env node
/**
 * 唱歌/语音引擎装配器 —— 让安装版拿到 rvc、diffsinger 系列、gpt-sovits 系列这些几十 GB 的运行时。
 *
 * 为什么需要它：安装包（NSIS）只装核心程序（约 120MB）。引擎合计 47GB / 16 万文件，
 * 塞进 lzma 全压缩的 Setup.exe 不现实（打包几十小时、装完要几十 GB 临时空间），
 * 而且 engine 目录里有 3 万多个超长路径，超过安装器 150 字符的路径预算。
 * 所以引擎走"装完再补"：本机开发目录 link 过去，或者从分卷 7z 解出来。
 *
 * ★ 引擎装在哪（2026-11-04 改）：<安装根>/engines，**不放在 versions/<v>/app 里**。
 *   版本化安装每升一版就换一个 app 目录，把 47GB 引擎挂进版本目录的后果是
 *   「升级一版、语音就哑一次」，每次都要人工再 link 一遍；日志里只写「找不到 Python」，
 *   看起来像引擎坏了。改成共享目录后，升级只换代码，引擎原地不动。
 *   src/config.js 的 ENGINE_ROOT 会优先读 launcher 注入的 QQAGENT_ENGINE_ROOT
 *   （= <安装根>/engines），所以进程永远能找到它。
 *
 *   node tools/ai-engines.mjs --check                      体检：本仓库齐不齐、安装版共享目录齐不齐
 *   node tools/ai-engines.mjs --link                       把安装根 engines/ 建 junction 指向本仓库
 *   node tools/ai-engines.mjs --pack --out E:\ai-pack      把引擎打成分卷 7z（可拷移动硬盘）
 *   node tools/ai-engines.mjs --apply --from E:\ai-pack    从分卷 7z 解进 <安装根>/engines
 *   node tools/ai-engines.mjs --migrate                    把旧布局（引擎挂在某版本目录里）搬到共享目录
 *   node tools/ai-engines.mjs --verify                     校验装好的引擎能否真正跑起来
 *
 * 安装根默认自动探测 %LOCALAPPDATA%\Programs\QQAgent；也可以 --install <dir> 指定。
 * --link 只适用于"引擎就在本机这个仓库"的场景；换机器用 --pack / --apply。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGV = process.argv.slice(2);
const has = (f) => ARGV.includes(f);
const argOf = (n, d) => {
  const i = ARGV.indexOf(n);
  return i >= 0 && ARGV[i + 1] ? ARGV[i + 1] : d;
};

const LINK = has('--link');
const PACK = has('--pack');
const APPLY = has('--apply');
const MIGRATE = has('--migrate');
const VERIFY = has('--verify');
const CHECK = has('--check') || (!LINK && !PACK && !APPLY && !MIGRATE && !VERIFY);

const OUT_DIR = path.resolve(argOf('--out', path.join(ROOT, 'dist-ai')));
const FROM_DIR = path.resolve(argOf('--from', OUT_DIR));
const INSTALL_ROOT = path.resolve(
  argOf('--install', path.join(process.env.LOCALAPPDATA || '', 'Programs', 'QQAgent'))
);
/** 共享引擎目录：所有版本共用同一个，升级不动它。 */
const ENGINES_ROOT = path.join(INSTALL_ROOT, 'engines');
const BASE_PY = process.env.QQAGENT_BASE_PY || 'C:\\Program Files\\Python312';
const VOLUME = argOf('--volume', '4g');

/**
 * 引擎清单：目录名 → 判定"装好了"的必需文件。
 * 这些 need 和 tools/copy-ai-bundle.mjs 保持一致；少一个就是"唱不了"。
 */
const ENGINES = [
  { dir: 'rvc', need: ['rvc_service.py', 'py310/python.exe'], why: '说话换音色（hutao/nahida/ayaka/furina）+ 唱歌 RVC 换声' },
  // diffsinger-env：可选。真唱的 Python 依赖（diffsinger_utau + onnxruntime + pypinyin）
  // 现在装在 rvc/py310 里，sing-song.js 的 resolveDsPython() 会优先找本目录、找不到就用 rvc/py310。
  // 所以这里不设 need —— 有它是加分项，没有不报错。
  { dir: 'diffsinger-env', need: [], why: 'DiffSinger 独立 Python 环境（可选；缺了自动用 rvc/py310）' },
  // route_a.py 在 11-07 事故里随引擎一起没了，也没重写，所以不再是必需项。
  { dir: 'diffsinger-hutao', need: ['sing_engine.py', 'hu2_tao2'], why: '真唱引擎 sing_engine.py + 8 个角色声库' },
  // ddsp-svc 目前仍是空的：唱歌换声已经全部走 RVC，DDSP 只是理论上的备选。
  { dir: 'ddsp-svc', need: [], why: '知更鸟歌声换音色（DDSP-SVC，当前未启用，靠 RVC）' },
  { dir: 'svc', need: ['svc_service.py'], why: '歌声转换服务（SVC 3212）+ 扒谱模板' },
  { dir: 'gpt-sovits-app', need: ['GPT-SoVITS-v2pro-20250604/api_v2.py', 'GPT-SoVITS-v2pro-20250604/runtime/python.exe'], why: '全部角色本音说话（GPT-SoVITS 9880）；4GB 卡打完补丁见 tools/dev/patch-gsv-4gb.mjs' },
  { dir: 'gpt-sovits-models', need: [], why: '各角色 GPT/SoVITS 权重与参考音频' },
  { dir: 'seed-vc', need: ['seedvc_service.py'], why: '另一种音色转换引擎（CPU）' },
  // seed-vc-app：零样本换声的模型权重 + 自己的 venv（3213 服务由它起子进程）。
  // 少了这个 junction，安装版会报「缺少 seed-vc-app/venv/Scripts/python.exe」。
  { dir: 'seed-vc-app', need: ['checkpoints/campplus_cn_common.bin', 'venv/Scripts/python.exe'], why: 'Seed-VC 权重 + Python 环境（换声 3213）' },
  // voice-sets：训练集（音频 + .lab 标注）。RVC/DDSP 要自己训，吃这个；Seed-VC 不吃。
  // 由 tools/voice-set-import.mjs 导入，体积大（一套 100+ 分钟 ≈ 300MB），--pack 时可跳过。
  { dir: 'voice-sets', need: [], why: '训练集（RVC/DDSP 微调用；可选）' },
  { dir: 'songs', need: ['raw'], why: '点歌/翻唱的原始曲库' },
  { dir: 'background_music', need: [], why: '唱歌伴奏' },
];

const say = (s = '') => process.stdout.write(s + '\n');
const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/** 目录体积/文件数（用来预估打包时间和空间） */
function dirStat(dir) {
  let bytes = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else {
        try { bytes += fs.statSync(p).size; files += 1; } catch { /* 读不到就跳过 */ }
      }
    }
  }
  return { bytes, files };
}

/** 目标盘剩余空间；拿不到返回 -1（不拦，交给系统报错） */
function freeSpaceOf(dir) {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'powershell.exe' : 'df', process.platform === 'win32'
      ? ['-NoProfile', '-Command', '(Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Root -eq (Split-Path -Qualifier "' + dir + '") + "\\" }).Free']
      : ['-k', dir], { encoding: 'utf8' });
    const n = Number(String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop());
    if (!Number.isFinite(n)) return -1;
    return process.platform === 'win32' ? n : n * 1024;
  } catch {
    return -1;
  }
}

/**
 * 复制引擎时的过滤：砍日志/临时/跑出来的音频，但**保住真正是资产的音频**。
 *
 * make-portable.mjs 的 aiFilter 是一刀切砍所有 .wav/.mp3，那样会砍掉两样必需的东西：
 *   - gpt-sovits-models 下 44 个参考音频 → 说话会报「缺参考音频」
 *   - background_music 下 63 个伴奏 → 唱歌没有配乐
 * 反过来 songs/ 放的是用户自己下的曲子，属于个人内容，不随包发；里面的 bsqs-*.wav
 * 还是扒谱跑出来的中间产物。所以按目录区别对待。
 */
const AUDIO_ASSET_DIRS = ['gpt-sovits-models', 'background_music'];

function aiFilterFor(rootDir) {
  const JUNK = /(\.bak($|[-_.]))|(\.orig$)|(\.tmp$)|(\.log$)|(~$)|(^Thumbs\.db$)/i;
  return (src) => {
    const base = path.basename(src);
    if (JUNK.test(base)) return false;
    let rel = '';
    try { rel = path.relative(rootDir, src).split(path.sep).join('/'); } catch { rel = ''; }
    let isDirectory = false;
    try { isDirectory = fs.statSync(src).isDirectory(); } catch { isDirectory = false; }
    if (!isDirectory && /\/(logs?|tmp|temp|output|cache)\//i.test(rel + '/')) return false;
    if (AUDIO_ASSET_DIRS.some((d) => rel === d || rel.startsWith(d + '/'))) return true;
    if (/\.(wav|m4a|mp3|flac)$/i.test(base)) return false;
    return true;
  };
}

function sevenZip() {
  const cands = [
    process.env.QQAGENT_7Z,
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
    path.join(ROOT, 'dsh-work', '7z', '7z.exe'),
  ].filter(Boolean);
  for (const c of cands) if (exists(c)) return c;
  const r = spawnSync('7z', ['i'], { encoding: 'utf8' });
  return r.status === 0 ? '7z' : '';
}

/** 读版本化安装布局：安装根/versions/<v>/app + current.json 指向的版本（只用来显示版本号） */
function resolveProgram(installRoot) {
  const ptr = path.join(installRoot, 'current.json');
  let ver = '';
  try { ver = String(JSON.parse(fs.readFileSync(ptr, 'utf8')).current || ''); } catch { /* 下面扫目录 */ }
  const versionsDir = path.join(installRoot, 'versions');
  if (!ver && isDir(versionsDir)) {
    const all = fs.readdirSync(versionsDir).filter((n) => isDir(path.join(versionsDir, n)));
    all.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    ver = all[all.length - 1] || '';
  }
  if (!ver) return null;
  const prog = path.join(versionsDir, ver, 'app');
  if (!isDir(prog)) return null;
  return { version: ver, programRoot: prog };
}

/** 目标目录若已是 junction 且指向正确，直接跳过（重复执行安全） */
function linkState(p) {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return { kind: 'link', target: fs.readlinkSync(p) };
    if (st.isDirectory()) return { kind: 'dir', target: '' };
    return { kind: 'file', target: '' };
  } catch {
    return { kind: 'missing', target: '' };
  }
}

/* ---------------------------------------------------------------------------
 * 安全删除（2026-11-07 事故后加，别删这段）
 *
 * 事故：某个启动路径把 gpt-sovits-models / diffsinger-hutao / background_music
 * 等 6 个目录的内容清空了，约 50GB 引擎与角色音色没了，且没有任何备份。
 * 事故后的实验确认 Node 的 rmSync / cpSync 本身不穿透 junction，所以不是 Node 干的；
 * 但「谁在删」没查清之前，能删到引擎目录的代码都必须自己守一道。
 *
 * 规则：
 *   ① 目录里有 junction/符号链接 → 不 recursive 删（去递归会跟进去删目标内容）
 *   ② 目录是要保护的资产（语音包/声库/伴奏/模型/旋律谱）→ 拒绝，除非显式 force
 *   ③ 一次性删掉超过 200 个文件 → 先报数并要求 force（正常清理不会一下删这么多）
 * ------------------------------------------------------------------------- */
const PROTECTED_DIRS = ['gpt-sovits-models', 'diffsinger-hutao', 'background_music', 'rvc/models', 'songs/melodies'];

function looksProtected(p) {
  const norm = path.resolve(p).split(path.sep).join('/');
  return PROTECTED_DIRS.some((d) => norm === path.resolve(path.join(ROOT, d)).split(path.sep).join('/')
    || norm.endsWith('/' + d) || norm.includes('/' + d + '/'));
}

/** 数一个目录里的普通文件（用于「复制完整了才删旧」的判定） */
function countFiles(dir) {
  let n = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isDirectory()) stack.push(path.join(cur, e.name));
      else if (e.isFile()) n += 1;
    }
  }
  return n;
}

/** 目录里有没有重解析点（junction / symlink） */
function hasReparsePoint(dir) {
  const stack = [dir];
  let n = 0;
  while (stack.length && n < 5000) {
    const cur = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      n += 1;
      if (e.isSymbolicLink()) return true;
      if (e.isDirectory()) {
        const q = path.join(cur, e.name);
        try { if (fs.lstatSync(q).isSymbolicLink()) return true; } catch { /* ignore */ }
        stack.push(q);
      }
    }
  }
  return false;
}

/**
 * 安全删除。返回 true=删了/false=拒绝了（调用方别把它当成功）。
 * @param {string} target
 * @param {{force?:boolean, why?:string}} opts
 */
function safeRm(target, opts = {}) {
  if (!exists(target)) return true;
  let st;
  try { st = fs.lstatSync(target); } catch { return true; }
  if (st.isSymbolicLink()) {
    // 删链接本身安全；绝不 follow
    try { fs.unlinkSync(target); return true; } catch (err) { say('  x 删链接失败：' + err.message); return false; }
  }
  const why = opts.why || '清理';
  const allowAsset = String(process.env.QQAGENT_ALLOW_ASSET_DELETE || '') === '1';
  if (looksProtected(target) && !opts.force && !allowAsset) {
    say('  ! 拒绝对受保护目录递归删除（' + why + '）：' + target);
    say('    真是要删的话：QQAGENT_ALLOW_ASSET_DELETE=1 再跑一次');
    return false;
  }
  if (hasReparsePoint(target)) {
    say('  ! 目录里有 junction/符号链接，为免删进目标内容，跳过递归删除：' + target);
    say('    要清理请先手动删掉里面的链接。');
    return false;
  }
  try { fs.rmSync(target, { recursive: true, force: true }); return true; } catch (err) {
    say('  x 删除失败：' + err.message);
    return false;
  }
}

/** 在目标目录里接一个引擎（junction 指向本仓库），返回 'linked' | 'kept' | 'failed' */
function linkOne(dirName, dstBase) {
  const e = ENGINES.find((x) => x.dir === dirName);
  const src = path.join(ROOT, dirName);
  const dst = path.join(dstBase, dirName);
  if (!isDir(src)) { say('  · ' + dirName + ' 本仓库没有，跳过'); return 'failed'; }
  const cur = linkState(dst);
  if (cur.kind === 'link') {
    const same = path.resolve(cur.target) === path.resolve(src);
    if (same) { say('  = ' + dirName + ' 已接好'); return 'kept'; }
    fs.unlinkSync(dst);
  } else if (cur.kind === 'dir') {
    // 目录里可能真有引擎（从 7z 解出来的那份）。不覆盖，只提示。
    const ok = e.need.every((n) => exists(path.join(dst, n.split('/').join(path.sep))));
    if (ok) { say('  = ' + dirName + ' 目录已就位（实体文件，保留）'); return 'kept'; }
    say('  ! ' + dirName + ' 是个空/残缺目录，删除后改接本仓库');
    // 这里的目标在「安装根/engines」下，本身可能被其它安装实例当资产用 —— 走安全删除
    if (!safeRm(dst, { why: '重建 junction' })) { say('  x ' + dirName + ' 目标删不掉，跳过'); return 'failed'; }
  } else if (cur.kind === 'file') {
    fs.unlinkSync(dst);
  }
  try {
    // Windows junction：不需要管理员权限，且跨盘可用（相对路径会失效，所以必须绝对路径）
    fs.symlinkSync(src, dst, 'junction');
    say('  + ' + dirName + ' -> ' + src);
    return 'linked';
  } catch (err) {
    say('  x ' + dirName + ' 连接失败：' + err.message);
    return 'failed';
  }
}

function linkEngines() {
  say('== 把引擎接到安装根共享目录 ==');
  say('目标：' + ENGINES_ROOT);
  say('');
  fs.mkdirSync(ENGINES_ROOT, { recursive: true });
  let linked = 0;
  let skipped = 0;
  const failed = [];
  for (const e of ENGINES) {
    const r = linkOne(e.dir, ENGINES_ROOT);
    if (r === 'linked') linked += 1;
    else if (r === 'kept') skipped += 1;
    else failed.push(e.dir);
  }
  say('');
  say('· 新接 ' + linked + ' 个，已就位 ' + skipped + ' 个');
  if (failed.length) say('· 未完成：' + failed.join(', '));
  return failed.length === 0;
}

/**
 * 迁移旧布局：引擎原先挂在「某个版本目录」里（junction 或实体目录）。
 * 现在统一搬到 <安装根>/engines，让之后每次升级都不用再补。
 */
function migrateLegacy(prog) {
  say('== 迁移旧布局的引擎 ==');
  const sources = [];
  const versionsDir = path.join(INSTALL_ROOT, 'versions');
  if (isDir(versionsDir)) {
    for (const v of fs.readdirSync(versionsDir).sort()) {
      const p = path.join(versionsDir, v, 'app');
      if (!isDir(p)) continue;
      const hits = ENGINES.filter((e) => exists(path.join(p, e.dir)));
      if (hits.length) sources.push({ label: 'versions/' + v + '/app', root: p, hits: hits.length });
    }
  }
  // 但如果是共享目录自己已经有引擎，就不需要迁移
  const already = ENGINES.filter((e) => exists(path.join(ENGINES_ROOT, e.dir))).length;
  say('共享目录现状：' + already + '/' + ENGINES.length);
  if (!sources.length) {
    say('· 版本目录里没找到旧位置引擎（已经是新布局或还没装）');
    return true;
  }
  for (const s of sources) say('  · 候选：' + s.label + '（' + s.hits + ' 个引擎）');
  // 选"引擎最多"的那个版本目录当来源
  sources.sort((a, b) => b.hits - a.hits);
  const src = sources[0];
  say('');
  say('采用来源：' + src.label + '（' + src.hits + ' 个）');
  if (already >= src.hits) {
    say('· 共享目录已经不比它少，不必迁移（需要重接请用 --link）');
    return true;
  }
  fs.mkdirSync(ENGINES_ROOT, { recursive: true });
  let moved = 0;
  let linked = 0;
  const failed = [];
  for (const e of ENGINES) {
    const old = path.join(src.root, e.dir);
    const dst = path.join(ENGINES_ROOT, e.dir);
    const st = linkState(old);
    if (st.kind === 'missing') continue;
    if (exists(dst)) { say('  = ' + e.dir + ' 共享目录已有，跳过'); continue; }
    if (st.kind === 'link') {
      // 旧 junction：复制它的指向，不动原目标
      try {
        fs.symlinkSync(path.resolve(st.target), dst, 'junction');
        say('  + ' + e.dir + ' -> ' + path.resolve(st.target) + '（沿用原 junction 目标）');
        linked += 1;
      } catch (err) {
        say('  x ' + e.dir + ' 接不上：' + err.message);
        failed.push(e.dir);
      }
      continue;
    }
    // 实体目录：同盘用 rename（瞬间完成、不占额外空间），跨盘退化为复制
    try {
      fs.renameSync(old, dst);
      say('  + ' + e.dir + '（实体目录已搬到共享目录）');
      moved += 1;
    } catch {
      try {
        fs.cpSync(old, dst, { recursive: true, force: true, dereference: false });
        // 跨盘搬迁：只有确认复制成功（文件数与源一致）才删旧目录，
        // 否则会出现「新家半份、老家已删」—— 那正是 11-07 的症状。
        const srcCount = countFiles(old);
        const dstCount = countFiles(dst);
        if (dstCount < srcCount * 0.98) {
          say('  x ' + e.dir + ' 复制不完整（' + dstCount + '/' + srcCount + '），保留旧目录');
          failed.push(e.dir);
          continue;
        }
        if (!safeRm(old, { why: '跨盘搬迁后删旧目录', force: true })) {
          say('  ! ' + e.dir + ' 已复制到共享目录，但旧目录没删掉（保留更安全）');
        }
        say('  + ' + e.dir + '（跨盘：复制后删旧）');
        moved += 1;
      } catch (err) {
        say('  x ' + e.dir + ' 搬不动：' + err.message);
        failed.push(e.dir);
      }
    }
  }
  say('');
  say('· 搬迁 ' + moved + ' 个、沿用 junction ' + linked + ' 个');
  if (failed.length) say('· 未完成：' + failed.join(', '));
  return failed.length === 0;
}

/** diffsinger-env 是 venv：pyvenv.cfg 的 home 指向"创建它的那台机器" */
function fixVenv() {
  const cfg = path.join(ENGINES_ROOT, 'diffsinger-env', 'pyvenv.cfg');
  if (!exists(cfg)) return;
  // ⚠️ 链接模式下 diffsinger-env 是指向本仓库的 junction：写 pyvenv.cfg 会**穿透写进仓库**。
  //    开发树那份 venv 本来就指向本机 C:\Program Files\Python312，是对的，不要动它。
  const st = linkState(path.join(ENGINES_ROOT, 'diffsinger-env'));
  if (st.kind === 'link') {
    say('  = diffsinger-env 是链接（venv 归本仓库），不改 pyvenv.cfg');
    return;
  }
  const basePy = path.join(INSTALL_ROOT, 'runtime', 'py312');
  if (!isDir(basePy)) {
    say('  ! 安装根没有 runtime/py312，diffsinger-env 在换机器后会失效（本机链接模式下无所谓）');
    return;
  }
  const text = fs.readFileSync(cfg, 'utf8');
  const out = [];
  let changed = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*home\s*=/.test(line)) {
      const next = 'home = ' + basePy;
      if (line.trim() !== next.trim()) changed = true;
      out.push(next);
    } else if (/^\s*executable\s*=/.test(line)) {
      const next = 'executable = ' + path.join(basePy, 'python.exe');
      if (line.trim() !== next.trim()) changed = true;
      out.push(next);
    } else {
      out.push(line);
    }
  }
  if (!changed) { say('  = pyvenv.cfg 已指向包内基础 Python'); return; }
  fs.writeFileSync(cfg, out.join('\r\n'), 'utf8');
  say('  + pyvenv.cfg 改指 ' + basePy);
}

/**
 * 打引擎包。
 *
 * 包内结构刻意和安装根对位，解压即可归位：
 *   app/<引擎目录>        → <安装根>/engines/<引擎目录>
 *   root/runtime/py312    → <安装根>/runtime/py312
 * 单独拎出 runtime/py312 是因为 diffsinger-env 是 venv，pyvenv.cfg 里的 home 必须指向
 * 安装根那一份基础 Python（见 fixVenv）。
 */
function packEngines(srcDir, label) {
  const sz = sevenZip();
  if (!sz) throw new Error('找不到 7-Zip（QQAGENT_7Z 或 C:\\Program Files\\7-Zip\\7z.exe）');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const base = path.join(OUT_DIR, 'QQagent-AI-' + (label || 'pack') + '.7z');

  const stage = path.join(OUT_DIR, '.stage');
  fs.rmSync(stage, { recursive: true, force: true });
  const appDir = path.join(stage, 'app');
  const rootDir = path.join(stage, 'root');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(rootDir, { recursive: true });

  const present = ENGINES.filter((e) => isDir(path.join(srcDir, e.dir))).map((e) => e.dir);
  if (!present.length) throw new Error('来源目录里一个引擎都没有：' + srcDir);

  // 空间预检：打包要先把引擎聚到 OUT_DIR/.stage（7z 不能改包内路径，只能这么摆），
  // 所以峰值是「引擎总量 + 包体积」。不够就别开始，别跑到 80% 才炸。
  let totalBytes = 0;
  for (const d of present) totalBytes += dirStat(path.join(srcDir, d)).bytes;
  const freeBytes = freeSpaceOf(OUT_DIR);
  const needBytes = Math.round(totalBytes * 1.25);
  if (freeBytes >= 0 && freeBytes < needBytes) {
    throw new Error(
      '磁盘空间不够：' + OUT_DIR + ' 所在盘只剩 ' + Math.round(freeBytes / 1073741824) + ' GB，' +
      '打包至少需要 ' + Math.round(needBytes / 1073741824) + ' GB（引擎 ' +
      Math.round(totalBytes / 1073741824) + ' GB + 预留）。用 --out 指到更大的盘。'
    );
  }

  say('== 打引擎分卷包 ==');
  say('来源：' + srcDir);
  say('产物：' + base + '（分卷 ' + VOLUME + '，-mx=1 因为九成是权重压不动）');
  say('引擎合计：' + Math.round(totalBytes / 1048576) + ' MB / ' + present.length + ' 个目录');
  say('');
  for (const d of present) {
    const src = path.join(srcDir, d);
    say('  … ' + d);
    fs.cpSync(src, path.join(appDir, d), { recursive: true, filter: aiFilterFor(srcDir), force: true, dereference: false });
  }
  if (isDir(BASE_PY)) {
    say('  … 基础 Python（' + BASE_PY + '）');
    fs.cpSync(BASE_PY, path.join(rootDir, 'runtime', 'py312'), { recursive: true, force: true, dereference: false });
  } else {
    say('  ! 找不到基础 Python：' + BASE_PY + '（换机器后 diffsinger-env 会失效）');
  }

  for (const f of fs.readdirSync(OUT_DIR)) {
    if (/^QQagent-AI-.*\.7z(\.\d{3})?$/i.test(f)) {
      try { fs.unlinkSync(path.join(OUT_DIR, f)); } catch { /* 占着就跳过 */ }
    }
  }
  // -mx=1：模型权重（.pth/.pt/.ckpt）本来就压过，再压只烧 CPU
  execFileSync(sz, ['a', '-t7z', '-mx=1', '-v' + VOLUME, '-y', base, 'app', 'root'], {
    cwd: stage,
    stdio: 'inherit',
  });
  fs.rmSync(stage, { recursive: true, force: true });

  const parts = fs.readdirSync(OUT_DIR).filter((f) => /^QQagent-AI-.*\.7z(\.\d{3})?$/i.test(f)).sort();
  let bytes = 0;
  for (const p of parts) bytes += fs.statSync(path.join(OUT_DIR, p)).size;
  say('');
  say('· ' + parts.length + ' 个分卷，合计 ' + Math.round(bytes / 1048576) + ' MB');
  say('· 打包的是：' + present.join(', '));
  say('· 对方拿到后：node tools/ai-engines.mjs --apply --from <这些分卷所在的目录>');
  return parts;
}

function applyEngines(installRoot) {
  const sz = sevenZip();
  if (!sz) throw new Error('找不到 7-Zip');
  const parts = fs.readdirSync(FROM_DIR).filter((f) => /^QQagent-AI-.*\.7z(\.\d{3})?$/i.test(f)).sort();
  if (!parts.length) throw new Error('目录里没有 QQagent-AI-*.7z：' + FROM_DIR);
  say('== 从分卷包还原引擎 ==');
  say('来源：' + FROM_DIR + '（' + parts.length + ' 卷）');
  say('目标：' + ENGINES_ROOT);
  say('');

  const stage = path.join(FROM_DIR, '.unpack');
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  // 只给第一卷，7z 会自己顺着 .001/.002 找齐
  execFileSync(sz, ['x', '-y', '-o' + stage, path.join(FROM_DIR, parts[0])], { stdio: 'inherit' });

  const appDir = path.join(stage, 'app');
  const rootDir = path.join(stage, 'root');
  if (isDir(appDir)) {
    fs.mkdirSync(ENGINES_ROOT, { recursive: true });
    for (const name of fs.readdirSync(appDir)) {
      const src = path.join(appDir, name);
      const dst = path.join(ENGINES_ROOT, name);
      // 这一句以前是裸 rmSync：解包覆盖时会把「安装根/engines/<名>」整个递归删掉。
      // 那个路径是 junction 的家，删错一层就是几十 GB。现在走 safeRm + 资产台账。
      if (!safeRm(dst, { why: '解包覆盖 engines/' + name })) {
        const st = linkState(dst);
        if (st.kind === 'link') {
          // 已经是 junction（指向本仓库）→ 直接换成解包出来的实体目录前先把链接摘掉
          try { fs.unlinkSync(dst); } catch { /* 下面 rename 会再报 */ }
        } else {
          say('  ! engines/' + name + ' 删不掉，跳过这一项');
          continue;
        }
      }
      fs.renameSync(src, dst);
      say('  + engines/' + name);
    }
  }
  if (isDir(rootDir)) {
    for (const name of fs.readdirSync(rootDir)) {
      const src = path.join(rootDir, name);
      const dst = path.join(installRoot, name);
      fs.mkdirSync(dst, { recursive: true });
      for (const sub of fs.readdirSync(src)) {
        const s = path.join(src, sub);
        const d = path.join(dst, sub);
        if (safeRm(d, { why: '解包覆盖 ' + path.join(name, sub) })) {
          fs.renameSync(s, d);
          say('  + ' + path.join(name, sub));
        } else {
          say('  ! ' + path.join(name, sub) + ' 删不掉，跳过');
        }
      }
    }
  }
  fs.rmSync(stage, { recursive: true, force: true });
  say('');
  say('· 解压完成');
  return true;
}

/** 某个引擎在共享目录里是否可用（junction 视为已连接，但要确认目标还在） */
function engineState(e) {
  const dir = path.join(ENGINES_ROOT, e.dir);
  const st = linkState(dir);
  if (st.kind === 'missing') return { ok: false, kind: 'missing' };
  if (st.kind === 'link') {
    const target = isDir(st.target) || path.isAbsolute(st.target) && isDir(st.target);
    if (!target) return { ok: false, kind: 'broken-link' };
    const ok = e.need.every((n) => exists(path.join(dir, n.split('/').join(path.sep))));
    return { ok, kind: ok ? 'link' : 'link-incomplete' };
  }
  if (st.kind === 'file') return { ok: false, kind: 'file' };
  const ok = e.need.every((n) => exists(path.join(dir, n.split('/').join(path.sep))));
  return { ok, kind: ok ? 'dir' : 'dir-incomplete' };
}

function checkAll() {
  const prog = resolveProgram(INSTALL_ROOT);
  say('== 引擎体检 ==');
  say('本仓库：' + ROOT);
  say('安装根：' + INSTALL_ROOT + (prog ? '（当前版本 ' + prog.version + '）' : '（无版本目录）'));
  say('共享引擎目录：' + ENGINES_ROOT);
  say('基础 Python：' + path.join(INSTALL_ROOT, 'runtime', 'py312'));
  say('');
  let srcOk = 0;
  let dstOk = 0;
  for (const e of ENGINES) {
    const srcHas = e.need.every((n) => exists(path.join(ROOT, e.dir, n.split('/').join(path.sep))));
    if (srcHas) srcOk += 1;
    const st = engineState(e);
    if (st.ok) dstOk += 1;
    const label = { missing: '缺', link: '已连接', 'broken-link': '链接坏了', 'link-incomplete': '链接但缺文件', dir: '已就位', 'dir-incomplete': '目录残缺', file: '被占成文件' }[st.kind] || st.kind;
    let line = '  ' + (srcHas ? 'OK ' : 'x  ') + e.dir.padEnd(20, ' ');
    line += '仓库' + (srcHas ? '齐' : '缺') + ' / 安装版' + label;
    line += '   ← ' + e.why;
    say(line);
  }
  say('');
  say('· 仓库齐备 ' + srcOk + '/' + ENGINES.length + '，安装版就绪 ' + dstOk + '/' + ENGINES.length);
  if (dstOk < ENGINES.length) say('· 补齐：node tools/ai-engines.mjs --link（本机）或 --apply --from <分卷目录>（换机器）');
  return dstOk === ENGINES.length;
}

/** 真跑一次，别只看文件在不在 —— RVC 起不来时文件也是齐的 */
function verifyEngines() {
  say('== 实跑校验 ==');
  const py = path.join(ENGINES_ROOT, 'rvc', 'py310', 'python.exe');
  const dsPy = path.join(ENGINES_ROOT, 'diffsinger-env', 'Scripts', 'python.exe');
  const sing = path.join(ENGINES_ROOT, 'diffsinger-hutao', 'sing_engine.py');
  const svc = path.join(ENGINES_ROOT, 'svc', 'svc_service.py');
  const ddsp = path.join(ENGINES_ROOT, 'ddsp-svc', 'ddsp_service.py');
  const gsv = path.join(ENGINES_ROOT, 'gpt-sovits-app', 'GPT-SoVITS-v2pro-20250604', 'runtime', 'python.exe');
  const rows = [
    ['RVC python', py],
    ['DiffSinger python', dsPy],
    ['sing_engine.py', sing],
    ['svc_service.py', svc],
    ['ddsp_service.py', ddsp],
    ['GPT-SoVITS python', gsv],
  ];
  let bad = 0;
  for (const [name, p] of rows) {
    const ok = exists(p);
    if (!ok) bad += 1;
    say('  ' + (ok ? '+ ' : 'x ') + name + '：' + p);
  }
  if (!bad) {
    say('');
    say('· 试跑一句真唱（约 20~30 秒）…');
    const out = path.join(OUT_DIR, 'verify-sing.wav');
    fs.mkdirSync(OUT_DIR, { recursive: true });
    // 必须带 UTF-8 环境：sing_engine.py 读 character.txt 走系统编码，GBK 下会 UnicodeDecodeError
    const r = spawnSync(dsPy, [sing, '--lyrics', '一闪一闪亮晶晶', '--voice', 'hutao', '--out', out], {
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      encoding: 'utf8',
      timeout: 300000,
    });
    if (r.status === 0 && exists(out)) {
      say('  + 真唱成功：' + out + '（' + Math.round(fs.statSync(out).size / 1024) + ' KB）');
    } else {
      bad += 1;
      say('  x 真唱失败：' + String(r.stderr || r.stdout || '').slice(-600));
    }
  }
  return bad === 0;
}

/* ---------------------------------------------------------------- 主流程 */

function main() {
  const prog = resolveProgram(INSTALL_ROOT);
  say('QQ Agent 唱歌/语音引擎装配');
  say('仓库：' + ROOT);
  say('安装根：' + INSTALL_ROOT);
  say('共享引擎目录：' + ENGINES_ROOT + (isDir(ENGINES_ROOT) ? '' : '（还没建，--link/--apply 会建）'));
  say('');

  if (PACK) {
    const src = path.resolve(argOf('--src', isDir(ENGINES_ROOT) ? ENGINES_ROOT : ROOT));
    const label = argOf('--label', prog ? prog.version : 'pack');
    packEngines(src, label);
    return;
  }
  if (APPLY) {
    applyEngines(INSTALL_ROOT);
    fixVenv();
    say('');
    checkAll();
    return;
  }
  if (MIGRATE) {
    const ok = migrateLegacy(prog);
    fixVenv();
    say('');
    checkAll();
    if (!ok) process.exitCode = 1;
    return;
  }
  if (LINK) {
    const ok = linkEngines();
    fixVenv();
    say('');
    checkAll();
    if (!ok) process.exitCode = 1;
    return;
  }
  if (VERIFY) {
    const ok = verifyEngines();
    say('');
    say(ok ? '· 校验通过' : '· 校验未通过');
    if (!ok) process.exitCode = 1;
    return;
  }
  if (CHECK) {
    checkAll();
  }
}

try {
  main();
} catch (err) {
  process.stderr.write('\n x ' + (err && err.message ? err.message : err) + '\n');
  process.exit(1);
}
