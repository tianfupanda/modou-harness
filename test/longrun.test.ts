// 长任务机制测试（12 §7.1 阶段 0）。全部无模型、确定性。
// 每条都对应一个已知的失败模式（F1–F8），失败即代码错。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { LongRun, failureClass, envHash, runAccept, StopError } from '../src/longrun.ts';
import { RunDir } from '../src/journal.ts';
// 测试用的临时目录统一登记，跑完删掉。
// 不登记会泄漏：实测一次全量测试在 /tmp 留下上万个目录，
// 把 inode 用满（tmpfs 1048576 个，用尽后所有写操作失败）。
const FIXTURES: string[] = [];
after(() => { for (const d of FIXTURES) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ } } });

// 验收现在走 verify.runGate（用例计数 + 篡改检测 + flaky），所以 fixture 必须有真测试。
const REAL_TEST = `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert.equal(1, 1); });\n`;
const ACCEPT = 'node --test test/*.test.ts';

function repo(extra: Record<string, string> = {}): string {
  const r = (() => { const d = mkdtempSync(join(tmpdir(), 'lr-')); FIXTURES.push(d); return d; })();
  writeFileSync(join(r, 'package-lock.json'), '{"lockfileVersion":3}\n');
  writeFileSync(join(r, 'package.json'), '{"name":"x","type":"module"}\n');
  mkdirSync(join(r, 'test'), { recursive: true });
  writeFileSync(join(r, 'test', 'a.test.ts'), REAL_TEST);
  for (const [p, c] of Object.entries(extra)) writeFileSync(join(r, p), c);
  execFileSync('git', ['init', '-q'], { cwd: r });
  execFileSync('git', ['add', '.'], { cwd: r });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'i'], { cwd: r });
  return r;
}

const mkRun = (root: string, over: Partial<any> = {}) => LongRun.start({
  root, runId: 'r1', goal: 'g',
  milestones: [{ id: 'm1', accept: [ACCEPT] }, { id: 'm2', accept: [ACCEPT] }],
  budget: { tokens: 10000, minutes: 60 },
  ...over,
});

// ── F5：失败分类必须收敛同类 ─────────────────────────────────
test('failureClass: 数字/路径/空白归一化后同类错误落在同一 class', () => {
  const a = failureClass('m1', 'Error at /tmp/x/foo.ts:42 after 123ms');
  const b = failureClass('m1', 'Error at /var/y/bar.ts:7 after 999ms');
  assert.equal(a, b, '同类错误必须同 class，否则"连续 3 次"永远不触发');
});

test('failureClass: 不同类型的错误必须是不同 class', () => {
  assert.notEqual(failureClass('m1', 'AssertionError: expected 5 got 4'), failureClass('m1', 'TypeError: undefined is not a function'));
});

test('failureClass: 不同 step 的相同错误必须是同一个 class（否则止损永不触发）', () => {
  // 回归：初版把 stepId 混进 hash，导致每个 step 的相同错误都是新类，
  // "连续 3 次同类失败"永远凑不齐，止损形同虚设。
  assert.equal(failureClass('s1', 'AssertionError: expected 5'), failureClass('s2', 'AssertionError: expected 5'));
  assert.equal(failureClass('m1-vs-build', ''), failureClass('m2', ''), '空输出也要能归为一类');
});

// ── F6：环境指纹 ─────────────────────────────────────────────
test('envHash: 同一环境稳定，lockfile 变化即变', () => {
  const r = repo();
  const h1 = envHash(r);
  assert.equal(envHash(r), h1, '同一状态必须稳定');
  writeFileSync(join(r, 'package-lock.json'), '{"lockfileVersion":3,"x":1}\n');
  assert.notEqual(envHash(r), h1, 'lockfile 变了就必须重跑');
});

// ── F3：幂等重放（双 hash 命中才跳过）────────────────────────
test('longrun: 同一 step 双 hash 命中时跳过执行', async () => {
  const root = repo();
  const lr = mkRun(root);
  const first = await lr.step('m1', 'input-A', [ACCEPT]);
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  const second = await lr.step('m1', 'input-A', [ACCEPT]);
  assert.equal(second.cached, true, '双 hash 命中必须跳过（幂等）');
  lr.finish();
});

