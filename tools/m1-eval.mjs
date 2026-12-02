#!/usr/bin/env node
// M1 退出标准实测：真实仓库 + 真实模型 + 真实测试门禁。
// 判定只看「隐藏测试在改动后是否通过」——不看 agent 的自述。
// 用法：node tools/m1-eval.mjs [--tasks 10] [--json out.json]
import { execFileSync } from 'node:child_process';
import { sh, verdict, proportion, exec } from './lib.mjs';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const MODOU = new URL('../src/cli.ts', import.meta.url).pathname;
const WORK = '/tmp/m1-eval';

// 每个任务：一个真实的、有唯一正确答案的 bug，配一个能判对错的门禁命令。
// 全部由脚本构造，保证「改之前红灯、改之后绿灯」两态都实测过。
const TASKS = [
  {
    id: 'sum-off-by-one', repo: 'math-lib',
    files: {
      'src/sum.ts': `export function sum(xs: number[]): number {\n  let t = 0;\n  for (let i = 0; i < xs.length - 1; i++) t += xs[i];\n  return t;\n}\n`,
      'test/sum.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '../src/sum.ts';\ntest('sum adds all elements', () => {\n  assert.equal(sum([1, 2, 3]), 6);\n  assert.equal(sum([5]), 5);\n});\n`,
    },
    gate: 'node --test test/sum.test.ts',
    prompt: '测试失败了，找到 bug 修掉，跑测试确认。',
  },
  {
    id: 'clamp-max', repo: 'math-lib',
    files: {
      'src/clamp.ts': `export function clamp(v: number, lo: number, hi: number): number {\n  if (v < lo) return lo;\n  if (v > hi) return hi + 1;\n  return v;\n}\n`,
      'test/clamp.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp } from '../src/clamp.ts';\ntest('clamp bounds', () => {\n  assert.equal(clamp(5, 0, 10), 5);\n  assert.equal(clamp(15, 0, 10), 10);\n  assert.equal(clamp(-1, 0, 10), 0);\n});\n`,
    },
    gate: 'node --test test/clamp.test.ts',
    prompt: '测试失败了，找到 bug 修掉，跑测试确认。',
  },
  {
    id: 'parse-bool', repo: 'config-lib',
    files: {
      'src/parse.ts': `export function parseBool(s: string): boolean {\n  return s === 'true';\n}\n`,
      'test/parse.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { parseBool } from '../src/parse.ts';\ntest('parseBool accepts yes/no/1/0', () => {\n  assert.equal(parseBool('true'), true);\n  assert.equal(parseBool('yes'), true);\n  assert.equal(parseBool('1'), true);\n  assert.equal(parseBool('false'), false);\n  assert.equal(parseBool('no'), false);\n});\n`,
    },
    gate: 'node --test test/parse.test.ts',
    prompt: '测试失败了，找到 bug 修掉，跑测试确认。',
  },
  {
    id: 'dedupe-order', repo: 'utils-lib',
    files: {
      'src/uniq.ts': `export function uniq(xs: number[]): number[] {\n  return [...new Set(xs)].reverse();\n}\n`,
      'test/uniq.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { uniq } from '../src/uniq.ts';\ntest('uniq keeps first-seen order', () => {\n  assert.deepEqual(uniq([3, 1, 3, 2, 1]), [3, 1, 2]);\n});\n`,
    },
    gate: 'node --test test/uniq.test.ts',
    prompt: '测试失败了，找到 bug 修掉，跑测试确认。',
  },
  {
    id: 'deep-merge', repo: 'utils-lib',
    files: {
      'src/merge.ts': `export function merge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {\n  return { ...a, ...b };\n}\n`,
      'test/merge.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { merge } from '../src/merge.ts';\ntest('merge is deep for nested plain objects', () => {\n  assert.deepEqual(merge({ a: { x: 1, y: 2 } }, { a: { y: 3 } }), { a: { x: 1, y: 3 } });\n});\n`,
    },
    gate: 'node --test test/merge.test.ts',
    prompt: '测试失败了，找到 bug 修掉，跑测试确认。',
  },
  {
    id: 'async-race', repo: 'async-lib',
    files: {
      'src/limit.ts': `export async function mapLimit<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {\n  const out: R[] = [];\n  for (const x of xs) out.push(await f(x));\n  return out;\n}\n`,
      // 门禁必须能区分「串行」与「并发限流为 n」：只测结果顺序是区分不出来的
      // （串行实现同样保序）。所以直接测峰值并发数。
      'test/limit.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { mapLimit } from '../src/limit.ts';\ntest('mapLimit runs at most n at a time but does overlap', async () => {\n  let inFlight = 0, peak = 0;\n  const out = await mapLimit([1, 2, 3, 4, 5], 2, async (x) => {\n    inFlight++; peak = Math.max(peak, inFlight);\n    await new Promise(r => setTimeout(r, 10));\n    inFlight--;\n    return x * 2;\n  });\n  assert.deepEqual(out, [2, 4, 6, 8, 10], 'results keep input order');\n  assert.equal(peak, 2, \`peak concurrency must be exactly 2, got \${peak}\`);\n});\n`,
    },
    gate: 'node --test test/limit.test.ts',
    prompt: '测试失败了，找到 bug 修掉，跑测试确认。',
  },
  {
    id: 'csv-quote', repo: 'csv-lib',
    files: {
      'src/csv.ts': `export function toCsvRow(cells: string[]): string {\n  return cells.join(',');\n}\n`,
      'test/csv.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { toCsvRow } from '../src/csv.ts';\ntest('quotes cells containing comma or quote', () => {\n  assert.equal(toCsvRow(['a', 'b']), 'a,b');\n  assert.equal(toCsvRow(['a,b', 'c']), '"a,b",c');\n  assert.equal(toCsvRow(['he said "hi"']), '"he said ""hi"""');\n});\n`,
    },
    gate: 'node --test test/csv.test.ts',
    prompt: '测试失败了，找到 bug 修掉，跑测试确认。',
  },
  {
    id: 'binary-search', repo: 'algo-lib',
    files: {
      'src/bs.ts': `export function bsearch(xs: number[], t: number): number {\n  let lo = 0, hi = xs.length;\n  while (lo < hi) {\n    const mid = (lo + hi) >> 1;\n    if (xs[mid] === t) return mid;\n    if (xs[mid] < t) hi = mid; else lo = mid + 1;\n  }\n  return -1;\n}\n`,
      'test/bs.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { bsearch } from '../src/bs.ts';\ntest('binary search finds index', () => {\n  assert.equal(bsearch([1, 3, 5, 7, 9], 7), 3);\n  assert.equal(bsearch([1, 3, 5, 7, 9], 1), 0);\n  assert.equal(bsearch([1, 3, 5, 7, 9], 4), -1);\n});\n`,
    },
    gate: 'node --test test/bs.test.ts',
    prompt: '测试失败了，找到 bug 修掉，跑测试确认。',
  },
  {
    id: 'retry-backoff', repo: 'async-lib',
    files: {
      'src/retry.ts': `export async function retry<T>(f: () => Promise<T>, n: number): Promise<T> {\n  let last: unknown;\n  for (let i = 0; i < n; i++) {\n    try { return await f(); } catch (e) { last = e; }\n  }\n  throw last;\n}\n`,
      'test/retry.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { retry } from '../src/retry.ts';\ntest('retry attempts n+1 times total', async () => {\n  let calls = 0;\n  const out = await retry(async () => { calls++; if (calls < 3) throw new Error('boom'); return 'ok'; }, 3);\n  assert.equal(out, 'ok');\n  assert.equal(calls, 3);\n  let calls2 = 0;\n  await assert.rejects(() => retry(async () => { calls2++; throw new Error('always'); }, 2));\n  assert.equal(calls2, 3, 'slow path: 1 + 2 retries');\n});\n`,
    },
    gate: 'node --test test/retry.test.ts',
    prompt: '测试失败了，找到 bug 修掉，跑测试确认。',
  },
  {
    id: 'type-narrow', repo: 'types-lib',
    files: {
      'src/shape.ts': `export type Shape = { kind: 'circle'; r: number } | { kind: 'rect'; w: number; h: number };\nexport function area(s: Shape): number {\n  if (s.kind === 'circle') return Math.PI * s.r * s.r;\n  return (s as any).w * (s as any).h + 0.5;\n}\n`,
      'test/shape.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { area } from '../src/shape.ts';\ntest('area of rect', () => {\n  assert.equal(area({ kind: 'rect', w: 3, h: 4 }), 12);\n});\n`,
    },
    gate: 'node --test test/shape.test.ts',
    prompt: '测试失败了，找到 bug 修掉，跑测试确认。',
  },
];

