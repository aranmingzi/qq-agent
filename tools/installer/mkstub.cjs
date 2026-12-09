// 把 installer.nsi 改成一个"隔离命名空间"的测试版：包名、exe 名、注册表键、默认安装目录
// 全部换成 QQAgentStubTest，这样测「全新装 / 旁观者 / 修复 / 升级」这些分支时，
// 既碰不到 HKCU\Software\QQAgent，也碰不到用户的桌面与开始菜单。
//
// 为什么必须有这个工具：
//   2026-11-02 的历史测试用**真实包名**往 %TEMP% 装了一份，installer.nsi 当时无条件写
//   HKCU\Software\QQAgent\InstallPath、写卸载登记、重建桌面快捷方式 —— 临时目录一删，
//   用户桌面上的 QQ Agent 就打不开了。真身一直是好的，被打断的是"名字"。
//   现在 installer.nsi 有 DecideRegistration 闸门兜底，但测分支时仍然应该整套换名。
//
// 用法：
//   node tools/installer/mkstub.cjs                     # → dsh-work/nsigatetest/installer.stub.nsi
//   node tools/installer/mkstub.cjs --out <path.nsi>
//
// 之后配一份最小载荷编译（别用真实 440MB 载荷，没必要）：
//   ./dsh-work/nsis/makensis.exe -V2 -DAPP_VERSION=9.9.9 -DAPP_BUILD_AT=2026-01-01T00:00:00Z \
//     -DAPP_SRC=<stub 载荷目录> -DOUT_FILE=<输出.exe> -DASSET_DIR=tools/installer \
//     dsh-work/nsigatetest/installer.stub.nsi
//
// 载荷最小集（缺一个 .onInit 或 Section 就会报错）：
//   BUILD-INFO.txt LICENSE README.html THIRD-PARTY-NOTICES.md install.json
//   payload-manifest.json payload-manifest.json.sig
//   current.json  launcher/launcher.mjs  launcher/QQAgent.vbs  launcher/install-layout.js
//   runtime/electron/x.bin  snowluma/x.bin  versions/<v>/app/package.json  data/config.example.json

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const SRC = path.join(ROOT, 'tools', 'installer', 'installer.nsi');

const args = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

const OUT = path.resolve(argOf('--out', path.join(ROOT, 'dsh-work', 'nsigatetest', 'installer.stub.nsi')));

if (!fs.existsSync(SRC)) {
  console.error(`x 找不到源文件：${SRC}`);
  process.exit(1);
}

let text = fs.readFileSync(SRC, 'utf8');
text = text.replace(/^\uFEFF/, ''); // 先剥 BOM，稍后统一补

// 顺序有讲究：
//   ① 先换 "QQ Agent.exe"（最长的名字），否则会变成 "StubTest Agent StubTest.exe"
//   ② 再换 "QQ Agent"（产品名、快捷方式名、BrandingText）
//   ③ 最后换裸的 "QQAgent"（InstallDir、APP_REGKEY、APP_UNINSTKEY 里的目录/键名）
//      —— 步骤 ② 的产物里没有 "QQAgent" 子串，所以 ③ 不会二次替换
const RULES = [
  ['QQ Agent.exe', 'StubTest Agent.exe'],
  ['QQ Agent', 'QQ Agent StubTest'],
  ['QQAgent', 'QQAgentStubTest'],
];

// QQAgent.vbs 是**磁盘上真实存在的文件名**（launcher/QQAgent.vbs），不能被改名 ——
// 否则 CreateShortCut 造出来的 lnk 指向一个不存在的文件，测试就白做了。
// 先用占位符护住，替换完再还原。
const VBS = '\u0000QQAGENT_VBS_PLACEHOLDER\u0000';
text = text.split('QQAgent.vbs').join(VBS);

for (const [from, to] of RULES) {
  text = text.split(from).join(to);
}

text = text.split(VBS).join('QQAgent.vbs');

// 头部加一段醒目注释，防止有人把 stub 当正式安装器拿去发
text = text.replace(
  /^﻿?;/,
  '; ############################################################################\n' +
    '; # 这是 mkstub.cjs 生成的隔离测试版，不是正式安装器！                        #\n' +
    '; # 包名/键名/目录都换成 QQAgentStubTest，只用来测安装分支。                 #\n' +
    '; ############################################################################\n' +
    ';'
);

fs.mkdirSync(path.dirname(OUT), { recursive: true });
// NSIS 只认 UTF-8 BOM 的脚本，漏了会 Bad text encoding: <file>:2
fs.writeFileSync(OUT, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]));

console.log(`+ 已生成隔离测试安装器脚本：${OUT}`);
console.log(`  安装根：$LOCALAPPDATA\\Programs\\QQAgentStubTest`);
console.log(`  注册表：HKCU\\Software\\QQAgentStubTest / ...\\Uninstall\\QQAgentStubTest`);
console.log(`  产物建议另起名，别和 QQagent-Setup-*.exe 混在一起`);