test('longrun: input 变了就不能跳过（只看 env 不够）', async () => {
  const root = repo();
  const lr = mkRun(root);
  await lr.step('m1', 'input-A', [ACCEPT]);
  const again = await lr.step('m1', 'input-B', [ACCEPT]);
  assert.equal(again.cached, false, '输入变了必须重跑');
  lr.finish();
});

test('longrun: env 变了也不能跳过（lockfile 变了）', async () => {
  const root = repo();
  const lr = mkRun(root);
  await lr.step('m1', 'input-A', [ACCEPT]);
  writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3,"changed":true}\n');
  const again = await lr.step('m1', 'input-A', [ACCEPT]);
  assert.equal(again.cached, false, '环境变了必须重跑——只比改动文件集合会漏判');
  lr.finish();
});

test('longrun: invalidated_by 记录重跑原因（可审计）', async () => {
  const root = repo();
  const lr = mkRun(root);
  await lr.step('m1', 'A', [ACCEPT]);
  await lr.step('m1', 'B', [ACCEPT]);
  const notes = lr.runDir.readEvents().map(e => e.note ?? '').join('|');
  assert.match(notes, /invalidated_by: input/);
  lr.finish();
});

// ── 验收只看退出码 ───────────────────────────────────────────
test('longrun: 验收失败即 step 失败，并记录失败类', async () => {
  const root = repo();
  const lr = mkRun(root);
  const r = await lr.step('m1', 'x', ['node -e "process.exit(4)"']);
  assert.equal(r.ok, false);
  assert.equal(r.code, 4);
  const ev = lr.runDir.readEvents().filter(e => e.kind === 'result' && e.failure_class);
  assert.equal(ev.length, 1);
  lr.finish();
});

test('runAccept: 管道不再掩盖退出码', () => {
  const root = repo();
  const r = runAccept(root, 'node -e "process.exit(7)" | tail -2');
  assert.equal(r.code, 7, 'pipefail 必须生效，否则失败的测试会被判成通过');
});

// ── F2/F8：resume ────────────────────────────────────────────
test('longrun: resume 重建已完成步骤，不重复执行', async () => {
  const root = repo();
  const lr = mkRun(root);
  await lr.step('m1', 'A', [ACCEPT]);
  await lr.step('m2', 'B', [ACCEPT]);
  lr.finish();

  const { run: resumed, replayed } = LongRun.resume(root, 'r1');
  assert.equal(replayed, 2, '两条 result 事件必须被重放出来');
  const again = await resumed.step('m1', 'A', [ACCEPT]);
  assert.equal(again.cached, true, 'resume 后同一 step 不能再执行一遍');
  resumed.finish();
});

test('longrun: resume 递增 epoch（旧 epoch 写入据此拒绝）', () => {
  const root = repo();
  const lr = mkRun(root);
  const before = lr.runDir.readState().epoch;
  lr.finish();
  const { state } = LongRun.resume(root, 'r1');
  assert.equal(state.epoch, before + 1);
  RunDir.at(root, 'r1').releaseLock();
});

test('longrun: run 不存在时 resume 直接拒绝（不猜）', () => {
  assert.throws(() => LongRun.resume(repo(), 'nope'), (e: any) => e instanceof StopError && e.code === 'NO_STATE');
});

// ── F5：止损 ────────────────────────────────────────────────
test('longrun: 同类失败连续 3 次触发止损', async () => {
  const root = repo();
  const lr = mkRun(root);
  let caught: any = null;
  for (let i = 0; i < 5 && !caught; i++) {
    try { await lr.step(`s${i}`, String(i), ['node -e "process.exit(1)"']); }
    catch (e) { caught = e; }
  }
  assert.ok(caught instanceof StopError, '必须止损');
  assert.equal(caught.code, 'SAME_FAILURE_STREAK');
  lr.finish();
});

test('longrun: 止损时写出 STATE.md 与 stop 事件', async () => {
  const root = repo();
  const lr = mkRun(root);
  let caught: any = null;
  for (let i = 0; i < 5 && !caught; i++) {
    try { await lr.step(`s${i}`, String(i), ['node -e "process.exit(1)"']); } catch (e) { caught = e; }
  }
  assert.ok(caught);
  const dir = lr.runDir.dir;
  assert.equal(existsSync(join(dir, 'STATE.md')), true, '止损必须留下人可读的说明');
  assert.match(readFileSync(join(dir, 'STATE.md'), 'utf8'), /止损/);
  const stops = lr.runDir.readEvents().filter(e => e.kind === 'stop');
  assert.equal(stops.length, 1);
  lr.finish();
});

