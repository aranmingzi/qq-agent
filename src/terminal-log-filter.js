// 终端运行日志脱敏过滤（2026-11-03）。
//
// 需求：终端里不再展示群聊/好友信息（群名、群号、昵称、QQ号、消息正文），
// 只保留运行状态（成功 / 失败 / 阶段进度）。
//
// 为什么在出口收口：log() 的调用点散在 app.js / song-jobs.js / playlist-commands.js /
// job-queue.js / diary / qzone 等十几处，逐点改必漏，新加的日志也会自动"裸奔"；
// 在进程唯一出口（console.log/info/warn）统一过滤，一处生效、全局覆盖。
//
// 面板/SSE 不经过这里：emit('log') / emit('snowluma-log') 直接进 SSE 和网页控制台，
// 仍然保留完整信息供排障；NapCat 物理日志也不动。
import { format } from 'node:util';

// NapCat 转发行里这些是消息内容（群名/昵称/QQ号/正文/原始大 JSON），终端一行不留。
const SNOWLUMA_DROP = [
  /接收 <-/,          // 收消息行：接收 <- 群聊 [群名(群号)] [昵称(QQ号)] 正文
  /发送 ->/,          // 发消息行
  /收到新消息/,        // RawMessage 调试大 JSON
  /转化为 OB11Message/,
  /RawMessage/,
  /\[debug\]/,        // debug 级别对"只看运行状态"没有信息量，整行丢
];

// 发送成功/转写成功是运行状态：保留信号、去掉 chatKey 和正文。
const REWRITE_RULES = [
  { re: /^\[发送 -> /, to: '[发送] ✓' },
  { re: /^\[voice\] 自动转写：/, to: '[voice] 语音转写 ✓' },
];

// chatKey 打码：group:123456 → group:***，private:654321 → private:***。
// 保留类型前缀（知道是群还是私聊），抹掉具体号码。
// 覆盖 [唱歌]/[翻唱]/[playlist]/[禁言]/[diary]/[qzone]/[摘要]/[memory] 等所有带 chatKey 的行。
const CHATKEY_RE = /\b(group|private):(\d{3,})/g;

/**
 * 过滤一行终端日志。
 * @param {string} line 已拼成单行的日志文本
 * @returns {string|null} null = 整行丢弃；字符串 = 用返回值替换原行输出
 */
export function filterTerminalLine(line) {
  const text = String(line ?? '');
  if (text.startsWith('[snowluma]')) {
    if (SNOWLUMA_DROP.some((re) => re.test(text))) return null;
    return text.replace(CHATKEY_RE, '$1:***');
  }
  for (const { re, to } of REWRITE_RULES) {
    if (re.test(text)) return to;
  }
  return text.replace(CHATKEY_RE, '$1:***');
}

let installed = false;

/**
 * 给当前进程装上终端过滤（幂等，可重复调用）。
 * patch console.log/info/warn；console.error 保持原样 —— 错误/失败状态要完整呈现。
 */
export function installTerminalLogFilter() {
  if (installed) return;
  installed = true;
  for (const level of ['log', 'info', 'warn']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => {
      let line = null;
      try { line = filterTerminalLine(format(...args)); } catch { line = null; }
      if (line === null) return;
      orig(line);
    };
  }
}
