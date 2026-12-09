import fs from 'node:fs';
import path from 'node:path';

/**
 * 版本化安装布局的判据（P2-8 未尽项，学自 Estrella tools/lib/install-layout.mjs，2026-11-03）。
 *
 * 为什么要有这个文件：
 *   单目录覆盖式安装有三个绕不过去的问题——
 *     · 升级时旧版程序被就地覆盖：新版起不来，用户已经没有"上一版"这个东西了。
 *     · 每个版本都要复制一份 220MB 的 Electron runtime：磁盘里堆着七八个完整副本。
 *     · 升级中断（断电/被杀）之后安装目录是一个混合体：既不是旧版也不是新版，
 *       而且没有任何文件记录"本来应该是哪一版"。
 *   版本化布局把这三件事拆开：runtime/ 共享、versions/<v>/app 每版一份、
 *   current.json 是唯一指针 —— 指针最后写，所以任何一步失败都还指在旧版上。
 *
 * 纪律（照搬 Estrella，且被两次真事故验证过）：
 *   · 本文件是**零依赖叶子**：只 import node: 内置。它会被装进安装根的
 *     launcher/ 目录、在程序还没起来之前执行；拖进任何项目模块 = 它自己就能
 *     成为"启动失败"的原因（见 test/lint-contracts.mjs 的 C4）。
 *   · **只读不写**。指针 current.json 的唯一写者是启动器（launcher/launcher.mjs）
 *     与安装器（NSIS）。这里写字会让它同时被 C2 契约（原子写唯一实现）与
 *     叶子纯度两头拉扯，而读判据根本不需要写权限。
 *   · 判据与副作用分开：删旧版本目录由调用方注入 rm，本文件不主动删东西。
 *   · 读不出来就明确报错，不吞成"通过"。假绿灯比没灯更贵（P2-8 踩过两次）。
 */

export const LAYOUT_SCHEMA = 1;
export const VERSIONS_DIR = 'versions';
export const PROGRAM_SUBDIR = 'app';
export const CURRENT_FILE = 'current.json';
export const INSTALL_FILE = 'install.json';
export const RUNTIME_DIR = 'runtime';
export const ELECTRON_SUBDIR = path.join('runtime', 'electron');
export const HEALTH_STATES = Object.freeze(['pending', 'ok', 'failed']);
export const DEFAULT_APP_ID = 'com.qqagent.desktop';

/** <installRoot>/versions */
export function versionsDirOf(installRoot) {
  return path.join(String(installRoot || ''), VERSIONS_DIR);
}

/** <installRoot>/versions/<version> */
export function versionDirOf(installRoot, version) {
  return path.join(versionsDirOf(installRoot), String(version || ''));
}

/** <installRoot>/versions/<version>/app —— 真正的程序根（相当于旧布局的安装目录） */
export function programRootOf(installRoot, version) {
  return path.join(versionDirOf(installRoot, version), PROGRAM_SUBDIR);
}

export function currentFileOf(installRoot) {
  return path.join(String(installRoot || ''), CURRENT_FILE);
}

export function installFileOf(installRoot) {
  return path.join(String(installRoot || ''), INSTALL_FILE);
}

/** <installRoot>/runtime/electron/QQ Agent.exe */
export function runtimeExeOf(installRoot, exeName = 'QQ Agent.exe') {
  return path.join(String(installRoot || ''), ELECTRON_SUBDIR, exeName);
}

export function isHealthState(value) {
  return HEALTH_STATES.includes(String(value || ''));
}

/**
 * 读一个 JSON 文件。**失败就抛**（去 BOM 后 parse）——
 * 调用方需要区分"没有这个文件"（ENOENT）与"文件坏了"，所以这里不做兜底。
 */
export function readJsonFile(file, { fsApi = fs } = {}) {
  const text = String(fsApi.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '');
  return JSON.parse(text);
}