// ── 崩溃恢复（真实 kill -9）──────────────────────────────────
test('longrun: kill -9 后 resume 能接着跑，且不重放已完成步骤', async () => {
  const root = repo();
  const script = join(root, 'worker.mjs');
  writeFileSync(script, `
import { LongRun } from ${JSON.stringify(new URL('../src/longrun.ts', import.meta.url).pathname)};



const lr = LongRun.start({ root: ${JSON.stringify(root)}, runId: 'crash', goal: 'g',
  milestones: [{ id: 'm1', accept: [${JSON.stringify(ACCEPT)}] }], budget: { tokens: 1000, minutes: 10 } });
for (let i = 0; i < 8; i++) {
  await lr.step('s' + i, 'in' + i, [${JSON.stringify(ACCEPT)}]);
  process.stdout.write('step ' + i + '\\n');
  await new Promise(r => setTimeout(r, 5));
}
`);
  const { spawn } = await import('node:child_process');
  let childErr = '';
  const child = spawn('node', [script], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', (d) => { childErr += String(d); });
  await new Promise<void>((res) => {
    let n = 0;
    child.stdout.on('data', (d) => { n += String(d).split('\n').filter(Boolean).length; if (n >= 4) res(); });
    setTimeout(res, 5000);
  });
  child.kill('SIGKILL');
  // 等退出必须有上限：子进程可能因为孙进程（沙箱）还占着 stdout 而不触发 exit，
  // 那样测试会挂到全局超时。给 5s 上限，超时就继续——我们要验的是磁盘状态，不是回收速度。
  await new Promise<void>((res) => {
    const t = setTimeout(res, 5000);
    child.on('exit', () => { clearTimeout(t); res(); });
  });

  try { execFileSync('pkill', ['-f', `bwrap.*${root}`]); } catch { /* 没有残留 */ }
  const { run: resumed, replayed } = LongRun.resume(root, 'crash');
  assert.ok(replayed > 0, `kill 之前完成的步骤必须能从事件日志重建（child stderr: ${childErr.slice(0, 400)}）`);
  const done = await resumed.step('s0', 'in0', [ACCEPT]);
  assert.equal(done.cached, true, '已完成的步骤不能再执行一遍（重复副作用）');
  resumed.finish();
});
// ── 跨进程续跑（45 章）──────────────────────────────────
// 45 章前 `run resume` 只重放事件然后 finish()，**不执行任何里程碑**。
// 这组测的是"续跑真的能接着跑"。

test('续跑: step 成功后必须把 status 写回 state.json（否则 resume 无从知道）', async () => {
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'sc1', goal: 'g',
    milestones: [{ id: 'm1', intent: 'i1', accept: [ACCEPT] }, { id: 'm2', intent: 'i2', accept: [ACCEPT] }],
    budget: { tokens: 1000, minutes: 10 },
  });
  await lr.step('m1', 'i1', [ACCEPT]);
  const st = (await import('../src/journal.ts')).RunDir.at(root, 'sc1').readState();
  assert.equal(st.milestones.find(m => m.id === 'm1')?.status, 'done',
    'step 成功后 status 必须变成 done —— 之前这里永远是 pending，续跑无从下手');
  assert.equal(st.milestones.find(m => m.id === 'm2')?.status, 'pending');
  lr.finish();
});

test('续跑: continueRemaining 只跑 pending，跳过 done', async () => {
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'sc2', goal: 'g',
    milestones: [{ id: 'm1', intent: 'i1', accept: [ACCEPT] }, { id: 'm2', intent: 'i2', accept: [ACCEPT] }],
    budget: { tokens: 1000, minutes: 10 },
  });
  await lr.step('m1', 'i1', [ACCEPT]);   // m1 已完成
  lr.finish();

  const { run } = LongRun.resume(root, 'sc2');
  const ran: string[] = [];
  const r = await run.continueRemaining(async (a) => { ran.push(a.stepId); return { ok: true }; });
  assert.deepEqual(ran, ['m2'], '只该执行 m2，不能重跑 m1');
  assert.deepEqual(r.ran, ['m2']);
  assert.ok(r.skipped.includes('m1'), 'm1 应被列为跳过');
  run.finish();
});

