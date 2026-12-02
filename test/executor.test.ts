// 里程碑执行器接线（12 §5.1 的 intent → 代码改动）。
//
// 为什么单独测：LongRun 原本是**只验不跑**的验收器（实测 0 处 streamMessage 调用）。
// 这让阶段 1 的 A/B 配对不成立——B 臂没有"跑任务"这一步。
// 接线后必须验证三件事：
//   1. 有 intent + 有执行器 → 真的执行了
//   2. 有执行器但没 intent → 直接失败并说清，**不能跳过执行直接验收**
//   3. 执行失败 → 不跑验收（否则"执行失败"会被伪装成"测试失败"，归因会错）
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LongRun } from '../src/longrun.ts';

const sh = (cmd: string, cwd: string) => execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', stdio: 'pipe' });

/** 造一个带真实可跑测试的仓库。 */
function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'exec-'));
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'src.js'), 'export function add(a, b) { return a - b; }\n');
  writeFileSync(join(root, 'test/a.test.js'),
    `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n` +
    `import { add } from '../src.js';\n` +
    `test('add', () => { assert.equal(add(2, 3), 5); });\n`);
  writeFileSync(join(root, 'package.json'), '{"name":"x","type":"module"}\n');
  writeFileSync(join(root, '.gitignore'), '.run/\n');
  sh('git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm init', root);
  return root;
}

const ACCEPT = ['node --test test/*.test.js'];

