#!/usr/bin/env node
// 三臂对比：单 agent / 组织串行 / 组织并行（Lead 规划 + 多 Implementer）。
//
// 这是 04 §12 墙钟目标的唯一验证路径，也是"合并成本"的可测版本：
// 批内并行跑完后，把**所有并行任务的验收命令一起跑一次**（mergeCheck），
// 那次全量门禁的耗时与失败率就是并行拿墙钟换来的真实代价。
//
// 用法：node tools/org-parallel-eval.mjs [--pairs N] [--json out.json]
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sh, exec } from './lib.mjs';

const MODOU = new URL('../src/cli.ts', import.meta.url).pathname;
const ORG = new URL('../src/orchestrate.ts', import.meta.url).pathname;
const PLANNER = new URL('../src/planner.ts', import.meta.url).pathname;
const MODEL = new URL('../src/model.ts', import.meta.url).pathname;

const args = process.argv.slice(2);
const pairs = args.includes('--pairs') ? Number(args[args.indexOf('--pairs') + 1]) : 3;
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;

const TASKS = [
  {
    id: 'four-module',
    goal: '四个独立模块各有一处 bug（src/m1..m4 的 fn1..fn4），修好使全部测试通过。请拆成写域不重叠的任务。',
    files: {
      'src/m1/fn.ts': 'export const fn1 = (a: number) => a - 1;\n',
      'src/m2/fn.ts': 'export const fn2 = (a: number) => a - 2;\n',
      'src/m3/fn.ts': 'export const fn3 = (a: number) => a - 3;\n',
      'src/m4/fn.ts': 'export const fn4 = (a: number) => a - 4;\n',
      'test/m1.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { fn1 } from '../src/m1/fn.ts';\ntest('fn1', () => { assert.equal(fn1(1), 2); });\n`,
      'test/m2.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { fn2 } from '../src/m2/fn.ts';\ntest('fn2', () => { assert.equal(fn2(2), 4); });\n`,
      'test/m3.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { fn3 } from '../src/m3/fn.ts';\ntest('fn3', () => { assert.equal(fn3(3), 6); });\n`,
      'test/m4.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { fn4 } from '../src/m4/fn.ts';\ntest('fn4', () => { assert.equal(fn4(4), 8); });\n`,
    },
    cards: [1, 2, 3, 4].map(i => ({
      id: `fix-m${i}`, goal: `src/m${i}/fn.ts 的实现错误，改对`,
      acceptance: [{ cmd: `node --test test/m${i}.test.ts`, expect_exit: 0 }],
      writeScope: [`src/m${i}/**`], dependsOn: [],
    })),
    gate: 'node --test test/*.test.ts',
  },
];

function prepare(task) {
  const root = mkdtempSync(join(tmpdir(), `par-${task.id}-`));
  for (const [p, c] of Object.entries(task.files)) {
    const abs = join(root, p);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, c);
  }
  writeFileSync(join(root, 'package.json'), '{"name":"x","type":"module","scripts":{"test":"node --test test/*.test.ts"}}\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'i'], { cwd: root });
  return root;
}

function gate(task, root) {
  const r = sh(`${task.gate} 2>&1 | tail -20`, root);
  const pass = Number(/ℹ pass (\d+)/.exec(r.out)?.[1] ?? 0);
  const fail = Number(/ℹ fail (\d+)/.exec(r.out)?.[1] ?? 0);
  return { ok: r.code === 0 && fail === 0 && pass > 0, pass, fail };
}

/** A：单 agent，走 CLI */
function armSingle(task, root) {
  const t0 = Date.now();
  const outFile = join(root, '.a.json');
  const _r2 = exec('node', [MODOU, '-C', root, '-p', task.goal, '--json'], { cwd: root, timeoutMs: 1_800_000 });
  try { writeFileSync(outFile, _r2.out); } catch { /* 下游 parse 会失败 */ }
  let ev = null;
  try { ev = JSON.parse(readFileSync(outFile, 'utf8')); } catch { /* 失败留证 */ }
  const g = gate(task, root);
  return {
    pass: g.ok, gate: g.ok,
    tokens: ev?.results?.[0]?.usage?.input ?? null,
    wall_s: Math.round((Date.now() - t0) / 1000),
  };
}

