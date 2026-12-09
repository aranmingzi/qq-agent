//
// data/tmp 清理（2026-10-26；2026-10-31 P0-3 改为转调 atomic-write.js）
//
// 为什么需要：临时文件在**异常路径**上必然残留 —— 进程被杀、ffmpeg 刚写完杀软正在扫
// （Windows 上 rmSync 直接 EBUSY/EPERM）。实测 data/tmp 里躺着 9 月 30 日以来的帧文件，
// data/messages 里躺着两个 `*.json.<pid>.tmp`。清理失败是常态而不是例外，
// 所以不能只靠"用完就删"，必须有一个"下次启动时补刀"的出口。
//
// 只删**文件**、只删**超过 maxAgeMs 没动过**的，且只扫 data/tmp 与 messages 下的
// 原子写残留。绝不递归进 data/voice、data/sticker-files 这类素材库。
//
// 清扫判据本身搬进了 atomic-write.js 的 `sweepStaleTemps` —— 理由和写盘一样：
// "什么是陈旧 tmp"只该有一个定义，否则写的人按 1 小时判断、扫的人按 1 天判断，
// 中间那段窗口就是"既没人删、也没人在写"的垃圾。这个文件保留是因为**扫描范围**
// （哪几个目录）是本项目的事，不是原子写的通用知识。
//
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { sweepStaleTemps } from './atomic-write.js';

const DAY = 24 * 60 * 60 * 1000;

/**
 * 启动时扫一次。返回统计，便于 /api/status 里看一眼。
 * @param {{ maxAgeMs?: number }} [opts]
 */
export function sweepStaleTmp({ maxAgeMs = DAY } = {}) {
  const age = Math.max(0, Number(maxAgeMs) || DAY);
  const tmp = sweepStaleTemps(path.join(DATA_DIR, 'tmp'), { maxAgeMs: age });
  // 原子写的残留：`<name>.<pid>.tmp`。写成功的已经 rename 走了，留下的都是半截。
  const msgs = sweepStaleTemps(path.join(DATA_DIR, 'messages'), { maxAgeMs: age, pattern: /\.tmp$/ });
  return {
    removed: tmp.removed + msgs.removed,
    freed: tmp.freed + msgs.freed,
    failed: tmp.failed + msgs.failed
  };
}
