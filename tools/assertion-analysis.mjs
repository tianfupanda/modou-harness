#!/usr/bin/env node
// 断言分析：回答"改了这行，为什么没有测试发现"。
//
// 背景（31/32 章）：盲区有 13/26 属于 `unasserted`——代码被执行过，但没有任何断言管它。
// 覆盖率对这类无能为力（覆盖率只知道"跑过"，不知道"有没有被检查"）。
//
// **这个工具能做什么，不能做什么，必须一开始说清：**
//
//   能（AST 可查的事实）：
//     1. 变异点属于哪个符号（最近的变量声明/函数参数/属性）
//     2. 该符号名在测试文件里出现过几次
//     3. 出现的位置在断言调用（assert.* / expect().to*）之内还是之外
//
//   不能（需要数据流/语义理解）：
//     4. 断言是否**间接**约束了这个值。
//        实测反例：skills.ts 的 `active` 分支，测试里 `active` 只作为参数出现，
//        但 `assert.equal(plan.bodies.size, 2)` 间接验证了它——静态名字匹配追不到。
//
// 所以输出的判定是**保守**的：
//   'no-reference'      测试里根本没出现该符号 → 几乎肯定缺断言
//   'reference-no-assert' 出现了但不在断言里 → 可能缺断言，也可能是间接断言（追不到）
//   'in-assert'         出现在断言里           → 有断言（但不保证约束了变异的那一面）
//
// 不做"缺某某断言"这种具体建议——那需要知道正确行为，只能由人给出（30 §6.5）。
//
// 用法：node tools/assertion-analysis.mjs <blind-eval.json> [--json out.json]
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const evalPath = process.argv[2];
if (!evalPath) {
  console.error('用法：node tools/assertion-analysis.mjs <blind-eval.json> [--json out.json]');
  process.exit(2);
}
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const JSON_OUT = arg('--json', null);

/** 断言相关的调用名。node:test 用 assert.*，vitest/jest 用 expect(...).toXxx。 */
const isAssertCall = (node) => {
  if (!ts.isCallExpression(node)) return false;
  const e = node.expression;
  // assert.equal(...) / assert.ok(...)
  if (ts.isPropertyAccessExpression(e)) {
    const obj = e.expression.getText();
    if (obj === 'assert' || obj === 'expect') return true;
    // expect(x).toBe(...) —— 调用链最外层是 .toBe
    if (ts.isCallExpression(e.expression) && e.expression.expression.getText() === 'expect') return true;
    return false;
  }
  // expect(x) 直接调用也算（后面会跟 .toBe）
  if (ts.isIdentifier(e) && (e.text === 'assert' || e.text === 'expect')) return true;
  return false;
};

/**
 * 找变异点所属的符号名。
 *
 * 从最内层节点往上找**最近的具名声明**：变量声明 > 函数参数 > 属性赋值 > 函数声明。
 * 找不到就返回 null（顶层表达式等），不猜。
 */
function symbolAt(text, line, col) {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const pos = ts.getPositionOfLineAndCharacter(sf, line - 1, col ?? 0);

  let innermost = null;
  const walk = (n) => {
    if (n.getStart(sf) <= pos && pos < n.getEnd()) { innermost = n; ts.forEachChild(n, walk); }
  };
  walk(sf);
  if (!innermost) return null;

  for (let p = innermost; p; p = p.parent) {
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return { name: p.name.text, kind: 'variable' };
    if (ts.isParameter(p) && ts.isIdentifier(p.name)) return { name: p.name.text, kind: 'parameter' };
    if (ts.isFunctionDeclaration(p) && p.name) return { name: p.name.text, kind: 'function' };
    if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) return { name: p.name.text, kind: 'property' };
  }
  return null;
}

