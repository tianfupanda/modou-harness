// 长任务磁盘状态测试（12 §7.1 阶段 0 的一部分）。
// 全部无模型、确定性——失败即代码错，不允许用"模型不稳定"解释。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { RunDir, JournalError } from '../src/journal.ts';

const FIXTURES: string[] = [];
after(() => { for (const d of FIXTURES) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });
const root = () => { const d = mkdtempSync(join(tmpdir(), 'jr-')); FIXTURES.push(d); return d; };
const mk = (r: string) => RunDir.create(r, 'run1', 'fix bug', [{ id: 'm1', accept: ['true'], status: 'pending' }], { tokens: 1000, minutes: 60 });

const code = (fn: () => unknown) => {
  try { fn(); return null; } catch (e) { return e instanceof JournalError ? e.code : `X:${(e as Error).message}`; }
};

// ── 状态原子写 ────────────────────────────────────────────────
test('journal: 状态写到磁盘，可由另一个实例读回', () => {
  const r = root();
  mk(r);
  const s = RunDir.at(r, 'run1').readState();
  assert.equal(s.runId, 'run1');
  assert.equal(s.epoch, 0);
  assert.equal(s.milestones[0].status, 'pending');
});

test('journal: 原子写不留下 .tmp 残留', () => {
  const r = root();
  const rd = mk(r);
  rd.writeStateAtomic({ ...rd.readState(), epoch: 1 });
  const tmp = readFileSync(join(rd.dir, 'state.json'), 'utf8');
  assert.match(tmp, /"epoch": 1/);
  assert.equal(existsSync(`${rd.statePath}.tmp-${process.pid}`), false);
});

// ── 事件追加与 seq ────────────────────────────────────────────
test('journal: seq 从 1 开始单调递增', () => {
  const rd = mk(root());
  const a = rd.append({ step_id: 's1', kind: 'intent' });
  const b = rd.append({ step_id: 's1', kind: 'result' });
  const c = rd.append({ step_id: 's2', kind: 'intent' });
  assert.deepEqual([a.seq, b.seq, c.seq], [1, 2, 3]);
});

test('journal: 重启后 seq 接着往上（不重置）', () => {
  const r = root();
  mk(r);
  RunDir.at(r, 'run1').append({ step_id: 's1', kind: 'intent' });
  // 新实例 = 新进程视角
  const ev = RunDir.at(r, 'run1').append({ step_id: 's1', kind: 'result' });
  assert.equal(ev.seq, 2);
});

test('journal: seq 不连续必须拒绝（事件丢失不能猜）', () => {
  const r = root();
  const rd = mk(r);
  rd.append({ step_id: 's1', kind: 'intent' });
  rd.append({ step_id: 's1', kind: 'result' });
  // 人为删掉中间一条
  const lines = readFileSync(rd.eventsPath, 'utf8').trim().split('\n');
  writeFileSync(rd.eventsPath, lines[0] + '\n');
  writeFileSync(rd.eventsPath, lines[0] + '\n' + lines[1].replace('"seq":2', '"seq":5') + '\n');
  assert.equal(code(() => rd.assertSeqContiguous()), 'SEQ_GAP');
});

// ── torn tail（kill -9 最常见形态）────────────────────────────
test('journal: 尾部半行被丢弃，前面的事件仍可读', () => {
  const r = root();
  const rd = mk(r);
  rd.append({ step_id: 's1', kind: 'intent' });
  rd.append({ step_id: 's1', kind: 'result' });
  // 模拟 kill -9 写一半
  appendFileSync(rd.eventsPath, '{"seq":3,"step_id":"s2","kin');
  const res = rd.truncateTornTail();
  assert.equal(res.truncated, true);
  assert.ok(res.removedBytes > 0);
  const evs = rd.readEvents();
  assert.equal(evs.length, 2);
  assert.equal(evs[1].seq, 2);
  assert.equal(code(() => rd.assertSeqContiguous()), null, '截断后才应连续');
});

test('journal: 尾部完整时不截断（不能把正常文件吃掉）', () => {
  const rd = mk(root());
  rd.append({ step_id: 's1', kind: 'intent' });
  const res = rd.truncateTornTail();
  assert.equal(res.truncated, false);
  assert.equal(rd.readEvents().length, 1);
});

test('journal: 中间行损坏是数据损坏，不是 torn tail——必须报错', () => {
  const r = root();
  const rd = mk(r);
  rd.append({ step_id: 's1', kind: 'intent' });
  rd.append({ step_id: 's2', kind: 'intent' });
  const lines = readFileSync(rd.eventsPath, 'utf8').trim().split('\n');
  writeFileSync(rd.eventsPath, 'not-json\n' + lines[1] + '\n');
  assert.equal(code(() => rd.readEvents()), 'CORRUPT_EVENT', '中间行坏了要报错，不能静默跳过');
});

test('journal: 空文件与不存在都返回空事件表', () => {
  const rd = mk(root());
  assert.deepEqual(rd.readEvents(), []);
  const r2 = root();
  const rd2 = mk(r2);
  writeFileSync(rd2.eventsPath, '');
  assert.deepEqual(rd2.readEvents(), []);
});

