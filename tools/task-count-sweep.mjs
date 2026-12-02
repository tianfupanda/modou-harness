#!/usr/bin/env node
// 任务数扫参：找并行的盈亏平衡点（19 §8 第 2 项）。
//
// 设计要点（都是 19 章踩过的坑）：
//   · 用**异构**任务（8 个形状不同的模块），不是同构——同构测出来的是上下文复用优势
//   · 任务数 N ∈ {1,2,4,8}，其余完全固定，只变 N
//   · 每臂独立快照；A/B 两臂都从"全红"基线开始
//   · 先跑 verify-mutants 确认每个 bug 有判定力（这里再挡一次）
//   · 报告**上下文重叠度**这个中介变量，否则"并行更慢"无法归因
//
// 用法：node tools/task-count-sweep.mjs [--sizes 1,2,4,8] [--rounds 1] [--json out.json]
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sh, exec } from './lib.mjs';
import { MODULES, ALL, cards, contextOverlap } from './fixture-hetero.mjs';

const MODOU = new URL('../src/cli.ts', import.meta.url).pathname;
const ORG = new URL('../src/orchestrate.ts', import.meta.url).pathname;
const MODEL = new URL('../src/model.ts', import.meta.url).pathname;

const args = process.argv.slice(2);
const getArg = (k, d) => args.includes(k) ? args[args.indexOf(k) + 1] : d;
const sizes = String(getArg('--sizes', '1,2,4,8')).split(',').map(Number);
const rounds = Number(getArg('--rounds', '1'));
const maxParallel = Number(getArg('--parallel', '3'));
const jsonOut = getArg('--json', null);

/** 建仓库：注入前 N 个模块的 bug。 */
function prepare(names) {
  const root = mkdtempSync(join(tmpdir(), `sweep-${names.length}-`));
  for (const name of names) {
    const m = MODULES[name];
    const imp = /from '\.\.\/src\/([^']+)'/.exec(m.test)[1];
    const srcPath = join(root, 'src', imp);
    mkdirSync(dirname(srcPath), { recursive: true });
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(srcPath, m.buggy);         // 注入 bug
    writeFileSync(join(root, `test/${name}.test.ts`), m.test);
  }
  writeFileSync(join(root, 'package.json'), '{"name":"sweep","type":"module","scripts":{"test":"node --test test/*.test.ts"}}\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'i'], { cwd: root });
  return root;
}

const gate = (root) => {
  const r = sh('node --test test/*.test.ts 2>&1 | tail -12', root);
  const pass = Number(/ℹ pass (\d+)/.exec(r.out)?.[1] ?? 0);
  const fail = Number(/ℹ fail (\d+)/.exec(r.out)?.[1] ?? 0);
  return { ok: r.code === 0 && fail === 0 && pass > 0, pass, fail };
};

/** A 臂：单 agent，一句话描述 N 个 bug。 */
function armSingle(names, root) {
  const goal = names.length === 1
    ? `src/${names[0]}/ 里的实现有 bug，使 test/${names[0]}.test.ts 通过`
    : `以下 ${names.length} 个模块各有一处 bug：${names.join(', ')}。修好它们使全部测试通过。`;
  const t0 = Date.now();
  const outFile = join(root, '.a.json');
  // exec（数组传参）+ 自己写文件，不靠 shell 重定向
  const _r = exec('node', [MODOU, '-C', root, '-p', goal, '--json'], { cwd: root, timeoutMs: 1_800_000 });
  try { writeFileSync(outFile, _r.out); } catch { /* 写不了就让下游 parse 失败 */ }
  let ev = null;
  try { ev = JSON.parse(readFileSync(outFile, 'utf8')); } catch { /* 失败留证 */ }
  const g = gate(root);
  return {
    pass: g.ok, gate: g.ok, tests: `${g.pass}p/${g.fail}f`,
    tokens: ev?.results?.[0]?.usage?.input ?? null,
    turns: ev?.results?.[0]?.turns ?? null,
    wall_s: Math.round((Date.now() - t0) / 1000),
  };
}