/** 读 current.json：不存在 → null；坏掉 → 抛出（由调用方决定退化成什么）。 */
export function readCurrentInfo(installRoot, { fsApi = fs } = {}) {
  const file = currentFileOf(installRoot);
  try {
    return readJsonFile(file, { fsApi });
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/** 读 install.json：不存在 → null；坏掉 → 抛出。 */
export function readInstallInfo(installRoot, { fsApi = fs } = {}) {
  const file = installFileOf(installRoot);
  try {
    return readJsonFile(file, { fsApi });
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/** 读版本目录里的 package.json（拿 version / appId）。读不出来返回 null，不抛。 */
export function readPackageInfo(programRoot, { fsApi = fs } = {}) {
  try {
    const pkg = readJsonFile(path.join(String(programRoot || ''), 'package.json'), { fsApi });
    return {
      version: typeof pkg?.version === 'string' ? pkg.version.trim() : '',
      appId: typeof pkg?.appId === 'string' ? pkg.appId.trim() : '',
    };
  } catch {
    return null;
  }
}

/** x.y.z[-tag] 比较。正式版 > 同号预发布；解析不出返回 null（不猜）。 */
export function compareVersions(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v || '').trim());
    if (!m) return null;
    return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] < pb.nums[i] ? -1 : 1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  if (pa.pre === pb.pre) return 0;
  return pa.pre < pb.pre ? -1 : 1;
}

/** child 是否在 parent 之内（相等算 false —— "在某个目录里"不包含目录本身）。 */
export function pathInside(child, parent, { platform = process.platform } = {}) {
  const norm = (p) => {
    const out = path.resolve(String(p || ''));
    return platform === 'win32' ? out.toLowerCase() : out;
  };
  const c = norm(child);
  const p = norm(parent);
  if (!p) return false;
  const withSep = p.endsWith(path.sep) ? p : p + path.sep;
  return c.length > p.length && c.startsWith(withSep);
}

/** Windows 路径大小写不敏感。 */
export function pathEq(a, b, { platform = process.platform } = {}) {
  const norm = (p) => {
    const out = path.resolve(String(p || ''));
    return platform === 'win32' ? out.toLowerCase() : out;
  };
  return norm(a) === norm(b);
}

/**
 * 列出可用版本目录（升序）。判据 = <root>/versions/<v>/app/package.json 存在，
 * 且 package.json 里的 version 与目录名一致 —— 不一致的目录是安装中断的残骸，
 * 把它列进"可启动"才会让回滚挑到一个半成品。
 */
export function listVersions(installRoot, { fsApi = fs } = {}) {
  const dir = versionsDirOf(installRoot);
  let names = [];
  try {
    names = fsApi.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e && (e.isDirectory ? e.isDirectory() : true))
      .map((e) => (typeof e === 'string' ? e : e.name))
      .filter((n) => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(n));
  } catch {
    return [];
  }
  const ok = [];
  for (const name of names) {
    const info = readPackageInfo(programRootOf(installRoot, name), { fsApi });
    if (!info || !info.version) continue;
    if (compareVersions(info.version, name) !== 0) continue;
    ok.push({ version: name, programRoot: programRootOf(installRoot, name), appId: info.appId });
  }
  ok.sort((x, y) => compareVersions(x.version, y.version) ?? 0);
  return ok;
}

/** 当前版本目录是否"真的能起"：package.json 在、版本号对得上、appId 对得上。 */
function checkProgram({ installRoot, version, expectedAppId, exists }) {
  const want = String(version || '').trim();
  if (!want) return { ok: false, error: '版本号为空' };
  const programRoot = programRootOf(installRoot, want);
  if (!exists(programRoot)) return { ok: false, error: `版本目录不存在：${programRoot}` };
  const info = readPackageInfo(programRoot);
  if (!info || !info.version) return { ok: false, error: `版本目录里没有可用的 package.json：${programRoot}` };
  if (compareVersions(info.version, want) !== 0) {
    return { ok: false, error: `版本目录名（${want}）与 package.json（${info.version}）不一致：${programRoot}` };
  }
  const appId = info.appId || DEFAULT_APP_ID;
  if (expectedAppId && appId !== expectedAppId) {
    return { ok: false, error: `appId 不匹配（期望 ${expectedAppId}，实际 ${appId}）` };
  }
  return { ok: true, programRoot, version: want, appId };
}