test('执行器: 有 intent 时会被调用，且拿到正确的参数', async () => {
  const root = makeRepo();
  const calls: Array<{ stepId: string; intent: string; goal: string; accept: string[] }> = [];
  try {
    const lr = LongRun.start({
      root, runId: 'r1', goal: '修好 add',
      milestones: [{ id: 'm1', intent: '把减法改成加法', accept: ACCEPT }],
      budget: { tokens: 1000, minutes: 1 },
      executor: async (a) => {
        calls.push({ stepId: a.stepId, intent: a.intent, goal: a.goal, accept: a.accept });
        writeFileSync(join(root, 'src.js'), 'export function add(a, b) { return a + b; }\n');
        return { ok: true, tokens: 100 };
      },
    });
    await lr.step('m1', 'fix', ACCEPT);
    assert.equal(calls.length, 1, '执行器必须被调用一次');
    assert.equal(calls[0].stepId, 'm1');
    assert.equal(calls[0].intent, '把减法改成加法');
    assert.equal(calls[0].goal, '修好 add', '执行器要拿到总目标，否则不知道上下文');
    assert.deepEqual(calls[0].accept, ACCEPT, '执行器要看到验收命令，才知道做到什么算完');
    lr.finish();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('执行器: 没有 intent 时直接失败，不能跳过执行去验收', async () => {
  const root = makeRepo();
  let called = false;
  try {
    // 注意：这里没有 intent。如果实现"没 intent 就只验收"，
    // 测试会失败——那正是我们要防的：调用方会以为 agent 跑过了。
    const lr = LongRun.start({
      root, runId: 'r2', goal: 'g',
      milestones: [{ id: 'm1', accept: ACCEPT }],
      budget: { tokens: 1000, minutes: 1 },
      executor: async () => { called = true; return { ok: true }; },
    });
    const r = await lr.step('m1', 'x', ACCEPT);
    assert.equal(r.ok, false, '没有 intent 必须失败');
    assert.match(r.error ?? '', /没有 intent/);
    assert.equal(called, false, '连执行器都不该被调用——没东西可执行');
    lr.finish();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('执行器: 执行失败时不跑验收（否则归因会错）', async () => {
  const root = makeRepo();
  try {
    // 执行器故意失败且不改代码。如果实现"失败也验收"，测试会红因为代码仍是错的。
    const lr = LongRun.start({
      root, runId: 'r3', goal: 'g',
      milestones: [{ id: 'm1', intent: '修好', accept: ACCEPT }],
      budget: { tokens: 1000, minutes: 1 },
      executor: async () => ({ ok: false, error: '模型超时' }),
    });
    const r = await lr.step('m1', 'x', ACCEPT);
    assert.equal(r.ok, false);
    // 错误信息必须是"执行失败"，不能是"测试失败"——后者会让排查方向完全错
    assert.match(r.error ?? '', /执行失败/);
    assert.match(r.error ?? '', /模型超时/);
    lr.finish();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('执行器: 执行成功但代码没改对 → 验收判失败', async () => {
  const root = makeRepo();
  try {
    const lr = LongRun.start({
      root, runId: 'r4', goal: 'g',
      milestones: [{ id: 'm1', intent: '修好', accept: ACCEPT }],
      budget: { tokens: 1000, minutes: 1 },
      executor: async () => ({ ok: true, tokens: 50 }),   // 声称成功，但没改代码
    });
    const r = await lr.step('m1', 'x', ACCEPT);
    assert.equal(r.ok, false, '验收是唯一"通过"来源，不能吃 agent 自述');
    lr.finish();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('执行器: 不给 executor 时退化为纯验收（保持 36 章之前的行为）', async () => {
  const root = makeRepo();
  try {
    // 人工先改好代码
    writeFileSync(join(root, 'src.js'), 'export function add(a, b) { return a + b; }\n');
    const lr = LongRun.start({
      root, runId: 'r5', goal: 'g',
      milestones: [{ id: 'm1', intent: '不重要', accept: ACCEPT }],
      budget: { tokens: 1000, minutes: 1 },
      // 刻意不给 executor
    });
    const r = await lr.step('m1', 'x', ACCEPT);
    assert.equal(r.ok, true, '没有执行器时应该只验收');
    lr.finish();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('执行器: 调用被记入事件日志（可事后归因）', async () => {
  const root = makeRepo();
  try {
    const lr = LongRun.start({
      root, runId: 'r6', goal: 'g',
      milestones: [{ id: 'm1', intent: '把减法改成加法', accept: ACCEPT }],
      budget: { tokens: 1000, minutes: 1 },
      executor: async () => {
        writeFileSync(join(root, 'src.js'), 'export function add(a, b) { return a + b; }\n');
        return { ok: true, tokens: 123 };
      },
    });
    await lr.step('m1', 'x', ACCEPT);
    const events = readFileSync(join(root, '.run/r6/events.jsonl'), 'utf8');
    assert.match(events, /executor: 把减法改成加法/, 'intent 要留痕');
    assert.match(events, /executor ok=true tokens=123/, 'token 消耗要留痕');
    lr.finish();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('接线: orchestrate 导出的执行器工厂真的构造 Session', () => {
  const src = readFileSync(new URL('../src/orchestrate.ts', import.meta.url), 'utf8');
  assert.match(src, /export function makeMilestoneExecutor/);
  assert.match(src, /new Session\(cfg, ctx, /, '工厂里必须真的 new Session，否则是空壳');
  // 执行器不该自己跑验收——验收只有一个来源（runGate）
  assert.ok(!/runGate/.test(src.split('makeMilestoneExecutor')[1] ?? ''),
    '执行器不该自己跑验收，那会让"通过"有两个来源');
});

// ── 多轮会话：重复调用 run() 必须能继续工作 ──────────────────
// 实测事故：Session.finished 是实例状态，一次 run 里调了 finish 就置位，
// 第二次 run 会立刻返回上一轮结果（"第二步什么都没干就说完成了"）。
// 这让 C 臂无法用同一进程推进多个步骤，只能退回 N 次独立调用——
// 而那样会混入进程冷启动惩罚，把实验结论带偏 3 倍。

test('多轮: run() 必须重置 finished，否则第二次调用立刻返回', () => {
  const src = readFileSync(new URL('../src/session.ts', import.meta.url), 'utf8');
  // 在 run() 开头附近必须有重置
  const runIdx = src.indexOf('async run(userInput: string');
  assert.ok(runIdx > 0, '找不到 run() 定义');
  const head = src.slice(runIdx, runIdx + 400);
  assert.match(head, /this\.finished = null/,
    'run() 开头必须重置 finished——不重置的话多轮会话完全失效');
});

test('多轮: CLI 有 --steps-file 入口（同进程连续推进）', () => {
  const src = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  assert.match(src, /--steps-file/, '必须有这个选项，否则无法在同一进程跑多步');
  assert.match(src, /for \(const step of steps\)/, '要顺序喂给同一个 session 实例');
});

// ── 实验开关（43 章）：只能显式开启，默认必须不生效 ──────────
// 这两个开关会让 harness 进入「防护失效」状态（不跑 runGate 等于
// 让空测试集/--passWithNoTests 这些假绿重新出现）。所以必须保证：
//   1. 默认关闭
//   2. 关了要说出来

test('实验开关: NO_INJECTION 默认关闭，开启后注入块为空', () => {
  const src = readFileSync(new URL('../src/session.ts', import.meta.url), 'utf8');
  assert.match(src, /MODOU_EXPERIMENT_NO_INJECTION === '1'/,
    '必须精确匹配 "1"，不能是"设置了就生效"（那样传个空串也会关掉）');
  // 默认路径不能被影响
  const line = src.split('\n').find(l => l.includes('MODOU_EXPERIMENT_NO_INJECTION')) ?? '';
  assert.match(line, /return ''/, '开启时返回空串');
});

test('实验开关: NO_GATE 必须留下醒目警告（关掉等于防护失效）', () => {
  const src = readFileSync(new URL('../src/longrun.ts', import.meta.url), 'utf8');
  assert.match(src, /MODOU_EXPERIMENT_NO_GATE === '1'/, '要精确匹配');
  // 必须有 stderr 警告 + 事件日志记录，否则事后无法分辨"这次跑的不是正常路径"
  assert.match(src, /实验模式：跳过 runGate/, '要写进事件日志');
  assert.match(src, /不跑 runGate，验收防护失效/, '要打到 stderr');
});
