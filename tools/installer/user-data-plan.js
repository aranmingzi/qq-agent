// 安装器的用户数据保护方案 —— 构建期自检（2026-11-03）
//
// 为什么单独成文件：这段判据要能被 test/test-installer-user-data.mjs 直接 import 着测。
// 塞在 tools/make-installer.mjs 里就只能靠"真跑一次 5 分钟的完整构建"来验证，
// 而这条闸的意义恰恰是"构建前就拦住"，它自己不能是个只能远端验证的黑盒。
//
// 背景：安装器靠「两趟 File + SetOverwrite」保住装机用户数据（tools/installer/installer.nsi 的
// SEC_CORE）。第二趟要强制刷新程序区，同时放过 snowluma 的用户目录，用的是
//   File /r /x "config" /x "logs" /x "cache" "<APP_SRC>\snowluma\*.*"
// 而 /x 的实测语义（probe7~probe10 四组 NSIS 探针）是：**裸目录名在整个递归树的任意深度匹配**。
// snowluma 树下只要出现第二层叫 config/logs/cache 的目录，里面的程序文件会被一起排掉 ——
// 升级后那些文件还留在机器上，但永远是旧的，而且没有任何报错。
// 这种"排错了也不报错"的失败模式必须在构建期拦住。
import fs from 'node:fs';
import path from 'node:path';

/** 用户数据目录的裸名。installer.nsi 的 /x 参数必须与这份清单逐字一致。 */
export const USER_DIR_NAMES = ['config', 'logs', 'cache'];

/** 协议端里必须随安装包一起存在的东西（少一项，新装机就少一份运行结构）。 */
export const REQUIRED_STAGE_PATHS = [
  'data',
  'data/config.json',
  'data/config.example.json',
  'snowluma/config',
  'snowluma/config/onebot11.json',
  'snowluma/napcat.mjs',
];

function exists(p) {
  try { fs.accessSync(p); return true; } catch (err) { return false; }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch (err) { return false; }
}

/** 递归列出 dir 下所有「目录」，返回相对 dir 的 posix 路径。 */
export function listDirs(dir) {
  const out = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const full = rel ? path.join(dir, rel) : dir;
    let ents;
    try { ents = fs.readdirSync(full, { withFileTypes: true }); } catch (err) { continue; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const r = rel ? rel + '/' + e.name : e.name;
      out.push(r);
      stack.push(r);
    }
  }
  return out;
}

/**
 * snowluma 树下所有叫 config/logs/cache 的目录里，哪些不是顶层的。
 * 非空 = installer.nsi 的裸名 /x 会误伤程序文件，必须拦构建。
 */
export function findNestedUserDirs(stage) {
  const sl = path.join(stage, 'snowluma');
  if (!isDir(sl)) return [];
  return listDirs(sl)
    .filter((rel) => USER_DIR_NAMES.indexOf(path.posix.basename(rel)) >= 0)
    .filter((rel) => rel.indexOf('/') >= 0)
    .sort();
}

/** 安装器脚本里是否还写着两趟覆盖开关，以及有没有回退到旧的 Rename 方案。 */
export function inspectInstallerScript(nsiPath) {
  let src = '';
  try { src = fs.readFileSync(nsiPath, 'utf8'); } catch (err) { return { readable: false }; }
  // 只认指令行：注释里为了解释历史必然会提到 _qqagent_preserve，
  // 拿整份文件做正则会让"把坑写清楚"反而触发断言。
  const code = src.split(/\r?\n/).filter((l) => l.trim().charAt(0) !== ';').join('\n');
  return {
    readable: true,
    hasOverwriteOff: /SetOverwrite\s+off/i.test(code),
    hasOverwriteOn: /SetOverwrite\s+on/i.test(code),
    hasLegacyPreserveRename: /_qqagent_preserve/i.test(code),
  };
}

/**
 * 跑完整套构建期断言。
 * 返回 { ok, problems: string[], notes: string[] } —— 调用方只管打印与决定死活。
 */
export function checkUserDataRefreshPlan(opts) {
  const o = opts || {};
  const stage = o.stage;
  const root = o.root || path.dirname(stage);
  const problems = [];
  const notes = [];

  if (!stage || !isDir(stage)) {
    return { ok: false, problems: ['载荷目录不存在：' + stage], notes: notes };
  }
  const sl = path.join(stage, 'snowluma');
  if (!isDir(sl)) {
    problems.push('载荷里没有 snowluma/，安装器第二趟的 /x 断言无从校验');
    return { ok: false, problems: problems, notes: notes };
  }

  // ① /x 的裸名只能命中用户目录本身
  const nested = findNestedUserDirs(stage);
  if (nested.length) {
    problems.push('snowluma 树下有嵌套的 ' + USER_DIR_NAMES.join('/') + ' 目录，安装器 /x 会把它们一起排掉：'
      + nested.slice(0, 8).map((r) => 'snowluma/' + r).join(', ')
      + (nested.length > 8 ? ' … 共 ' + nested.length + ' 个' : '')
      + '。处理：改目录名，或改 installer.nsi 的刷新方式。');
  } else {
    const top = USER_DIR_NAMES.filter((n) => isDir(path.join(sl, n)));
    notes.push('snowluma 的 ' + USER_DIR_NAMES.join('/') + ' 只在顶层（' + (top.join(', ') || '无') + '），/x 不会误伤程序文件');
  }

  // ② 用户区与协议端种子齐备 —— 第一趟必须能把它们铺出来
  const missing = REQUIRED_STAGE_PATHS.filter((rel) => !exists(path.join(stage, rel)));
  if (missing.length) {
    for (const rel of missing) problems.push('载荷缺 ' + rel + '（新装机会少这一项）');
  } else {
    notes.push('用户区与协议端种子齐备（' + REQUIRED_STAGE_PATHS.length + ' 项）');
  }

  // ③ 出厂种子不能带主人的 key
  const seed = path.join(stage, 'data', 'config.json');
  if (exists(seed)) {
    let key = '';
    try { key = String((JSON.parse(fs.readFileSync(seed, 'utf8')).api || {}).apiKey || ''); } catch (err) { key = ''; }
    if (key) problems.push('载荷 data/config.json 里还有 apiKey（出厂种子必须脱敏）');
    else notes.push('出厂种子 data/config.json 的 apiKey 已清空');
  }

  // ④ 安装器不能回退到会被静默失败的 Rename 方案
  const nsi = o.nsiPath || path.join(root, 'tools', 'installer', 'installer.nsi');
  const ins = inspectInstallerScript(nsi);
  if (!ins.readable) {
    problems.push('读不到安装器脚本：' + nsi);
  } else if (!ins.hasOverwriteOff || !ins.hasOverwriteOn) {
    problems.push('installer.nsi 缺少两趟覆盖开关（SetOverwrite off/on）—— 升级会覆盖用户数据');
  } else if (ins.hasLegacyPreserveRename) {
    problems.push('installer.nsi 里还有旧的 _qqagent_preserve Rename 方案（占用时静默失败）');
  } else {
    notes.push('installer.nsi 仍是两趟 + SetOverwrite 方案（没有回退到 Rename）');
  }

  return { ok: problems.length === 0, problems: problems, notes: notes };
}
