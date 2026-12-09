#!/usr/bin/env node
// 清掉"把 QQ 做成插件"那轮实验留下的空壳。
//
// 背景（2026-11-07 的事）：
//   当时试过用 data/asar-tool/ 造一份"劫持版 application.asar"，把 QQ 的启动入口
//   app_launcher/index.js 换成先写 probe 日志再 require 回原版，用来验证注入链路。
//   实验产物本来该在收工时删掉，但三个 asar 被当时还活着的 DSH 进程以写共享方式
//   持着句柄（RestartManager 查到持有者就是 DSH 自身，pid 会变），
//   rm / del / unlink / MoveFileEx 全部 EBUSY，只能先 truncate 成 0 字节。
//
// 现在这三个文件都是 0 字节占位，内容已保全在
//   _backup/purge-20261110/data/asar-tool/
// 这个脚本做的事只有一件：等句柄放开之后，把空壳和空目录删掉。可以反复跑，
// 删不掉也不算失败（下次开机/DSH 退出后再跑一次就行）。
//
// 用法：
//   node tools/dev/purge-asar-shell.mjs          静默清理，删不掉也不报错
//   node tools/dev/purge-asar-shell.mjs --check  只报告现状，不动文件
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const DIR = path.join(ROOT, 'data', 'asar-tool');
const FILES = ['hijack.asar', 'patch1.asar', 'repack.asar'];
const checkOnly = process.argv.includes('--check');

const report = [];
const drop = (target) => {
  try {
    fs.rmSync(target, { force: true });
    report.push(`已删除 ${path.relative(ROOT, target)}`);
    return true;
  } catch (error) {
    report.push(`删不掉 ${path.relative(ROOT, target)}：${error?.code || error?.message || error}`);
    return false;
  }
};

if (!fs.existsSync(DIR)) {
  report.push('data/asar-tool 不存在，无需清理');
} else if (checkOnly) {
  const left = fs.readdirSync(DIR);
  report.push(left.length ? `data/asar-tool 还有 ${left.length} 项：${left.join(', ')}` : 'data/asar-tool 已空');
} else {
  for (const name of FILES) {
    const file = path.join(DIR, name);
    if (!fs.existsSync(file)) continue;
    // 只删 0 字节的：万一有人往这里放回了真文件，先别动
    const { size } = fs.statSync(file);
    if (size > 0) { report.push(`跳过 ${name}（${size} 字节，不是空壳）`); continue; }
    drop(file);
  }
  // 目录空了就一起收掉；还有别的文件就留着，让报告说明为什么
  try {
    const left = fs.readdirSync(DIR);
    if (!left.length) {
      drop(DIR);
    } else {
      report.push(`data/asar-tool 还剩 ${left.join(', ')}（有占用或不是空壳，下次再试）`);
    }
  } catch (error) {
    report.push(`检查目录失败：${error?.code || error?.message || error}`);
  }
}

console.log('[purge-asar-shell] ' + report.join('；'));
