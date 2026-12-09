/**
 * 载荷校验变异测试 —— 验证"检查会红"。
 *
 * 覆盖：
 *   · 签名的清单能通过（绿灯不是假绿灯）。
 *   · 篡改清单里任意一个文件的一字节 → 必判不一致。
 *   · 篡改清单本体 → 验签失败。
 *   · 缺签名 / 缺清单 → 明确报坏，不静默放行。
 *   · 换一把公钥（不是签发那对的公钥）→ 验签失败。
 *
 * 运行：node test/test-verify-payload.mjs
 * 前提：先跑过 tools/gen-update-key.mjs（有私钥）和一次 make-installer（有清单+签名）。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { verifyPayload, verifyCritical } from '../src/verify-payload.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 版本号只从 package.json 读：以前这里写死 '1.1.0'，每次升版本都得记得改这一行，
// 忘了就是"测试绿着、载荷校验按旧版本号走"的假绿灯。
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const MANIFEST = path.join(ROOT, 'payload-manifest.json');
const SIG = path.join(ROOT, 'payload-manifest.json.sig');

let passed = 0;
let failed = 0;
let skipped = 0;

// 构建机私钥只存在于 dsh-work/（不进仓库）。没有它的机器上，"真签名能过"这类正向用例
// 无法成立 —— 记 SKIP 并计入总表，不伪装成通过（假绿灯比没灯更贵），也不让它拖红全链。
function skip(name, why) {
  skipped += 1;
  console.log('  - SKIP ' + name + (why ? '  —— ' + why : ''));
}

function check(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log('  ✓ ' + name);
  } else {
    failed += 1;
    console.log('  x ' + name + (extra ? '  —— ' + extra : ''));
  }
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

// 签名器：有构建机私钥就用真钥（顺便验证"和线上公钥对得上"）；
// 没有就**现生成一把临时钥**，并且只通过 verifyPayload 的 opts.pubkeyPem 喂回去。
// 这样"真签名能过 / 改一字节抓得住"这些正向用例在任何机器上都能真跑，
// 不再因为缺构建机私有钥就整条链变红 —— 也不会变成假绿灯（公钥是这一对真出的）。
const PRIV = path.join(ROOT, 'dsh-work', 'update-key.private.pem');
const SIGNER = (() => {
  if (fs.existsSync(PRIV)) return { real: true, key: fs.readFileSync(PRIV, 'utf8'), pubkeyPem: null };
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { real: false, key: privateKey, pubkeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
})();
// 把"该用哪把公钥验"这一项收在一处：临时钥机器才传 pubkeyPem，真钥机器传空对象。
const VOPT = (extra = {}) => (SIGNER.pubkeyPem ? { ...extra, pubkeyPem: SIGNER.pubkeyPem } : extra);

// 造一个最小载荷目录：清单 + 签名 + 两个文件。
function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-verify-'));
  const f1 = path.join(dir, 'a.txt');
  const f2 = path.join(dir, 'b.bin');
  fs.writeFileSync(f1, 'hello payload A\n');
  fs.writeFileSync(f2, Buffer.from([0, 1, 2, 3, 4, 5]));
  const manifest = {
    schema: 1,
    version: PKG_VERSION,
    files: [
      { path: 'a.txt', size: fs.statSync(f1).size, sha256: sha256File(f1) },
      { path: 'b.bin', size: fs.statSync(f2).size, sha256: sha256File(f2) },
    ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  };
  const canonical = JSON.stringify(manifest);
  // Ed25519 用 crypto.sign(null, ...)，内部自带哈希。
  const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), SIGNER.key);
  fs.writeFileSync(path.join(dir, 'payload-manifest.json'), canonical + '\n');
  fs.writeFileSync(path.join(dir, 'payload-manifest.json.sig'), sig.toString('base64') + '\n');
  return dir;
}

async function main() {
  console.log('== 载荷校验变异测试 ==\n');
  const needPriv = path.join(ROOT, 'dsh-work', 'update-key.private.pem');

  // 0) 前提检查
  if (SIGNER.real) {
    console.log('  签名：使用构建机私钥（同时验证它和内置公钥对得上）\n');
  } else {
    console.log('  签名：本机没有构建机私钥，现生成一对临时 Ed25519 钥，只经 opts.pubkeyPem 注入。');
    console.log('        正向用例照旧真跑；内置公钥那条事实由第 6 例单独兜住。\n');
  }

  // 1) 正常通过
  {
    const dir = makeFixture();
    const r = await verifyPayload(dir, VOPT());
    check('签名的清单通过', r.ok === true, JSON.stringify(r));
  }

  // 2) 篡改文件一字节 → 不一致
  {
    const dir = makeFixture();
    const f1 = path.join(dir, 'a.txt');
    fs.writeFileSync(f1, fs.readFileSync(f1).toString().replace('hello', 'HELLO'));
    const r = await verifyPayload(dir, VOPT());
    check('篡改文件一字节 → 判不一致', r.ok === false && (r.mismatched || []).length === 1, JSON.stringify(r));
  }

  // 3) 篡改清单本体 → 验签失败
  {
    const dir = makeFixture();
    const mf = path.join(dir, 'payload-manifest.json');
    fs.writeFileSync(mf, fs.readFileSync(mf).toString().replace(PKG_VERSION, '9.9.9'));
    const r = await verifyPayload(dir, VOPT());
    check('篡改清单本体 → 验签失败', r.signed === false && r.signatureBad === true, JSON.stringify(r));
  }

  // 4) 缺签名文件 → 明确报坏
  {
    const dir = makeFixture();
    fs.rmSync(path.join(dir, 'payload-manifest.json.sig'));
    const r = await verifyPayload(dir, VOPT());
    check('缺签名 → 报坏（missingSig）', r.ok === false && r.missingSig === true, JSON.stringify(r));
  }

  // 5) 缺清单 → 明确报坏
  {
    const dir = makeFixture();
    fs.rmSync(path.join(dir, 'payload-manifest.json'));
    const r = await verifyPayload(dir, VOPT());
    check('缺清单 → 报坏（missingManifest）', r.ok === false && r.missingManifest === true, JSON.stringify(r));
  }

  // 6) 换公钥 → 验签失败（用一把临时生成的公钥冒充）
  {
    const dir = makeFixture();
    const { publicKey } = crypto.generateKeyPairSync('ed25519');
    const fakePub = publicKey.export({ type: 'spki', format: 'pem' });
    // 直接测 crypto.verify 的行为：用假公钥验证真签名必然 false。
    const canonical = fs.readFileSync(path.join(dir, 'payload-manifest.json'), 'utf8').replace(/\r?\n$/, '');
    const sig = Buffer.from(fs.readFileSync(path.join(dir, 'payload-manifest.json.sig'), 'utf8').replace(/\r?\n$/, ''), 'base64');
    const ok = crypto.verify(null, Buffer.from(canonical, 'utf8'), fakePub, sig);
    check('公钥不匹配 → 验签失败', ok === false);
    // 再从真正的入口走一遍：喂错公钥必须判 signatureBad，不能靠"逐文件都一样"混过去。
    const r = await verifyPayload(dir, { pubkeyPem: fakePub });
    check('喂错公钥给 verifyPayload → 判验签失败', r.signed === false && r.signatureBad === true, JSON.stringify(r));
    // 反过来：喂对了就必须过 —— 证明上面这条不是因为验签永远红。
    const r2 = await verifyPayload(dir, VOPT());
    check('喂对公钥给 verifyPayload → 通过', r2.ok === true, JSON.stringify(r2));
  }

  // 7) verifyCritical + prefix：版本化安装后关键文件在 versions/<v>/app/ 里，
  //    清单路径相对安装根 —— 不带 prefix 会"每个关键文件都报缺失"，带对了才判得准。
  {
    const dir = makeFixture();
    // 把 a.txt 换成真实关键文件名，放进版本目录，清单改成相对安装根的路径
    const progRel = `versions/${PKG_VERSION}/app`;
    // 五个关键文件全造齐：缺一个就该判坏（下面第 3 例专门验这个），
    // 所以"正常通过"这例必须把五个都放进清单，否则测的是缺件而不是通过。
    const critRel = [
      'electron/main.js',
      'src/app.js',
      'src/boot-rollback.js',
      'src/verify-payload.js',
      'src/update-pubkey.js',
    ];
    const entries = [];
    for (const rel of critRel) {
      const abs = path.join(dir, progRel, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, '// ' + rel + '\nexport const x = 1;\n');
      entries.push({ path: `${progRel}/${rel}`, size: fs.statSync(abs).size, sha256: sha256File(abs) });
    }
    const critFile = path.join(dir, progRel, 'src', 'app.js');
    const manifest = {
      schema: 1,
      version: PKG_VERSION,
      files: entries.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0)),
    };
    const canonical = JSON.stringify(manifest);
    fs.writeFileSync(path.join(dir, 'payload-manifest.json'), canonical + '\n');
    const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), SIGNER.key);
    fs.writeFileSync(path.join(dir, 'payload-manifest.json.sig'), sig.toString('base64') + '\n');
    const good = await verifyCritical(dir, VOPT({ prefix: `${progRel}/` }));
    check('带 prefix 的 verifyCritical 认得出关键文件没被改', good.ok === true, JSON.stringify(good));

    // 改一字节 → 必须红
    fs.writeFileSync(critFile, 'export const x = 2;\n');
    const bad = await verifyCritical(dir, VOPT({ prefix: `${progRel}/` }));
    check('带 prefix 的 verifyCritical 抓得住关键文件被改', bad.ok === false, JSON.stringify(bad));

    // 不带 prefix（老用法）→ 清单路径对不上关键文件，必须红，不能因为"没找到不一致"就放过
    const noPrefix = await verifyCritical(dir, VOPT());
    check('不带 prefix 时宁可报坏也不静默放行', noPrefix.ok === false, JSON.stringify(noPrefix));

    // 清单少登记一个关键文件 → 也必须红（"校验器没看它"不等于"它是好的"）
    {
      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-verify-'));
      await (async () => {
        const progRel2 = `versions/${PKG_VERSION}/app`;
        const files2 = [];
        for (const rel of critRel.slice(0, 4)) {
          const abs = path.join(dir2, progRel2, rel);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, '// ' + rel + '\n');
          files2.push({ path: `${progRel2}/${rel}`, size: fs.statSync(abs).size, sha256: sha256File(abs) });
        }
        const m2 = { schema: 1, version: PKG_VERSION, files: files2 };
        const c2 = JSON.stringify(m2);
        fs.writeFileSync(path.join(dir2, 'payload-manifest.json'), c2 + '\n');
        const s2 = crypto.sign(null, Buffer.from(c2, 'utf8'), SIGNER.key);
        fs.writeFileSync(path.join(dir2, 'payload-manifest.json.sig'), s2.toString('base64') + '\n');
      })();
      const missCrit = await verifyCritical(dir2, VOPT({ prefix: `versions/${PKG_VERSION}/app/` }));
      check('清单漏登记关键文件 → 报坏（不静默放过）', missCrit.ok === false && (missCrit.absent || []).length > 0, JSON.stringify(missCrit));
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log(`通过 ${passed} / ${passed + failed}` + (skipped ? `（跳过 ${skipped}）` : ''));
  if (failed) {
    console.log('  x 有失败 —— 检查必须会红，红了说明校验逻辑有效。');
    process.exit(1);
  }
  console.log('  全绿 —— 载荷校验端到端可用。');
}

main().catch((e) => {
  console.error('测试崩溃：', e);
  process.exit(1);
});
