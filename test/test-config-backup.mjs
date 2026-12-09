// 配置备份自动恢复（P2-8，2026-11-02）
//
// 钉四件事：
//   ① 好配置正常读：不产生备份（备份只在**落盘成功后**轮转，loadConfig 不写盘）
//   ② updateConfig 成功 → config-backup-0.json 出现且内容一致
//   ③ 备份轮转：改 N 次 → 备份 0..K-1 依序上移，第 K 份被挤掉
//   ④ config.json 损坏 → 从备份恢复（status='recovered'），人设/白名单不丢
//   ⑤ 备份也全坏 → 才回落出厂默认
//   ⑥ 恢复的配置同样过 healMaskedSecrets（备份里的掩码不能漏进请求）
//
// 用法：node test/test-config-backup.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-cfgbackup-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const {
  CONFIG_FILE, CONFIG_BACKUP_KEEP, configBackupPath,
  loadConfig, updateConfig, getConfigIntegrity,
} = await import('../src/config.js');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

// ── ① 好配置：loadConfig 不写备份 ────────────────────────────────────
fs.writeFileSync(CONFIG_FILE, JSON.stringify({
  persona: { botName: '鱼一', roleText: 'r'.repeat(120), masterQQ: '' },
  allow: { groups: ['10001'] }
}), 'utf8');
const cfg1 = loadConfig();
check('① 好配置正常读、无备份产生',
  cfg1?.persona?.botName === '鱼一' && !fs.existsSync(configBackupPath(0)),
  `botName=${cfg1?.persona?.botName} backup0=${fs.existsSync(configBackupPath(0))}`);

// ── ② updateConfig 成功 → 备份 0 出现 ──────────────────────────────
updateConfig({ persona: { botName: '鱼二', roleText: 'r'.repeat(120), masterQQ: '' } });
const b0 = JSON.parse(fs.readFileSync(configBackupPath(0), 'utf8'));
check('② 落盘成功后 config-backup-0.json 内容一致',
  b0?.persona?.botName === '鱼二', JSON.stringify(b0?.persona?.botName));

// ── ③ 轮转：再改 K 次，备份池满、最老的被挤掉 ────────────────────────
for (let i = 3; i <= 3 + CONFIG_BACKUP_KEEP; i += 1) {
  updateConfig({ persona: { botName: `鱼${i}`, roleText: 'r'.repeat(120), masterQQ: '' } });
}
const names = [];
for (let n = 0; n < CONFIG_BACKUP_KEEP; n += 1) {
  try { names.push(JSON.parse(fs.readFileSync(configBackupPath(n), 'utf8'))?.persona?.botName); }
  catch { names.push(null); }
}
check('③ 备份池按新→旧依序排列',
  names[0] === `鱼${3 + CONFIG_BACKUP_KEEP}` && names[1] === `鱼${3 + CONFIG_BACKUP_KEEP - 1}`,
  JSON.stringify(names));
check('④ 第 K 份之外的旧备份被挤掉（池子有上限）',
  !fs.existsSync(configBackupPath(CONFIG_BACKUP_KEEP)),
  `configBackupPath(${CONFIG_BACKUP_KEEP}) exists=${fs.existsSync(configBackupPath(CONFIG_BACKUP_KEEP))}`);

// ── ⑤ 主配置损坏 → 从备份恢复 ───────────────────────────────────────
fs.writeFileSync(CONFIG_FILE, '{"persona": {"botName":"将死之鱼"},,,坏了', 'utf8');
const cfgR = loadConfig();
const integrityR = getConfigIntegrity();
check('⑤ 损坏后从备份恢复，人设不丢',
  cfgR?.persona?.botName === `鱼${3 + CONFIG_BACKUP_KEEP}`,
  `botName=${cfgR?.persona?.botName}`);
check('⑥ integrity.status = recovered 且带备份路径',
  integrityR.status === 'recovered' && String(integrityR.recoveredFrom || '').includes('config-backup-'),
  JSON.stringify(integrityR));
check('⑦ 恢复的配置里白名单还在（备份时刻的）',
  Array.isArray(cfgR?.allow?.groups) && cfgR.allow.groups.includes('10001'),
  JSON.stringify(cfgR?.allow?.groups));

// ── ⑧ 备份也全坏 → 出厂默认（最后防线） ────────────────────────────
fs.writeFileSync(CONFIG_FILE, '完全坏掉{{{', 'utf8');
for (let n = 0; n < CONFIG_BACKUP_KEEP; n += 1) {
  fs.writeFileSync(configBackupPath(n), '备份也坏{{{', 'utf8');
}
const cfgF = loadConfig();
const integrityF = getConfigIntegrity();
check('⑧ 备份全坏时回落出厂默认、status 仍标 corrupt',
  integrityF.status === 'corrupt' && cfgF?.persona?.botName === '小鲸鱼',
  `status=${integrityF.status} botName=${cfgF?.persona?.botName}`);

// ── ⑨ 恢复路径同样过 healMaskedSecrets ─────────────────────────────
fs.writeFileSync(configBackupPath(0), JSON.stringify({
  persona: { botName: '掩码鱼', roleText: 'r'.repeat(120), masterQQ: '' },
  api: { apiKey: 'sk-••••••••107d' }
}), 'utf8');
for (let n = 1; n < CONFIG_BACKUP_KEEP; n += 1) fs.rmSync(configBackupPath(n), { force: true });
fs.writeFileSync(CONFIG_FILE, '又坏了{{', 'utf8');
const cfgM = loadConfig();
check('⑨ 备份里的掩码密钥被 heal 清掉（不留问号也不留掩码）',
  cfgM?.persona?.botName === '掩码鱼' && !String(cfgM?.api?.apiKey).includes('•'),
  `apiKey=${JSON.stringify(cfgM?.api?.apiKey)}`);

fs.rmSync(tmp, { recursive: true, force: true });

const failed = checks.filter((c) => !c.ok);
console.log(`\n结果：${checks.length - failed.length}/${checks.length} 通过`);
if (failed.length) {
  console.error('配置备份测试失败');
  process.exit(1);
}
