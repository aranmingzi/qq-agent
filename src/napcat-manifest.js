// 注入清单（qqnt.json）与本机 QQ 版本的对齐。
//
// 为什么要有这个模块：NapCat 用 `qqnt.json` 冒充 QQ 的 `resources/app/package.json`，
// 引导器拿它去覆盖 Electron 的启动入口。清单里写的是哪个版本 + 哪个 main，
// 就必须跟**真正被启动的那份 QQ** 一致 —— 不一致时注入本身是成功的，
// 但 NapCat 会在原生层秒崩，日志停在 `[FFmpeg]` 就断，面板却还显示"已启动"。
//
// 2026-11 上游 NapCatQQ 撤库之后，这条对齐**没有任何版本能帮你做**了：
// 以前 QQ 升级 + NapCat 升级是一起发生的，现在 NapCat 版本永远停在本地这一份，
// 每次 QQ 自动升级都会单独把清单变成过期状态。所以对齐必须变成启动前自动动作。
//
// 判据来源优先级（都只读，不改 QQ 安装目录）：
//   ① versions/config.json 的 curVersion —— QQ 自己的"当前在用哪个版本"的账本
//   ② versions/<最高 build>/resources/app/package.json —— 账本缺字段时的兜底
//   ③ 直接 Glob versions/ 下 build 号最大的目录
// 三者不一致时以 ① 为准并记一条 note：QQ 热更新切换版本的瞬间，账本比目录可靠。
import fs from 'node:fs';
import path from 'node:path';

/** QQ 安装根下放各版本目录的那一层。 */
const VERSIONS_DIRNAME = 'versions';

/** 版本目录名形状：9.9.36-53644 */
const VERSION_DIR_RE = /^\d+\.\d+\.\d+-\d+$/;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/**
 * 从 QQ.exe 的路径推安装根。
 * QQ.exe 固定在安装根，版本目录在 <根>/versions/<ver>/ 下 —— 这是 QQNT 的布局，
 * 9.9.1 之后没变过。
 */
export function qqInstallRoot(qqExe) {
  const exe = String(qqExe || '').trim();
  if (!exe) return '';
  return path.dirname(path.resolve(exe));
}

/** 列出本机所有版本目录，按 build 号从大到小。 */
export function listQQVersionDirs(root) {
  const versionsRoot = path.join(String(root || ''), VERSIONS_DIRNAME);
  if (!isDir(versionsRoot)) return [];
  const out = [];
  for (const name of fs.readdirSync(versionsRoot)) {
    if (!VERSION_DIR_RE.test(name)) continue;
    const dir = path.join(versionsRoot, name);
    if (!isDir(dir)) continue;
    out.push({ name, dir, build: Number(name.split('-')[1]) || 0 });
  }
  return out.sort((a, b) => b.build - a.build);
}

/**
 * 本机 QQ 当前在用的版本与它那份 package.json。
 *
 * 返回 { version, buildVersion, appDir, packageJson, source, notes[] }，拿不到就返回 { error }。
 * **不抛异常**：这个函数在启动路径上，抛出去会变成"点了没反应"。
 */
export function detectQQVersion(qqExe) {
  const notes = [];
  const root = qqInstallRoot(qqExe);
  if (!root) return { error: '拿不到 QQ 安装目录（qqExe 为空）' };
  if (!isDir(root)) return { error: `QQ 安装目录不存在：${root}` };

  const byBuild = listQQVersionDirs(root);
  const ledger = readJson(path.join(root, VERSIONS_DIRNAME, 'config.json')) || {};
  const current = String(ledger.curVersion || '').trim();

  // ① 账本里写的那一个
  let pick = current ? byBuild.find((v) => v.name === current) : null;
  let source = 'versions/config.json';
  if (!pick && current) {
    // 账本写了但目录不在：QQ 升级到一半/被手工删过。退回最高 build。
    notes.push(`versions/config.json 说当前是 ${current}，但该目录不存在，改用最高 build`);
  }
  if (!pick) {
    pick = byBuild[0] || null;
    source = 'versions/ 最高 build';
  }
  if (!pick) return { error: `${root}\\${VERSIONS_DIRNAME} 下没有任何版本目录` };

  const appDir = path.join(pick.dir, 'resources', 'app');
  const pkgPath = path.join(appDir, 'package.json');
  const pkg = readJson(pkgPath);
  if (!pkg) return { error: `读不到 ${pkgPath}` };

  // 账本落后于目录时也要说清楚：热更新落地了新目录但还没切 curVersion，
  // 下次启动就会切过去，那时候清单又得重建一次。
  const newest = byBuild[0];
  if (newest && newest.name !== pick.name) {
    notes.push(`磁盘上还有更新的 ${newest.name}（账本仍记 ${pick.name}），下次 QQ 启动可能切过去`);
  }
  // 还没装的更新包
  const versionsRoot = path.join(root, VERSIONS_DIRNAME);
  try {
    for (const f of fs.readdirSync(versionsRoot)) {
      if (!/^\d+\.\d+\.\d+-\d+-\d+\.\d+\.\d+-\d+\.zip$/.test(f)) continue;
      notes.push(`发现待安装的更新包 ${f}`);
    }
  } catch { /* 读不到就算了 */ }

  return {
    version: pick.name,
    buildVersion: String(pkg.buildVersion || pick.build.split('-')[1] || ''),
    appDir,
    packageJson: pkgPath,
    pkg,
    source,
    notes
  };
}

