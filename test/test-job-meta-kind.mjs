// 作业 meta 里的 kind / msg 必须能通过 /api/jobs 透到控制台。
//
// 为什么需要它：控制台「语音音色 → 唱歌转换」卡片上的「翻唱中 / 空闲」徽章，
// 靠的就是这两个字段。少了 kind，翻唱跑起来时只能显示「唱歌中」（分不出是翻唱
// 还是按谱唱）；少了 msg，只剩一个百分比，看不出在干什么。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { JobQueue } = await import('../src/job-queue.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'job-kind-'));
const queue = new JobQueue({ concurrency: 1, journalPath: path.join(TMP, 'jobs.jsonl') });

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`✓ ${name}`);
}

// ① 一个翻唱作业：kind 透出来，progress 里的 msg 也留在 job 上
{
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  const sub = queue.add({
    group: 'group:1',
    meta: { kind: 'cover', label: '《燕无歇》' },
    run: async (ctl) => {
      ctl.progress({ stage: 'separate', pct: 5, msg: '准备原曲' });
      ctl.progress({ stage: 'convert', pct: 62, msg: '换音色' });
      await done;
      return { ok: true };
    },
  });
  // 等 run 真的被调到（pump 是异步的）
  await new Promise((r) => setTimeout(r, 50));
  const running = queue.get(sub.id);
  ok('翻唱作业的 kind 透到 get()', () => assert.equal(running.kind, 'cover'));
  ok('label 与 kind 并存', () => assert.equal(running.label, '《燕无歇》'));
  ok('ctl.progress 的 msg 记在 job 上', () => assert.equal(running.msg, '换音色'));
  ok('stage 与 msg 描述同一步', () => assert.equal(running.stage, 'convert'));
  ok('progress 取最大百分比', () => assert.equal(running.progress, 62));
  release();
  await new Promise((r) => setTimeout(r, 30));
  ok('跑完后 kind 仍然可查（徽章要能回到空闲）', () => {
    const finished = queue.get(sub.id);
    assert.equal(finished.status, 'succeeded');
    assert.equal(finished.kind, 'cover');
  });
}

// ② 按谱唱的作业：kind = sing
{
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  const sub = queue.add({
    group: 'group:2',
    meta: { kind: 'sing', label: '《晴天》' },
    run: async () => { await done; return { ok: true }; },
  });
  await new Promise((r) => setTimeout(r, 50));
  ok('按谱唱作业的 kind = sing', () => assert.equal(queue.get(sub.id).kind, 'sing'));
  release();
  await new Promise((r) => setTimeout(r, 30));
}

// ③ 老作业 / 外部提交方没写 meta.kind：给 null，不替它编一个
{
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  const sub = queue.add({
    group: 'group:3',
    meta: {},
    run: async () => { await done; return { ok: true }; },
  });
  await new Promise((r) => setTimeout(r, 50));
  const job = queue.get(sub.id);
  ok('没有 kind 的作业给 null', () => assert.equal(job.kind, null));
  ok('没有 msg 的作业给 null', () => assert.equal(job.msg, null));
  release();
  await new Promise((r) => setTimeout(r, 30));
}

// ④ list() 逐条都带 kind（控制台的徽章是拿列表算的，不是拿单条）
{
  const rows = queue.list({ limit: 10 });
  ok('list() 里每条都有 kind 字段', () => {
    assert.ok(rows.length >= 3);
    for (const row of rows) assert.ok('kind' in row, `${row.id} 缺 kind`);
  });
}

// ⑤ 提交方真的写了 kind：翻唱与按谱唱各一处，漏一处徽章就会一直显示「唱歌中」
{
  const src = fs.readFileSync(new URL('../src/song-jobs.js', import.meta.url), 'utf8');
  ok("submitCover 的 meta 带 kind: 'cover'", () => assert.match(src, /kind:\s*'cover'/));
  ok("submitSing 的 meta 带 kind: 'sing'", () => assert.match(src, /kind:\s*'sing'/));
}

queue.sweeper && clearInterval(queue.sweeper);
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n作业 kind 透传：${passed} 项通过`);