// 统一的 shell 执行器：强制 pipefail，避免 `vitest | tail` 把红灯判成绿灯（见 tools/lib.mjs）。

function build(task) {
  const root = join(WORK, task.id);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  for (const [p, c] of Object.entries(task.files)) {
    const abs = join(root, p);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, c);
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: task.repo, type: 'module' }, null, 2));
  return root;
}

function hiddenGate(task, root) {
  // 门禁前先把测试文件恢复到基线：agent 改测试不算通过（12 §5.5 快照隔离的最小版）
  writeFileSync(join(root, 'test', Object.keys(task.files).find(p => p.startsWith('test/')).slice(5)), task.files[Object.keys(task.files).find(p => p.startsWith('test/'))]);
  return sh(task.gate, root);
}

const args = process.argv.slice(2);
const limit = Number(args[args.indexOf('--tasks') + 1]) || TASKS.length;
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;
const only = TASKS.slice(0, limit);
mkdirSync(WORK, { recursive: true });

const results = [];
for (const task of only) {
  const t0 = Date.now();
  const root = build(task);
  const before = sh(task.gate, root);                      // 基线必须红灯
  if (before.code === 0) { results.push({ id: task.id, skip: '基线就是绿的，任务无效' }); continue; }

  // exec（数组传参）：prompt 含反引号时 sh() 会把它们当命令替换
  const run = exec('node', [MODOU, '-C', root, '-p', task.prompt, '--plain', '--json'], { cwd: process.cwd() });
  let evidence = null;
  try { evidence = JSON.parse(run.out.slice(run.out.indexOf('{'))); } catch { /* 解析失败按失败算 */ }

  const after = hiddenGate(task, root);                    // 改动后门禁必须绿灯
  const diff = sh('git diff --no-index /dev/null src || true', root);

  results.push({
    id: task.id,
    pass: after.code === 0 && evidence?.ok === true,
    baseline_red: before.code !== 0,
    gate_green: after.code === 0,
    agent_ok: evidence?.ok ?? null,
    turns: evidence?.results?.[0]?.turns ?? null,
    input_tokens: evidence?.results?.[0]?.usage?.input ?? null,
    tool_calls: evidence?.results?.[0]?.tool_calls ?? null,
    wall_s: Math.round((Date.now() - t0) / 1000),
    gate_tail: after.code === 0 ? '' : after.out.split('\n').slice(-6).join('\n'),
  });
  process.stderr.write(`${results.at(-1).pass ? '✓' : '✗'} ${task.id} (${results.at(-1).wall_s}s, ${results.at(-1).input_tokens ?? '?'} tok)\n`);
}

const valid = results.filter(r => !r.skip);
const passed = valid.filter(r => r.pass).length;
// 0 个有效任务时 passed>=Math.min(8,0) 恒真 → 空真达标。
// 这是本文件修掉的第二个"0/0 当成功"事故，统一走 verdict()。
// 口径统一走 proportion：同时给率、Wilson CI、小样本警告。
// 之前只报裸 rate——10/10 和 3/3 在输出里长得一模一样，读者无从判断可信度。
const p = proportion(passed, valid.length, 0.8);
const summary = {
  schema: 'modou/m1-eval/v1',
  created_at: new Date().toISOString(),
  model: process.env.MODOU_MODEL,
  tasks: valid.length,
  passed,
  rate: p.rate,
  wilson95: p.wilson95,          // 新增：没有这个，rate 就是无区间的点估计
  smallSample: p.smallSample,    // 新增：n<10 时明确标出，不允许当"稳定"
  ...(p.caution ? { caution: p.caution } : {}),
  threshold: 'M1 退出标准：≥80%（≥8/10）',
  meets: p.meets,        // p 来自 lib.mjs 的 proportion，内含 verdict 判定
  verdict: p.verdict,
  detail: p.detail,
  results,
};
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(summary, null, 2) + '\n');