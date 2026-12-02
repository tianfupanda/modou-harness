#!/usr/bin/env node
// 双臂对比：单 agent vs 组织（Lead/Implementer/Verifier）。
//
// 这是 04 §12 唯一能证明组织价值的实验，也是阈值校准缺的那一半。
// 判定门禁（跑之前写死，见 docs/18）：
//   · 成本：组织/单 agent ≤ 1.6×
//   · 墙钟：组织/单 agent ≤ 0.8×（可并行时）
//   · 质量：通过率不下降
// 只看"组织更聪明"不看成本 = 自欺；04 §1 的 15× token 数据就是先例。
//
// 用法：node tools/org-arm-eval.mjs [--pairs N] [--json out.json]
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sh, verdict, exec } from './lib.mjs';

const MODOU = new URL('../src/cli.ts', import.meta.url).pathname;
const ORG = new URL('../src/orchestrate.ts', import.meta.url).pathname;

const args = process.argv.slice(2);
const pairs = args.includes('--pairs') ? Number(args[args.indexOf('--pairs') + 1]) : 4;
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;

// 任务必须**跨 ≥2 文件**才满足 04 §1.1 的组队阈值。
// 单文件任务会被 runOrg 直接拒绝组队——那正是阈值的意义，不能为了凑实验强行组队。
const TASKS = [
  {
    id: 'two-file-arith',
    files: {
      'src/a/add.ts': 'export const add = (a: number, b: number) => a - b;\n',
      'src/b/mul.ts': 'export const mul = (a: number, b: number) => a + b;\n',
      'test/a.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/a/add.ts';\ntest('adds', () => { assert.equal(add(2,3), 5); });\n`,
      'test/b.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { mul } from '../src/b/mul.ts';\ntest('muls', () => { assert.equal(mul(2,3), 6); });\n`,
    },
    cards: [
      { id: 'fix-add', goal: 'src/a/add.ts 的 add 实现错误，修好它', acceptance: [{ cmd: 'node --test test/a.test.ts', expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] },
      { id: 'fix-mul', goal: 'src/b/mul.ts 的 mul 实现错误，修好它', acceptance: [{ cmd: 'node --test test/b.test.ts', expect_exit: 0 }], writeScope: ['src/b/**'], dependsOn: [] },
    ],
    gate: 'node --test test/*.test.ts',
    prompt: '两个测试都挂了（add 和 mul 各一处），修好并跑测试确认。',
  },
  {
    id: 'two-file-string',
    files: {
      'src/a/upper.ts': 'export const upper = (s: string) => s.toLowerCase();\n',
      'src/b/trim.ts': 'export const trim = (s: string) => s + " ";\n',
      'test/a.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { upper } from '../src/a/upper.ts';\ntest('upper', () => { assert.equal(upper('ab'), 'AB'); });\n`,
      'test/b.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { trim } from '../src/b/trim.ts';\ntest('trim', () => { assert.equal(trim('a'), 'a'); });\n`,
    },
    cards: [
      { id: 'fix-upper', goal: 'src/a/upper.ts 的 upper 实现错误（应为大写），修好它', acceptance: [{ cmd: 'node --test test/a.test.ts', expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] },
      { id: 'fix-trim', goal: 'src/b/trim.ts 的 trim 实现错误（应去掉尾部空格），修好它', acceptance: [{ cmd: 'node --test test/b.test.ts', expect_exit: 0 }], writeScope: ['src/b/**'], dependsOn: [] },
    ],
    gate: 'node --test test/*.test.ts',
    prompt: '两个测试都挂了（upper 和 trim 各一处），修好并跑测试确认。',
  },
];

function prepare(task) {
  const root = mkdtempSync(join(tmpdir(), `org-${task.id}-`));
  for (const [p, c] of Object.entries(task.files)) {
    const abs = join(root, p);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, c);
  }
  writeFileSync(join(root, 'package.json'), '{"name":"x","type":"module"}\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'i'], { cwd: root });
  return root;
}

function gate(task, root) {
  const r = sh(`${task.gate} 2>&1 | tail -30`, root);
  const pass = Number(/ℹ pass (\d+)/.exec(r.out)?.[1] ?? 0);
  const fail = Number(/ℹ fail (\d+)/.exec(r.out)?.[1] ?? 0);
  return { ok: r.code === 0 && fail === 0 && pass > 0, pass, fail, out: r.out };
}

/** A 臂：单 agent（现有路径），走 CLI。 */
function armSingle(task, root) {
  const outFile = join(root, '.a.json');
  const r = exec('node', [MODOU, '-C', root, '-p', task.prompt, '--json'], { cwd: root, timeoutMs: 1_800_000 });
  try { writeFileSync(outFile, r.out); } catch { /* 下游 parse 会失败 */ }
  let ev = null;
  try { ev = JSON.parse(readFileSync(outFile, 'utf8')); } catch { /* 解析失败按失败算 */ }
  return { ev, ms: r.code === null ? null : null };
}

/** B 臂：组织（runOrg）。用独立脚本跑，避免 CLI 的参数解析干扰。 */
function armOrg(task, root) {
  const script = join(root, '.b.mjs');
  writeFileSync(script, `
import { runOrg } from ${JSON.stringify(ORG)};
import { readModelConfig } from ${JSON.stringify(new URL('../src/model.ts', import.meta.url).pathname)};
const r = await runOrg({
  cfg: readModelConfig(), root: ${JSON.stringify(root)}, goal: ${JSON.stringify(task.prompt)},
  tasks: ${JSON.stringify(task.cards)}, maxTurnsPerRole: 20,
});
console.log(JSON.stringify({
  ok: r.ok, usedOrg: r.usedOrg, degraded: r.degraded, wall_ms: r.wallMs,
  input_tokens: r.totalUsage.input, output_tokens: r.totalUsage.output,
  runs: r.runs.map(x => ({ role: x.role, ok: x.ok, verify: x.verify?.ok ?? null })),
}));
`);
  const outFile = join(root, '.b.json');
  const t0 = Date.now();
  sh(`node ${script} > ${outFile} 2>${root}/.b.err`, root, 1800000);
  let ev = null;
  try { ev = JSON.parse(readFileSync(outFile, 'utf8')); } catch { /* 解析失败按失败算 */ }
  return { ev, ms: Date.now() - t0 };
}

const results = [];
for (let i = 0; i < pairs; i++) {
  const task = TASKS[i % TASKS.length];
  const arms = {};
  for (const arm of ['A', 'B']) {
    // 两臂必须从**完全相同**的快照开始：任何残留都会污染配对
    const root = prepare(task);
    try {
      const base = gate(task, root);
      if (!base.ok) { arms[arm] = { skip: '基线不绿' }; continue; }
      const t0 = Date.now();
      if (arm === 'A') {
        const { ev } = armSingle(task, root);
        const g = gate(task, root);
        arms[arm] = {
          pass: g.ok,
          gate: g.ok,
          tokens: ev?.results?.[0]?.usage?.input ?? null,
          turns: ev?.results?.[0]?.turns ?? null,
          wall_s: Math.round((Date.now() - t0) / 1000),
        };
      } else {
        const { ev, ms } = armOrg(task, root);
        const g = gate(task, root);
        arms[arm] = {
          pass: g.ok,
          gate: g.ok,
          tokens: ev?.input_tokens ?? null,
          wall_s: Math.round(ms / 1000),
          usedOrg: ev?.usedOrg ?? null,
          roles: ev?.runs?.map(x => x.role) ?? null,
        };
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  results.push({ task: task.id, A: arms.A, B: arms.B });
  process.stderr.write(`[${i + 1}/${pairs}] ${task.id} A=${arms.A.pass ? '✓' : '✗'} ${arms.A.tokens ?? '-'}tok/${arms.A.wall_s ?? '-'}s  B=${arms.B.pass ? '✓' : '✗'} ${arms.B.tokens ?? '-'}tok/${arms.B.wall_s ?? '-'}s\n`);
}

const valid = results.filter(r => r.A?.tokens && r.B?.tokens);
const sumA = valid.reduce((a, r) => a + r.A.tokens, 0);
const sumB = valid.reduce((a, r) => a + r.B.tokens, 0);
const passA = valid.filter(r => r.A.pass).length;
const passB = valid.filter(r => r.B.pass).length;
const wallA = valid.reduce((a, r) => a + (r.A.wall_s ?? 0), 0);
const wallB = valid.reduce((a, r) => a + (r.B.wall_s ?? 0), 0);

const costRatio = sumA ? sumB / sumA : null;
const wallRatio = wallA ? wallB / wallA : null;
const out = {
  schema: 'modou/org-arm-eval/v1',
  created_at: new Date().toISOString(),
  model: process.env.MODOU_MODEL,
  design: 'paired: A=single agent (CLI), B=org (Lead/Implementer/Verifier); 每臂独立快照',
  pairs: valid.length,
  arms: {
    A: { pass: passA, tokens: sumA, wall_s: wallA },
    B: { pass: passB, tokens: sumB, wall_s: wallB },
  },
  cost_ratio: costRatio ? +costRatio.toFixed(3) : null,
  wall_ratio: wallRatio ? +wallRatio.toFixed(3) : null,
  gates: { cost_le_1_6x: costRatio !== null && costRatio <= 1.6, wall_le_0_8x: wallRatio !== null && wallRatio <= 0.8, no_quality_regression: passB >= passA },
  verdict: !valid.length ? 'NO_VALID_PAIRS'
    : (costRatio <= 1.6 && passB >= passA) ? 'ORG_ACCEPTABLE' : 'ORG_NOT_JUSTIFIED',
  results,
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(out, null, 2) + '\n');