/** B/C：组织（串行 maxParallel=1 / 并行 maxParallel=3），可选 Lead 规划 */
function armOrg(task, root, { parallel, useLead }) {
  const script = join(root, '.b.mjs');
  writeFileSync(script, `
import { runOrg } from ${JSON.stringify(ORG)};
import { planTasks } from ${JSON.stringify(PLANNER)};
import { readModelConfig } from ${JSON.stringify(MODEL)};
const cfg = readModelConfig();
const root = ${JSON.stringify(root)};
let tasks = ${JSON.stringify(task.cards)};
let planUsage = { input: 0, output: 0 };
let planReason = null;
if (${useLead}) {
  const plan = await planTasks({ cfg, goal: ${JSON.stringify(task.goal)},
    suggestedCommands: ['node --test test/m1.test.ts', 'node --test test/*.test.ts'],
    maxTasks: 4 });
  planUsage = plan.usage; planReason = plan.reason;
  if (plan.ok) tasks = plan.tasks; else tasks = [];
}
if (!tasks.length) { console.log(JSON.stringify({ ok:false, usedOrg:false, planReason })); process.exit(0); }
const r = await runOrg({ cfg, root, goal: ${JSON.stringify(task.goal)}, tasks,
  maxParallel: ${parallel}, maxTurnsPerRole: 15 });
console.log(JSON.stringify({
  ok: r.ok, usedOrg: r.usedOrg, degraded: r.degraded,
  wall_ms: r.wallMs, input_tokens: r.totalUsage.input + planUsage.input,
  impl_tokens: r.totalUsage.input, plan_tokens: planUsage.input, planReason,
  observed_parallelism: r.observedParallelism ?? 1,
  merge: r.merge ?? null,
  roles: r.runs.map(x => x.role),
}));
`);
  const t0 = Date.now();
  sh(`node ${script} > ${root}/.b.json 2>${root}/.b.err`, root, 1800000);
  let ev = null;
  try { ev = JSON.parse(readFileSync(join(root, '.b.json'), 'utf8')); } catch { /* 失败留证 */ }
  const g = gate(task, root);
  return {
    pass: g.ok, gate: g.ok,
    tokens: ev?.input_tokens ?? null,
    plan_tokens: ev?.plan_tokens ?? null,
    wall_s: Math.round((Date.now() - t0) / 1000),
    parallelism: ev?.observed_parallelism ?? null,
    merge: ev?.merge ?? null,
    planReason: ev?.planReason ?? null,
  };
}

const results = [];
for (let i = 0; i < pairs; i++) {
  const task = TASKS[i % TASKS.length];
  const arms = {};
  for (const [name, fn] of [
    ['A_single', (r) => armSingle(task, r)],
    ['B_serial', (r) => armOrg(task, r, { parallel: 1, useLead: false })],
    ['C_parallel', (r) => armOrg(task, r, { parallel: 3, useLead: false })],
    ['D_lead_parallel', (r) => armOrg(task, r, { parallel: 3, useLead: true })],
  ]) {
    const root = prepare(task);
    try {
      if (gate(task, root).ok) { arms[name] = { skip: '基线是绿的' }; continue; }
      arms[name] = fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  results.push({ task: task.id, ...arms });
  const fmt = (a) => a?.skip ? 'skip' : `${a.pass ? '✓' : '✗'} ${a.tokens ?? '-'}tok/${a.wall_s}s`;
  process.stderr.write(`[${i + 1}/${pairs}] A=${fmt(arms.A_single)} B=${fmt(arms.B_serial)} C=${fmt(arms.C_parallel)} D=${fmt(arms.D_lead_parallel)}\n`);
}

const ok = (a) => a && !a.skip && a.tokens;
const sum = (arm, k) => results.reduce((n, r) => n + (ok(r[arm]) ? (r[arm][k] ?? 0) : 0), 0);
const cnt = (arm) => results.filter(r => ok(r[arm])).length;
const passN = (arm) => results.filter(r => ok(r[arm]) && r[arm].pass).length;

const arms = {};
for (const a of ['A_single', 'B_serial', 'C_parallel', 'D_lead_parallel']) {
  arms[a] = { n: cnt(a), pass: passN(a), tokens: sum(a, 'tokens'), wall_s: sum(a, 'wall_s') };
}
const base = arms.A_single;
const out = {
  schema: 'modou/org-parallel-eval/v1',
  created_at: new Date().toISOString(),
  model: process.env.MODOU_MODEL,
  design: '四臂：A 单 agent / B 组织串行 / C 组织并行(3) / D Lead 规划+并行；每臂独立快照',
  pairs: results.length,
  arms,
  ratios_vs_single: {
    B_cost: base.tokens ? +(arms.B_serial.tokens / base.tokens).toFixed(3) : null,
    B_wall: base.wall_s ? +(arms.B_serial.wall_s / base.wall_s).toFixed(3) : null,
    C_cost: base.tokens ? +(arms.C_parallel.tokens / base.tokens).toFixed(3) : null,
    C_wall: base.wall_s ? +(arms.C_parallel.wall_s / base.wall_s).toFixed(3) : null,
    D_cost: base.tokens ? +(arms.D_lead_parallel.tokens / base.tokens).toFixed(3) : null,
    D_wall: base.wall_s ? +(arms.D_lead_parallel.wall_s / base.wall_s).toFixed(3) : null,
  },
  merge_cost: results.map(r => ok(r.C_parallel) ? { ok: r.C_parallel.merge?.ok, ms: r.C_parallel.merge?.ms } : null).filter(Boolean),
  gates: {
    // 04 §12：成本 ≤1.6×、墙钟 ≤0.8×、质量不降
    C_cost_le_1_6x: base.tokens ? arms.C_parallel.tokens / base.tokens <= 1.6 : null,
    C_wall_le_0_8x: base.wall_s ? arms.C_parallel.wall_s / base.wall_s <= 0.8 : null,
    C_no_quality_regression: arms.C_parallel.pass >= base.pass,
    merge_all_ok: results.every(r => !ok(r.C_parallel) || r.C_parallel.merge?.ok !== false),
  },
  results,
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(out, null, 2) + '\n');