/** B 臂：组织（任务卡由 fixture 给，保证和 A 臂描述同样的 N 个 bug）。 */
function armOrg(names, root) {
  const script = join(root, '.b.mjs');
  writeFileSync(script, `
import { runOrg } from ${JSON.stringify(ORG)};
import { readModelConfig } from ${JSON.stringify(MODEL)};
const r = await runOrg({
  cfg: readModelConfig(), root: ${JSON.stringify(root)}, goal: 'fix modules',
  tasks: ${JSON.stringify(cards(names))}, maxParallel: ${maxParallel}, maxTurnsPerRole: 20,
});
console.log(JSON.stringify({
  ok: r.ok, input_tokens: r.totalUsage.input, wall_ms: r.wallMs,
  parallelism: r.observedParallelism ?? 1, merge: r.merge ?? null,
  roles: r.runs.length,
}));
`);
  const t0 = Date.now();
  sh(`node ${script} > ${root}/.b.json 2>${root}/.b.err`, root, 1800000);
  let ev = null;
  try { ev = JSON.parse(readFileSync(join(root, '.b.json'), 'utf8')); } catch { /* 失败留证 */ }
  const g = gate(root);
  return {
    pass: g.ok, gate: g.ok, tests: `${g.pass}p/${g.fail}f`,
    tokens: ev?.input_tokens ?? null,
    wall_s: Math.round((Date.now() - t0) / 1000),
    parallelism: ev?.parallelism ?? null,
    merge: ev?.merge ?? null,
  };
}

const rows = [];
for (const n of sizes) {
  const names = ALL.slice(0, n);
  const cs = cards(names);
  // 中介变量：任务两两之间的写域重叠率（0 = 完全独立）
  let overlaps = 0, pairsN = 0;
  for (let i = 0; i < cs.length; i++) {
    for (let j = i + 1; j < cs.length; j++) { pairsN++; if (contextOverlap(cs[i], cs[j])) overlaps++; }
  }
  for (let round = 0; round < rounds; round++) {
    const row = { n, round: round + 1, overlap_pairs: pairsN ? +(overlaps / pairsN).toFixed(2) : 0 };
    for (const [arm, fn] of [['A_single', armSingle], ['B_org', armOrg]]) {
      const root = prepare(names);
      try {
        const base = gate(root);
        if (base.ok) { row[arm] = { skip: '基线是绿的' }; continue; }
        row[arm] = fn(names, root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
    rows.push(row);
    const f = (a) => a?.skip ? 'skip' : `${a.pass ? '✓' : '✗'} ${a.tokens ?? '-'}tok/${a.wall_s}s (${a.tests})`;
    process.stderr.write(`N=${n} r${round + 1} 重叠=${row.overlap_pairs}  A=${f(row.A_single)}  B=${f(row.B_org)}\n`);
  }
}

// 聚合：按 N 汇总两臂
const byN = {};
for (const r of rows) {
  const b = byN[r.n] ??= { n: r.n, overlap: r.overlap_pairs, A: { n: 0, pass: 0, tokens: 0, wall: 0 }, B: { n: 0, pass: 0, tokens: 0, wall: 0 } };
  for (const [k, arm] of [['A', r.A_single], ['B', r.B_org]]) {
    if (!arm || arm.skip || arm.tokens == null) continue;
    b[k].n++; b[k].pass += arm.pass ? 1 : 0; b[k].tokens += arm.tokens; b[k].wall += arm.wall_s;
  }
}
const summary = Object.values(byN).map(b => ({
  n: b.n, overlap: b.overlap,
  A: { pass: `${b.A.pass}/${b.A.n}`, tokens: b.A.tokens, wall_s: b.A.wall },
  B: { pass: `${b.B.pass}/${b.B.n}`, tokens: b.B.tokens, wall_s: b.B.wall },
  cost_ratio: b.A.tokens ? +(b.B.tokens / b.A.tokens).toFixed(2) : null,
  wall_ratio: b.A.wall ? +(b.B.wall / b.A.wall).toFixed(2) : null,
  // 盈亏平衡：成本 ≤1.6× 且墙钟 ≤1.0×（不要求 ≤0.8×，那在同构任务上已被证伪）
  breakeven: b.A.tokens && b.A.wall
    ? (b.B.tokens / b.A.tokens <= 1.6 && b.B.wall / b.A.wall <= 1.0) : null,
}));

const out = {
  schema: 'modou/task-count-sweep/v1',
  created_at: new Date().toISOString(),
  model: process.env.MODOU_MODEL,
  design: '异构任务（8 个形状不同模块），任务数 N 扫参，A=单agent / B=组织并行',
  max_parallel: maxParallel,
  rounds,
  summary,
  rows,
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(out, null, 2) + '\n');