test('续跑: 失败即停，不跳过继续跑后面的', async () => {
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'sc3', goal: 'g',
    milestones: [
      { id: 'm1', intent: 'i1', accept: [ACCEPT] },
      { id: 'm2', intent: 'i2', accept: ['node -e "process.exit(1)"'] },   // 必失败
      { id: 'm3', intent: 'i3', accept: [ACCEPT] },
    ],
    budget: { tokens: 1000, minutes: 10 },
  });
  const ran: string[] = [];
  const r = await lr.continueRemaining(async (a) => { ran.push(a.stepId); return { ok: true }; });
  assert.equal(r.failed, 'm2', 'm2 验收失败应被识别');
  assert.ok(!ran.includes('m3'), 'm2 失败后不能继续跑 m3（里程碑有依赖）');
  lr.finish();
});

test('续跑: 没有 intent 的里程碑直接标 failed，不猜', async () => {
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'sc4', goal: 'g',
    milestones: [{ id: 'm1', accept: [ACCEPT] }],   // 无 intent
    budget: { tokens: 1000, minutes: 10 },
  });
  const r = await lr.continueRemaining(async () => ({ ok: true }));
  assert.equal(r.failed, 'm1');
  lr.finish();
});

test('续跑: failed 的里程碑不能被后续 resume 复活', async () => {
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'sc5', goal: 'g',
    milestones: [
      { id: 'm1', intent: 'i1', accept: ['node -e "process.exit(1)"'] },
      { id: 'm2', intent: 'i2', accept: [ACCEPT] },
    ],
    budget: { tokens: 1000, minutes: 10 },
  });
  await lr.continueRemaining(async () => ({ ok: true }));
  lr.finish();
  // 第二次 resume：m1 是 failed，不该再跑
  const { run } = LongRun.resume(root, 'sc5');
  const ran: string[] = [];
  const r = await run.continueRemaining(async (a) => { ran.push(a.stepId); return { ok: true }; });
  assert.deepEqual(ran, [], 'failed 的里程碑不该被重跑');
  assert.equal(r.failed, 'm1', '应报告 m1 仍是失败状态');
  run.finish();
});

test('续跑: skipped 不能有重复项（每轮重算而非累加）', async () => {
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'sc6', goal: 'g',
    milestones: [
      { id: 'm1', intent: 'i1', accept: [ACCEPT] },
      { id: 'm2', intent: 'i2', accept: [ACCEPT] },
      { id: 'm3', intent: 'i3', accept: [ACCEPT] },
    ],
    budget: { tokens: 1000, minutes: 10 },
  });
  const r = await lr.continueRemaining(async () => ({ ok: true }));
  assert.equal(new Set(r.skipped).size, r.skipped.length,
    `skipped 不该有重复：${JSON.stringify(r.skipped)}`);
  lr.finish();
});

test('续跑: status 落后时只修正状态，不重跑（防重复副作用）', async () => {
  // 场景：markMilestone 写回失败会被 catch 掉（磁盘满/权限），
  // 于是事件日志说完成过、但 state.json 的 status 还是 pending。
  // 这时续跑必须靠双 hash 缓存识别出来，只修状态，不能重跑。
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'sc7', goal: 'g',
    milestones: [{ id: 'm1', intent: 'i1', accept: [ACCEPT] }, { id: 'm2', intent: 'i2', accept: [ACCEPT] }],
    budget: { tokens: 1000, minutes: 10 },
  });
  // 用与 continueRemaining 相同的 input 规则
  await lr.step('m1', 'm1:i1', [ACCEPT]);
  lr.finish();

  // 人为把 status 改回 pending
  const rd = (await import('../src/journal.ts')).RunDir.at(root, 'sc7');
  const st = rd.readState();
  st.milestones[0].status = 'pending';
  rd.writeStateAtomic(st);

  const { run } = LongRun.resume(root, 'sc7');
  const ran: string[] = [];
  const r = await run.continueRemaining(async (a) => { ran.push(a.stepId); return { ok: true }; });
  assert.ok(r.corrected.includes('m1'), 'm1 应被识别为"状态落后"，只修正不重跑');
  assert.ok(!ran.includes('m1'), 'm1 绝不能被重跑（那是重复副作用）');
  assert.deepEqual(ran, ['m2'], '只该执行 m2');
  const after = rd.readState();
  assert.equal(after.milestones.find(m => m.id === 'm1')?.status, 'done', '状态要被修正成 done');
  run.finish();
});

