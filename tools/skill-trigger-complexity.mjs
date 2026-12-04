#!/usr/bin/env node
// 59 章副实验：H3 复杂度梯度。
//
// 假设：简单任务不触发是**正确行为**（模型判断不值得走方法论），不是缺陷。
// 判据（预注册于 docs/59 §2.2）：触发率随复杂度单调上升，且简单→复杂 ≥30pp。
//
// 用法：node tools/skill-trigger-complexity.mjs [--n 5] [--json out.json]
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec, wilson95 } from './lib.mjs';

const args = process.argv.slice(2);
const N = Number(args[args.indexOf('--n') + 1]) || 5;
const outIdx = args.indexOf('--json');
const OUT = outIdx >= 0 ? args[outIdx + 1] : null;
const CLI = new URL('../src/cli.ts', import.meta.url).pathname;

/** 三档任务：同一套 skill、同一指示（弱，即默认），只有复杂度不同。 */
const TIERS = {
  simple: {
    // 改一个字符：根因在断言输出里直接写着（-1 == 3）
    files: {
      'add.js': 'export function add(a, b) { return a - b; }\n',
      'add.test.js': "import test from 'node:test';\nimport assert from 'node:assert';\n"
        + "import { add } from './add.js';\ntest('add', () => assert.equal(add(1,2), 3));\n",
    },
    task: 'add.test.js 挂了，修好它',
  },
  medium: {
    // 实现一个函数：需要设计算法，但只有 3 个测试、单文件
    files: {
      'calc.js': 'export function parseExpr(s) { return Number(s); }\nexport function evalExpr(s) { return parseExpr(s); }\n',
      'calc.test.js': "import test from 'node:test';\nimport assert from 'node:assert';\n"
        + "import { evalExpr } from './calc.js';\n"
        + "test('加法', () => assert.equal(evalExpr('1+2'), 3));\n"
        + "test('乘优先', () => assert.equal(evalExpr('2+3*4'), 14));\n"
        + "test('括号', () => assert.equal(evalExpr('(1+2)*3'), 9));\n",
    },
    task: 'calc.test.js 三个测试挂了，实现 parseExpr/evalExpr 让它们全过',
  },
  complex: {
    // 跨 2 文件的小模块：要分层设计（tokenizer + parser），5 个测试
    files: {
      'tokenizer.js': 'export function tokenize(s) { throw new Error("TODO tokenize"); }\n',
      'parser.js': "import { tokenize } from './tokenizer.js';\nexport function evalExpr(s) { throw new Error('TODO evalExpr'); }\n",
      'expr.test.js': "import test from 'node:test';\nimport assert from 'node:assert';\n"
        + "import { tokenize } from './tokenizer.js';\nimport { evalExpr } from './parser.js';\n"
        + "test('tokenize 数字', () => assert.deepEqual(tokenize('12'), [{t:'num',v:12}]));\n"
        + "test('tokenize 运算符', () => assert.deepEqual(tokenize('1+2').map(x=>x.t), ['num','op','num']));\n"
        + "test('加法', () => assert.equal(evalExpr('1+2'), 3));\n"
        + "test('乘优先', () => assert.equal(evalExpr('2+3*4'), 14));\n"
        + "test('括号与小数', () => assert.equal(evalExpr('(1.5+2)*2'), 7));\n",
    },
    task: 'expr.test.js 五个测试挂了，tokenizer.js 和 parser.js 都是空壳，实现它们让测试全过',
  },
};

function runOnce(tier) {
  const d = mkdtempSync(join(tmpdir(), 'cx-'));
  try {
    writeFileSync(join(d, 'package.json'), '{"name":"c","type":"module"}\n');
    for (const [f, c] of Object.entries(TIERS[tier].files)) writeFileSync(join(d, f), c);
    exec('git', ['init', '-q'], { cwd: d });
    exec('git', ['add', '-A'], { cwd: d });
    exec('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'i'], { cwd: d });
    const r = exec('node', [CLI, '-C', d, '-p', TIERS[tier].task, '--plain', '--json'],
      { timeoutMs: 480000 });
    if (r.code !== 0) return { fired: null, error: `exit ${r.code}` };
    let j; try { j = JSON.parse(r.out); } catch { return { fired: null, error: 'JSON 坏' }; }
    const one = Array.isArray(j.results) ? j.results[j.results.length - 1] : j;
    if (!Array.isArray(one?.skills_used)) return { fired: null, error: '无 skills_used 字段' };
    return { fired: one.skills_used.length > 0, skills: one.skills_used, turns: one.turns, ok: one.ok };
  } finally { rmSync(d, { recursive: true, force: true }); }
}


const results = {};
for (const tier of ['simple', 'medium', 'complex']) {
  process.stderr.write(`\n=== ${tier}（n=${N}）===\n`);
  const rows = [];
  for (let i = 0; i < N; i++) {
    const r = runOnce(tier); rows.push(r);
    process.stderr.write(r.fired === null ? `  ${i + 1}: ERR ${r.error}\n`
      : `  ${i + 1}: ${r.fired ? '✅ ' + r.skills.join(',') : '—'} (${r.turns ?? '?'} 轮)\n`);
  }
  const valid = rows.filter(r => r.fired !== null);
  const fired = valid.filter(r => r.fired).length;
  const ci = wilson95(fired, valid.length) ?? [0, 0];
  const [lo, hi] = ci;
  results[tier] = {
    n: valid.length, fired,
    rate: valid.length ? fired / valid.length : null,
    ci95: [+lo.toFixed(3), +hi.toFixed(3)],
    avg_turns: valid.length ? +(valid.reduce((a, r) => a + (r.turns ?? 0), 0) / valid.length).toFixed(1) : null,
  };
}

const d = results.complex.rate - results.simple.rate;
const mono = results.simple.rate <= results.medium.rate && results.medium.rate <= results.complex.rate;
const verdict = (mono && d >= 0.30) ? 'SUPPORTED'
  : (Math.abs(d) < 0.20 ? 'REJECTED' : 'INCONCLUSIVE');

const out = {
  ts: new Date().toISOString(), n_per_tier: N, tiers: results,
  verdicts: [{ hypothesis: 'H3 任务太简单（不触发是正确行为）',
    delta_complex_simple: +d.toFixed(3), monotonic: mono, verdict }],
};
console.log(JSON.stringify(out, null, 2));
if (OUT) writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
