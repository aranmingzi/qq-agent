import { filterTerminalLine } from '../src/terminal-log-filter.js';

const cases = [
  // [输入, 期望输出(null=丢弃)]
  ['[snowluma] 10-17 22:40:10 [info] 西西弗斯7 | 接收 <- 群聊 [鹿群(784780463)] [张三(123456)] 早上好', null],
  ['[snowluma] 10-17 22:40:10 [debug] [Core] 收到新消息 RawMessage {"post_type":"message"}', null],
  ['[snowluma] 10-17 22:40:10 [debug] 转化为 OB11Message {...}', null],
  ['[snowluma] 10-17 22:40:10 [debug] [Config] 配置加载 {"network":{}}', null],
  ['[snowluma] HTTP服务: 127.0.0.1:3002, : 已启动', '[snowluma] HTTP服务: 127.0.0.1:3002, : 已启动'],
  ['[snowluma] WebSocket服务: 127.0.0.1:3003, : 已启动', '[snowluma] WebSocket服务: 127.0.0.1:3003, : 已启动'],
  ['[snowluma] 10-17 22:40:12 [warn] 内存使用率偏高 80%', '[snowluma] 10-17 22:40:12 [warn] 内存使用率偏高 80%'],
  ['[发送 -> private:10000001] 哟 这首点得好', '[发送] ✓'],
  ['[voice] 自动转写：[语音内容：今天天气不错出去走走]', '[voice] 语音转写 ✓'],
  ['[唱歌] 已投递 private:10000001（voice 33s，队列内耗时 92s）', '[唱歌] 已投递 private:***（voice 33s，队列内耗时 92s）'],
  ['[唱歌] 失败 private:10000001：模型超时', '[唱歌] 失败 private:***：模型超时'],
  ['[翻唱] 已投递 group:784780463（60s，队列内 303s）', '[翻唱] 已投递 group:***（60s，队列内 303s）'],
  ['[playlist] group:784780463 点播《反方向的钟》→ cover 30.1s', '[playlist] group:*** 点播《反方向的钟》→ cover 30.1s'],
  ['[diary] group:784780463 2026-10-19 没写成：too-quiet', '[diary] group:*** 2026-10-19 没写成：too-quiet'],
  ['[qzone] private:10000001 2026-10-19 没发成：napcat', '[qzone] private:*** 2026-10-19 没发成：napcat'],
  ['[禁言] group:784780463 被禁言 30 分钟', '[禁言] group:*** 被禁言 30 分钟'],
  ['[health] ✔ QQ 账号已恢复在线。', '[health] ✔ QQ 账号已恢复在线。'],
  ['[job job_20261019_175410_1a9445] render：加载声库', '[job job_20261019_175410_1a9445] render：加载声库'],
  ['[queue] 点歌队列已启动（concurrency=1，日志 data/jobs.jsonl）', '[queue] 点歌队列已启动（concurrency=1，日志 data/jobs.jsonl）'],
  ['[boot] 启动成功（v1.2.3，port 3210）—— 失败计数已清零', '[boot] 启动成功（v1.2.3，port 3210）—— 失败计数已清零'],
];

let bad = 0;
for (const [input, expect] of cases) {
  const got = filterTerminalLine(input);
  const ok = got === expect;
  if (!ok) { bad += 1; console.log('FAIL:', JSON.stringify(input), '→', JSON.stringify(got), 'want', JSON.stringify(expect)); }
}
console.log(bad === 0 ? `ALL ${cases.length} CASES PASS` : `${bad}/${cases.length} FAILED`);
process.exit(bad === 0 ? 0 : 1);