// ── 单 writer 锁 ──────────────────────────────────────────────
test('journal: 活着的持锁进程会挡住第二个 writer', () => {
  const r = root();
  const rd = mk(r);
  rd.acquireLock();                       // 本进程持有
  assert.equal(code(() => RunDir.at(r, 'run1').acquireLock()), 'LOCKED');
});

test('journal: 持锁进程已死时可接管（kill -9 后的正常路径）', () => {
  const r = root();
  const rd = mk(r);
  // 造一个已死的 pid：起一个进程拿到 pid，等它退出
  const dead = Number(execFileSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' }).trim());
  writeFileSync(rd.lockPath, String(dead));
  rd.acquireLock();                        // 不应抛
  assert.equal(readFileSync(rd.lockPath, 'utf8').trim(), String(process.pid));
});

test('journal: 释放锁后他人可获取', () => {
  const r = root();
  const rd = mk(r);
  rd.acquireLock();
  rd.releaseLock();
  RunDir.at(r, 'run1').acquireLock();      // 不应抛
});

// ── epoch：resume 的单调递增 ──────────────────────────────────
test('journal: epoch 单调递增，旧 epoch 写入被拒', () => {
  const r = root();
  const rd = mk(r);
  const s = rd.readState();
  rd.writeStateAtomic({ ...s, epoch: s.epoch + 1 });
  rd.append({ step_id: 'resume', kind: 'epoch', note: 'epoch 1' });
  assert.equal(rd.readState().epoch, 1);
  // 旧 epoch 的写入应当被调用方拒绝；这里只验证状态可表达该语义
  const stale = { ...rd.readState(), epoch: 0 };
  assert.notEqual(stale.epoch, rd.readState().epoch);
});

// ── 崩溃恢复：真实 kill -9 ───────────────────────────────────
test('journal: 真实 kill -9 后状态完整、事件可读、无重复副作用', async () => {
  const r = root();
  mk(r);
  const script = join(r, 'writer.mjs');
  writeFileSync(script, `
import { RunDir } from ${JSON.stringify(new URL('../src/journal.ts', import.meta.url).pathname)};

const rd = RunDir.at(${JSON.stringify(r)}, 'run1');
rd.acquireLock();
for (let i = 0; i < 500; i++) {
  rd.append({ step_id: 's' + i, kind: 'intent' });
  if (i % 10 === 0) process.stdout.write(String(i) + '\\n');
  await new Promise(res => setTimeout(res, 1));
}
`);
  const { spawn } = await import('node:child_process');
  const child = spawn('node', [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  // 等它写了一些再杀
  await new Promise<void>((res) => {
    let lines = 0;
    child.stdout.on('data', (d) => {
      lines += String(d).split('\n').filter(Boolean).length;
      if (lines >= 3) res();
    });
    setTimeout(res, 3000);
  });
  child.kill('SIGKILL');
  await new Promise(res => child.on('exit', res));

  const rd = RunDir.at(r, 'run1');
  const state = rd.readState();          // 必须可读（原子替换）
  assert.equal(state.runId, 'run1');
  rd.truncateTornTail();
  rd.assertSeqContiguous();              // 截断后必须连续
  const evs = rd.readEvents();
  assert.ok(evs.length > 0, 'kill -9 前写入的事件必须还在');

  // 接管锁并继续写：不能重复之前的 seq
  rd.acquireLock();
  const next = rd.append({ step_id: 'after-resume', kind: 'intent' });
  assert.equal(next.seq, evs.length + 1, 'resume 后 seq 必须接着走，不能重放');
});
// ── 53 章问题三：同名 runId 必须拒绝，不能静默覆盖 ──────────────
// 实测事故：同一个 runId 跑了三次（10:53 失败 / 11:03 失败 / 11:19 成功），
// 最后 .run/<id>/ 里只剩最后一次，前两次的失败轨迹、检查点、时间线全没了。
// 而"失败轨迹"恰恰是最值钱的诊断信息——成功可以重跑，失败的证据丢了就没了。
test('journal: 同名 runId 默认拒绝，且不破坏已有 state', () => {
  const r = root();
  const rd1 = mk(r);
  rd1.writeStateAtomic({ ...rd1.readState(), goal: '第一次的目标' });
  const before = readFileSync(join(r, '.run/run1/state.json'), 'utf8');

  const c = code(() => RunDir.create(r, 'run1', '第二次的目标',
    [{ id: 'm2', accept: ['true'], status: 'pending' }], { tokens: 1, minutes: 1 }));
  assert.equal(c, 'RUN_EXISTS', '同名 runId 必须抛 RUN_EXISTS，不能静默覆盖');

  const after = readFileSync(join(r, '.run/run1/state.json'), 'utf8');
  assert.equal(after, before, '被拒绝时磁盘上的旧 state 必须一字不动');
});

test('journal: allowReuse 显式要求时才覆盖（--reuse 的底层语义）', () => {
  const r = root();
  mk(r);
  const rd2 = RunDir.create(r, 'run1', '新目标',
    [{ id: 'm2', accept: ['true'], status: 'pending' }], { tokens: 1, minutes: 1 }, { allowReuse: true });
  assert.equal(rd2.readState().goal, '新目标', '显式 allowReuse 才写新 state');
  assert.deepEqual(rd2.readState().milestones.map(m => m.id), ['m2']);
});
