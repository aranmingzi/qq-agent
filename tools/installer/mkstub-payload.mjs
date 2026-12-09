// 造一份"够编译、够跑分支"的最小载荷，专门给 installer 的隔离测试用。
// 不用真实 440MB 载荷：测的是 NSIS 分支逻辑（.onInit 闸门、IsRegistered 四条判据、
// 卸载段自判），载荷里每个必需路径存在即可。
//
// 用法：node tools/installer/mkstub-payload.mjs [--out dsh-work/nsigatetest/payload] [--version 9.9.9]

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const args = process.argv.slice(2);
const argOf = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const VERSION = argOf('--version', '9.9.9');
const OUT = path.resolve(argOf('--out', path.join(ROOT, 'dsh-work', 'nsigatetest', 'payload')));

const W = (rel, content = '') => {
  const p = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
};

fs.rmSync(OUT, { recursive: true, force: true });

// 根文件
W('BUILD-INFO.txt', `stub payload\nversion=${VERSION}\n`);
W('LICENSE', 'stub license\n');
W('README.html', '<html><body>stub</body></html>\n');
W('THIRD-PARTY-NOTICES.md', '# stub\n');
W('install.json', JSON.stringify({ schema: 1, version: VERSION, layout: 'versioned' }, null, 2) + '\n');
W('current.json', JSON.stringify({ schema: 1, current: VERSION, previous: null, health: 'ok', failures: 0 }, null, 2) + '\n');
W('payload-manifest.json', JSON.stringify({ schema: 1, version: VERSION, files: [] }, null, 2) + '\n');
W('payload-manifest.json.sig', 'c3R1Yg==\n');

// launcher 三件（.onInit 的第二道闸门就看 launcher.mjs）
W('launcher/launcher.mjs', "console.log('stub launcher');\n");
W('launcher/QQAgent.vbs', 'WScript.Quit 0\n');
W('launcher/install-layout.js', "export const LAYOUT_SCHEMA = 1;\n");

// runtime：只放一个占位文件，名字必须和 APP_EXE 一致（.onInit 第一道闸门）
W('runtime/electron/StubTest Agent.exe', 'MZ stub\n');
W('runtime/electron/locales/zh-CN.pak', 'stub\n');
W('runtime/electron/locales/en-US.pak', 'stub\n');

// 协议端与用户数据骨架
W('snowluma/napcat.mjs', "console.log('stub napcat');\n");
W('snowluma/NapCatWinBootMain.exe', 'MZ stub\n');
W('snowluma/NapCatWinBootHook.dll', 'MZ stub\n');
W('snowluma/qqnt.json', '{}\n');
W('snowluma/config/onebot11.json', '{}\n');
W('snowluma/logs/.keep', '');
W('data/config.example.json', '{}\n');

// 程序目录
W(`versions/${VERSION}/app/package.json`, JSON.stringify({ name: 'qq-agent-stub', version: VERSION }, null, 2) + '\n');
W(`versions/${VERSION}/app/electron/main.js`, "console.log('stub main');\n");
W(`versions/${VERSION}/app/src/app.js`, "console.log('stub app');\n");
W(`versions/${VERSION}/app/src/config.js`, 'export {};\n');
W(`versions/${VERSION}/app/src/boot-rollback.js`, 'export {};\n');
W(`versions/${VERSION}/app/scripts/diag.mjs`, "console.log('stub diag');\n");
W(`versions/${VERSION}/app/ui-console/index.html`, '<html><body>stub</body></html>\n');
W(`versions/${VERSION}/app/assets/icon.ico`, 'stub\n');

console.log(`+ 最小载荷：${OUT}`);
console.log(`  版本 ${VERSION}，文件清单：`);
console.log('  根 8 个 / launcher 3 个 / runtime 3 个 / snowluma 7 个 / data 1 个 / 程序目录 8 个');