/** 在测试 AST 里数符号出现次数，以及其中多少次在断言调用内部。 */
function scanTests(testPaths, symbol) {
  let outside = 0, inside = 0;
  const files = new Set();
  for (const tp of testPaths) {
    let text;
    try { text = readFileSync(join(ROOT, tp), 'utf8'); } catch { continue; }
    const sf = ts.createSourceFile(tp, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const walk = (n) => {
      // 断言调用内部的所有标识符都算"在断言里"
      const inAssert = (() => {
        for (let p = n; p; p = p.parent) if (isAssertCall(p)) return true;
        return false;
      })();
      if (ts.isIdentifier(n) && n.text === symbol) {
        if (inAssert) { inside++; files.add(tp); } else { outside++; }
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return { outside, inside, files: [...files] };
}

// ── 主流程 ──────────────────────────────────────────────
const data = JSON.parse(readFileSync(join(ROOT, evalPath), 'utf8'));
const unasserted = data.results.filter(r => r.location_kind === 'unasserted' && !r.skip);

// 该源文件对应的测试文件（按 import 关系）
const allTests = readdirSync(join(ROOT, 'test')).filter(f => f.endsWith('.test.ts'));
const testsFor = (srcRel) => {
  const base = srcRel.replace(/^src\//, '').replace(/\.ts$/, '');
  const hits = allTests.filter(t => readFileSync(join(ROOT, 'test', t), 'utf8').includes(`src/${base}.ts`));
  return hits.length ? hits.map(t => `test/${t}`) : allTests.map(t => `test/${t}`);
};

const rows = [];
for (const r of unasserted) {
  let src;
  try { src = readFileSync(join(ROOT, r.file), 'utf8'); } catch { continue; }
  const sym = symbolAt(src, r.line, findCol(src, r));
  const tests = testsFor(r.file);
  const hit = sym ? scanTests(tests, sym.name) : null;

  let verdict, why;
  if (!sym) {
    verdict = 'unknown-symbol';
    why = '变异点不属于任何具名声明（顶层表达式等），无法做名字匹配';
  } else if (hit.outside === 0 && hit.inside === 0) {
    verdict = 'no-reference';
    why = `测试里从未出现符号 \`${sym.name}\`——几乎肯定缺断言`;
  } else if (hit.inside === 0) {
    verdict = 'reference-no-assert';
    why = `\`${sym.name}\` 在测试里出现 ${hit.outside} 次但都不在断言内；`
      + '可能是真缺断言，也可能是被间接断言、静态分析追不到';
  } else {
    verdict = 'in-assert';
    why = `\`${sym.name}\` 在断言里出现 ${hit.inside} 次——已有断言，但未必约束了被改的那一面`;
  }

  rows.push({
    id: r.id, file: r.file, line: r.line,
    symbol: sym?.name ?? null, symbol_kind: sym?.kind ?? null,
    test_files: tests.length,
    occurrences: hit ? { outside_assert: hit.outside, inside_assert: hit.inside } : null,
    verdict, why,
  });
}

/** 变异点的列号：优先用生成器给的，否则在行内找第一个出现的 find。 */
function findCol(text, r) {
  if (Number.isInteger(r.col)) return r.col;
  const line = text.split('\n')[r.line - 1] ?? '';
  return Math.max(0, line.indexOf(r.find ?? ''));
}

const count = (v) => rows.filter(r => r.verdict === v).length;
const out = {
  schema: 'modou/assertion-analysis/v1',
  created_at: new Date().toISOString(),
  source_eval: evalPath,
  total: rows.length,
  // 关键：三个判定分别代表不同的可信度
  by_verdict: {
    'no-reference': count('no-reference'),
    'reference-no-assert': count('reference-no-assert'),
    'in-assert': count('in-assert'),
    'unknown-symbol': count('unknown-symbol'),
  },
  // 这个数字是本次的结论：static 名字匹配能定位多少
  actionable: count('no-reference') + count('reference-no-assert'),
  limitation: 'counts 只做名字匹配，不追数据流。`reference-no-assert` 里可能混有'
    + '"被间接断言"的情况（实测 skills.ts 的 active 分支就是），所以这个判定不确定。',
  results: rows,
};

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');
for (const r of rows) {
  process.stderr.write(`${r.verdict.padEnd(20)} ${r.id.padEnd(30)} ${r.symbol ? '`' + r.symbol + '`' : '(无符号)'}\n`);
}
process.stdout.write(JSON.stringify({ ...out, results: rows }, null, 2) + '\n');