/**
 * 校验 current.json 这份记录本身是否合法，以及它指向的版本能不能起。
 * 返回 {ok:true, programRoot, version, appId} | {ok:false, error}
 */
export function validateCurrent({
  installRoot,
  record,
  expectedAppId = DEFAULT_APP_ID,
  expectedVersion = '',
  exists = (p) => fs.existsSync(p),
} = {}) {
  const cur = record;
  if (!cur || typeof cur !== 'object') return { ok: false, error: 'current.json 内容不是对象' };
  if (Number(cur.schema) !== LAYOUT_SCHEMA) {
    return { ok: false, error: `current.json 的 schema 不是 ${LAYOUT_SCHEMA}（拿到 ${JSON.stringify(cur.schema)}）` };
  }
  const version = typeof cur.current === 'string' ? cur.current.trim() : '';
  if (!version) return { ok: false, error: 'current.json 里没有 current 版本号' };
  if (!(cur.previous === null || cur.previous === undefined || typeof cur.previous === 'string')) {
    return { ok: false, error: 'current.json 的 previous 既不是字符串也不是 null' };
  }
  if (cur.health !== undefined && !isHealthState(cur.health)) {
    return { ok: false, error: `current.json 的 health 非法：${JSON.stringify(cur.health)}` };
  }
  if (expectedVersion && compareVersions(version, expectedVersion) !== 0) {
    return { ok: false, error: `指针版本（${version}）与期望（${expectedVersion}）不一致` };
  }
  return checkProgram({ installRoot, version, expectedAppId, exists });
}

/**
 * 实际该起哪一个版本：先信 current，再退 previous，都不行就明确失败。
 * 回退时会带 fallback:true，让调用方把"这一版是退回来的"写进日志。
 */
export function effectiveProgram({
  installRoot,
  record,
  expectedAppId = DEFAULT_APP_ID,
  exists = (p) => fs.existsSync(p),
} = {}) {
  const primary = validateCurrent({ installRoot, record, expectedAppId, exists });
  if (primary.ok) return { ...primary, fallback: false };
  const previous = typeof record?.previous === 'string' ? record.previous.trim() : '';
  if (!previous) return { ok: false, error: primary.error, fallback: false };
  const second = checkProgram({ installRoot, version: previous, expectedAppId, exists });
  if (second.ok) {
    return { ...second, fallback: true, reason: `当前版本不可用（${primary.error}），退回上一版 ${previous}` };
  }
  return { ok: false, error: `${primary.error}；上一版 ${previous} 也不可用（${second.error}）`, fallback: false };
}

/**
 * 清掉多余版本目录（只留 keep 里的）。best-effort：删不掉就留着并如实返回，
 * 绝不把"没删掉"报成"删掉了"。
 */
export function pruneVersions(installRoot, { keep = [], fsApi = fs, rm = null } = {}) {
  const keepSet = new Set(keep.filter((v) => typeof v === 'string' && v).map((v) => v.trim()));
  const removed = [];
  const failed = [];
  const dir = versionsDirOf(installRoot);
  let names = [];
  try {
    names = fsApi.readdirSync(dir).filter((n) => typeof n === 'string');
  } catch {
    return { removed, failed };
  }
  for (const name of names) {
    if (keepSet.has(name)) continue;
    const target = versionDirOf(installRoot, name);
    try {
      if (rm) rm(target);
      else fsApi.rmSync(target, { recursive: true, force: true });
      removed.push(name);
    } catch (err) {
      failed.push({ version: name, error: String(err && err.message ? err.message : err) });
    }
  }
  return { removed, failed };
}
