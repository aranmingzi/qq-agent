// 引擎脚本自举（安装包 → engines/）
//
// 背景（2026-11-15 补丁线遗留问题）：
//   安装包装的是 versions/<v>/app（代码），几十 GB 的引擎在 <安装根>/engines（junction / 7z 解出来）。
//   但「引擎侧的小脚本」是代码不是权重：seed-vc/seedvc_service.py、seedvc_cli.py 这类
//   既在 engines/ 下被 spawn，又必须随版本一起更新。它们以前只在 --with-ai 便携包里出现，
//   补丁（payload = versions/<v>/app）从来不带 → 换一台机器 / 重装 engines 就「找不到服务脚本」。
//
// 做法：把 app 里随包带的那一份复制到 ENGINE_ROOT 对应目录。
//   - 内容相同 → 跳过（不碰用户手改过的运行时配置）
//   - 只写这几个明确列出的文件，绝不整目录覆盖（engines/seed-vc/state 有运行态）
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, ENGINE_ROOT } from './config.js';

/** 需要从程序目录同步到 engines/ 的脚本清单。新增引擎服务时往这里加一行。 */
export const ENGINE_SCRIPT_SETS = [
  { dir: 'seed-vc', files: ['seedvc_service.py', 'seedvc_cli.py'] },
];

/**
 * 把程序目录里的引擎脚本同步到 ENGINE_ROOT。
 * @param {{log?: Function|null}} opts
 * @returns {{copied: string[], same: string[], missing: string[], failed: {file:string, error:string}[], engineRoot: string}}
 */
export function ensureEngineScripts({ log = null } = {}) {
  const out = { copied: [], same: [], missing: [], failed: [], engineRoot: ENGINE_ROOT };
  for (const set of ENGINE_SCRIPT_SETS) {
    const fromDir = path.join(ROOT, set.dir);
    const toDir = path.join(ENGINE_ROOT, set.dir);
    for (const name of set.files) {
      const src = path.join(fromDir, name);
      const dst = path.join(toDir, name);
      const rel = set.dir + '/' + name;
      if (!fs.existsSync(src)) { out.missing.push(rel); continue; }
      try {
        const a = fs.readFileSync(src);
        const b = fs.existsSync(dst) ? fs.readFileSync(dst) : null;
        if (b && a.equals(b)) { out.same.push(rel); continue; }
        fs.mkdirSync(toDir, { recursive: true });
        fs.writeFileSync(dst, a);
        out.copied.push(rel);
      } catch (e) {
        out.failed.push({ file: rel, error: String(e?.message ?? e) });
      }
    }
  }
  if (log && (out.copied.length || out.failed.length)) {
    log('[engines] 自举脚本：' + (out.copied.join(', ') || '无') +
      (out.failed.length ? '；失败 ' + out.failed.map((f) => f.file + '(' + f.error + ')').join(', ') : ''));
  }
  return out;
}

/** 引擎装配体检：给 /api/sing 用，告诉前端「引擎根本没装」还是「装了但缺文件」。 */
export function engineLayout() {
  const has = (p) => { try { return fs.existsSync(p); } catch { return false; } };
  const dirs = ['gpt-sovits-app', 'gpt-sovits-models', 'diffsinger-hutao', 'diffsinger-env', 'seed-vc', 'seed-vc-app', 'songs'];
  const present = dirs.filter((d) => has(path.join(ENGINE_ROOT, d)));
  return {
    root: ENGINE_ROOT,
    present,
    absent: dirs.filter((d) => !present.includes(d)),
    seedvcScript: has(path.join(ENGINE_ROOT, 'seed-vc', 'seedvc_service.py')),
  };
}