test('预算: token 耗尽即停，不继续烧后面的里程碑', async () => {
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'bd1', goal: 'g',
    milestones: [
      { id: 'm1', intent: 'i1', accept: [ACCEPT] },
      { id: 'm2', intent: 'i2', accept: [ACCEPT] },
      { id: 'm3', intent: 'i3', accept: [ACCEPT] },
    ],
    budget: { tokens: 100, minutes: 60 },   // 预算 100，每次执行报 200
  });
  const ran: string[] = [];
  const r = await lr.continueRemaining(async (a) => { ran.push(a.stepId); return { ok: true, tokens: 200 }; });
  assert.deepEqual(ran, ['m1'], '第一步就超预算，不该继续跑 m2/m3');
  assert.equal(r.failed, '__BUDGET_TOKENS__', '失败原因要能区分"预算耗尽"与"里程碑失败"');
  assert.ok(r.budget, '要返回当前用量，否则用户不知道花了多少');
  assert.equal(r.budget!.tokens, 200);
  lr.finish();
});

test('预算: 0 表示不限，不能当成"立刻耗尽"', async () => {
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'bd2', goal: 'g',
    milestones: [{ id: 'm1', intent: 'i1', accept: [ACCEPT] }],
    budget: { tokens: 0, minutes: 0 },
  });
  const r = await lr.continueRemaining(async () => ({ ok: true, tokens: 999999 }));
  assert.equal(r.failed, null, 'budget=0 是不限，不该停');
  assert.deepEqual(r.ran, ['m1']);
  lr.finish();
});

test('预算: 墙钟耗尽也要停', async () => {
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'bd3', goal: 'g',
    milestones: [{ id: 'm1', intent: 'i1', accept: [ACCEPT] }],
    budget: { tokens: 0, minutes: 0.001 },   // 约 0.06 秒，几乎立刻耗尽
  });
  await new Promise(r => setTimeout(r, 120));   // 等超过预算
  const r = await lr.continueRemaining(async () => ({ ok: true }));
  assert.equal(r.failed, '__BUDGET_MINUTES__', '墙钟超了也要停');
  lr.finish();
});

// ── 53 章问题一：失败记录不能被 resume 当成"已完成" ───────────
// 实测事故：失败的结果事件也带 input_hash/env_hash（见 step() 里带
// failure_class 的那条 append）。resume 只按"有 hash"重建 done 表，
// 于是失败的里程碑被 cached 跳过并返回 ok=true —— 失败被伪装成成功。
test('续跑: resume 不能把带 failure_class 的结果当成已完成', async () => {
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'fc1', goal: 'g',
    milestones: [{ id: 'm1', intent: 'i1', accept: ['node -e "process.exit(1)"'] }],
    budget: { tokens: 1000, minutes: 10 },
  });
  const r1 = await lr.step('m1', 'm1:i1', ['node -e "process.exit(1)"']);
  assert.equal(r1.ok, false, '前提：这一步必须真的失败');
  lr.finish();

  const { run, replayed } = LongRun.resume(root, 'fc1', {});
  assert.equal(replayed, 0, '失败记录不该进重放表——进了就会被当成已完成');
  // 换一个"同样会失败"的验收，确认它是真的又跑了一次，而不是缓存命中
  const r2 = await run.step('m1', 'm1:i1', ['node -e "process.exit(1)"']);
  assert.equal(r2.cached, false, '不能是缓存命中');
  assert.equal(r2.ok, false, '重跑仍然失败——失败不能被洗白');
  run.finish();
});

// ── 53 章问题四：非测试类 accept 必须给出可操作提示 ────────────
// 实测：第一条任务卡的 accept 是 `test -f site/index.html`，报
// "无法解析用例计数"。信息没错，但没告诉用户"你的命令格式不对"。
test('验收: 无法解析用例计数时，提示要指向 node --test', async () => {
  const root = repo();
  const lr = LongRun.start({
    root, runId: 'hint1', goal: 'g',
    milestones: [{ id: 'm1', accept: ['test -f package.json'] }],
    budget: { tokens: 1000, minutes: 10 },
  });
  const r = await lr.step('m1', 'm1:x', ['test -f package.json']);
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /无法解析用例计数/, '要保留原始判定原因');
  assert.match(r.error ?? '', /node --test/, '必须告诉用户正确的写法');
  lr.finish();
});