/**
 * 按本机 QQ 的 package.json 造清单：**原样照抄，只改 main**。
 *
 * 为什么原样照抄：清单会被 QQ 当成自己的 package.json 用，
 * 少一个字段就是另一种崩溃（`isPureShell` / `isByteCodeShell` / `eleArch` 都参与启动决策）。
 * 9.9.36 起 QQ 的 main 是 `./application.asar/app_launcher/index.js` 且**没有 verHash**，
 * 照抄旧版清单（9.9.22 那份带 verHash 的）会让 NapCat 崩在原生层。
 */
export function buildPatchManifest(detected) {
  if (!detected || detected.error) return { error: (detected && detected.error) || '没有检测结果' };
  const base = detected.pkg;
  const out = {
    ...base,
    main: './loadNapCat.js',
    version: detected.version,
    buildVersion: detected.buildVersion
  };
  // 老版本 QQ 有这三个字段，新版本没有；带着旧值会让版本比对直接不通过。
  delete out.verHash;
  delete out.linuxVersion;
  delete out.linuxVerHash;
  return { json: out, text: JSON.stringify(out, null, 2) + '\n' };
}

/**
 * 现清单是否已经跟本机 QQ 对齐（只看两个决定启动的字段）。
 *
 * 注意「文件不存在」**不是 error**：那是首次启动/换机器时的正常状态，要求写。
 * 反过来，把它当 error 会让 ensure 直接失败 —— 装完就没有 qqnt.json 了，
 * 而启动路径又"失败不拦启动"，最后表现成"面板起来了、3003 没人听"。
 */
export function manifestStatus(dir, detected) {
  const want = buildPatchManifest(detected);
  if (want.error) return { aligned: false, error: want.error };
  const curPath = path.join(String(dir || ''), 'qqnt.json');
  const cur = readJson(curPath);
  if (!cur) return { aligned: false, current: null, want, path: curPath };
  const aligned = cur.main === want.json.main && cur.version === want.json.version;
  return { aligned, current: cur, want, path: curPath };
}

/**
 * 对齐（幂等）：已经对齐就什么都不写。
 *
 * 改动前把原文件留成 `qqnt.json.bak-<时间戳>`，因为这也是注入用的关键文件，
 * 出问题时唯一能回退的就是这一份。
 */
export function ensurePatchManifest(dir, detected, { log = () => {}, force = false } = {}) {
  const st = manifestStatus(dir, detected);
  if (st.error) return { ok: false, error: st.error, changed: false };
  if (st.aligned && !force) {
    return { ok: true, changed: false, version: st.current.version, path: st.path };
  }
  const bak = `${st.path}.bak-${new Date().toISOString().replace(/[-:T]/g, '').replace(/\..*$/, '')}`;
  try {
    if (fs.existsSync(st.path)) fs.copyFileSync(st.path, bak);
    fs.writeFileSync(st.path, st.want.text, 'utf8');
  } catch (e) {
    return { ok: false, error: `写 qqnt.json 失败：${e && e.message ? e.message : e}`, changed: false };
  }
  const from = st.current ? st.current.version : '(缺)';
  log(`[注入清单] ${from} → ${st.want.json.version}（源：${detected.packageJson}），旧文件留 ${path.basename(bak)}`);
  return { ok: true, changed: true, from, to: st.want.json.version, backup: bak, path: st.path };
}

/**
 * 记下"上次见过的 QQ 版本"，版本变化时返回 { changed, from, to }。
 *
 * 为什么单独记：清单对齐只解决"Electron 入口对不上"，解决不了"新版 QQ 的原生层
 * 已经跟 NapCat 4.18.41 不兼容"。后者不报错 —— 表现就是 3003 一直没人听。
 * 有这条记录，日志里就能出现一句"QQ 从 A 升到 B 了"，而不是让人从一堆
 * `[FFmpeg]` 日志里猜。上游停更之后，这是唯一能定位"到底是谁变了"的线索。
 *
 * 写失败就当没记过，不抛异常（这条路径在启动流程上）。
 */
export function noteQQVersion(stateFile, version, { log = () => {} } = {}) {
  const now = String(version || '').trim();
  if (!now) return { changed: false };
  const prev = readJson(stateFile);
  const from = prev && prev.version ? String(prev.version) : '';
  if (from === now) return { changed: false, from, to: now };
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({
      version: now,
      seenAt: new Date().toISOString(),
      previous: from || null
    }, null, 2) + '\n', 'utf8');
  } catch {
    return { changed: false, from, to: now };
  }
  if (from) {
    // 只有"确认变过"才喊；首次记录（from 为空）不吵。
    log(`[QQ 版本] ${from} → ${now}：QQ 升级了。注入清单已按新版本重建；`
      + '若协议端起来后 3003 一直没人听，先怀疑新版 QQ 与 NapCat 4.18.41 的原生层不兼容'
      + '（日志通常停在 [FFmpeg]），此时该回退 QQ 版本，而不是继续调 NapCat。');
  }
  return { changed: true, from, to: now };
}
