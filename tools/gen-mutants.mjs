#!/usr/bin/env node
// 自动变异生成器：用 TypeScript AST 在源码上找可变异点，**随机采样**。
//
// 为什么不用正则：正则会把注释里的字、字符串里的字也改掉，
// 那些"变异"要么不编译、要么改了语义之外的东西，测出来的是噪声。
// AST 只认真实语法节点。
//
// 为什么不用手工清单：手工挑的点有选择偏差。我会本能地挑"一眼能看出属于哪类"
// 的点，于是实验测的是"我能分类的点"，不是"真实的点"。
//
// 产出的是**候选**，判别力仍由 blind-eval 实测（注入后测试红不红），
// 这里绝不声称哪个有/没有判别力——那正是本次要测的东西。
//
// 用法：node tools/gen-mutants.mjs [--count 40] [--seed 42] [--json out.json]
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const arg = (n, d) => {
  const i = process.argv.indexOf(n);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d;
};
const COUNT = Number(arg('--count', 40));
const SEED = Number(arg('--seed', 42));
const JSON_OUT = arg('--json', null);

/** 确定性伪随机（mulberry32）：同一个 seed 必须产出同一批变异，否则实验不可复跑。 */
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(SEED);

/**
 * 变异算子。每个算子只换语法节点上的**一个** token，
 * 且保证语义真的变了（a+b → b+a 这种等价变换不算）。
 *
 * `text` 是替换后的完整文本，由调用方按节点范围切片写回。
 */
const OPERATORS = [
  // 比较运算：最容易制造"肯定是 bug"的语义变化
  { name: 'cmp', kinds: [ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken,
      ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken,
      ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken],
    map: {
      '<': '<=', '>': '>=', '<=': '<', '>=': '>',
      '===': '!==', '!==': '===', '==': '!=', '!=': '==',
    } },
  // 算术：+/- 与 *// 互换
  { name: 'arith', kinds: [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken,
      ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken],
    map: { '+': '-', '-': '+', '*': '/', '/': '*' } },
  // 布尔运算
  { name: 'bool', kinds: [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken],
    map: { '&&': '||', '||': '&&' } },
  // 否定：只在 if/while 条件里换，避免把 `!x` 换成 `x` 之后类型不兼容
  { name: 'not', kinds: [ts.SyntaxKind.ExclamationToken], map: { '!': '' },
    onlyIn: ['IfStatement', 'WhileStatement', 'ConditionalExpression'] },
  // 数值字面量：只在 0/1/2 之类小整数上动，改大数容易变成无意义溢出
  { name: 'num', kinds: [], literals: true },
];

function isTestPath(p) { return /\.(test|spec)\.[cm]?[jt]sx?$/.test(p) || /(^|\/)(test|tests|__tests__|spec)\//.test(p); }

/** 收集一个文件里所有可变异点。 */
function collectPoints(file, relPath) {
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const points = [];
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  // 类型上下文里的变异**不改变运行时行为**（类型在编译时擦除），
  // 所以那不是"缺断言"，是"变异无效"——混进样本会污染结论。
  // 实测：types.ts:15 `export type ExitCode = 0|1|2|3|4|5` 改了数字，
  // 运行时毫无变化，却被算成 unasserted。
  const isTypeContext = (node) => {
    for (let p = node.parent; p; p = p.parent) {
      if (ts.isTypeNode(p) || ts.isTypeAliasDeclaration(p) || ts.isInterfaceDeclaration(p)) return true;
      // 到了语句/声明层就说明不在类型里
      if (ts.isStatement(p) || ts.isSourceFile(p)) return false;
    }
    return false;
  };

  // 危险变异：动循环的迭代变量或 `arr.length` 会让循环不终止。
  // 实测代价：`let j = i + 1` 改成 `i - 1` 后测试挂死，一次实验 11 分钟只跑完 1 个样本。
  // 事后靠超时兜底也行，但那要多花 3 分钟/次；生成时排除更省。
  const inLoopControl = (node) => {
    for (let p = node.parent; p; p = p.parent) {
      if (ts.isForStatement(p) || ts.isForOfStatement(p) || ts.isForInStatement(p) || ts.isWhileStatement(p)) {
        // 在这个循环的"迭代条件/更新"或循环体里，且操作数是 .length / 下标变量
        const txt = node.getText(sf);
        if (/\.length$/.test(txt) || /^[a-zA-Z_$][\w$]*$/.test(txt)) return true;
      }
      if (ts.isFunctionLike(p)) return false;   // 出了所在的函数就不再算
    }
    return false;
  };

  const walk = (node) => {
    if (isTypeContext(node)) return;   // 类型上下文整棵子树都不取
    if (inLoopControl(node)) return;   // 循环控制相关，可能造成死循环
    // 跳过注释与字符串内部（AST 本来就不会把它们的字当成 token，这里只防字面量误伤）
    for (const op of OPERATORS) {
      if (op.literals) {
        if (ts.isNumericLiteral(node)) {
          const v = node.text;
          // 只动小整数：0/1/2 这类，替换成相邻值
          if (!/^\d$/.test(v)) return;
          const nv = String((Number(v) + 1) % 3);
          if (nv === v) return;
          const st = node.getStart();
          const lc = sf.getLineAndCharacterOfPosition(st);
          points.push({
            file: relPath, op: op.name, line: lc.line + 1, col: lc.character,
            find: node.getText(), replace: nv,
            start: node.getStart(), end: node.getEnd(),
          });
        }
        continue;
      }
      if (!op.kinds.includes(node.kind)) continue;
      // onlyIn 限制：只在这些父节点下取
      if (op.onlyIn) {
        const p = node.parent;
        if (!p || !op.onlyIn.includes(ts.SyntaxKind[p.kind])) continue;
      }
      const tok = node.getText(sf);
      const rep = op.map[tok];
      if (rep === undefined || rep === tok) continue;
      // `!` 变空可能造成非布尔上下文，只在父级是条件时取（上面已限）
      const st = node.getStart();
      const lc = sf.getLineAndCharacterOfPosition(st);
      points.push({
        file: relPath, op: op.name, line: lc.line + 1, col: lc.character,
        find: tok, replace: rep,
        start: node.getStart(), end: node.getEnd(),
      });
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return points;
}

// ── 主流程 ──────────────────────────────────────────────
const srcFiles = readdirSync(join(ROOT, 'src'))
  .filter(f => f.endsWith('.ts') && !isTestPath(f))
  .map(f => join('src', f));

const all = [];
for (const rel of srcFiles) {
  try { all.push(...collectPoints(join(ROOT, rel), rel)); }
  catch { /* 单文件解析失败不影响其他 */ }
}

// 随机采样（种子固定 → 可复现）
const shuffled = [...all];
for (let i = shuffled.length - 1; i > 0; i--) {
  const j = Math.floor(rand() * (i + 1));
  [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
}
// 每个文件最多取 3 个，避免某个大文件占满样本
const perFile = new Map();
const picked = [];
for (const p of shuffled) {
  if (picked.length >= COUNT) break;
  const n = perFile.get(p.file) ?? 0;
  if (n >= 3) continue;
  perFile.set(p.file, n + 1);
  picked.push(p);
}

const out = {
  schema: 'modou/mutants-generated/v1',
  created_at: new Date().toISOString(),
  seed: SEED,
  count_requested: COUNT,
  count_generated: picked.length,
  pool_size: all.length,
  files_scanned: srcFiles.length,
  // 采样偏差说明：必须写出来，否则读者会以为这是"全部变异点"
  sampling: '按文件上限 3 个的随机采样（种子固定）。不是均匀全采样，大文件被有意压制。',
  mutants: picked.map((p, i) => ({
    id: `gen-${p.op}-${p.file.replace(/^src\//, '').replace(/\.ts$/, '')}-L${p.line}-${i}`,
    file: p.file, op: p.op, line: p.line, col: p.col,
    find: p.find, replace: p.replace,
  })),
};

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');
process.stderr.write(`从 ${all.length} 个候选点（${srcFiles.length} 文件）随机取 ${picked.length} 个，seed=${SEED}\n`);
const byOp = {};
for (const m of out.mutants) byOp[m.op] = (byOp[m.op] ?? 0) + 1;
process.stderr.write(`算子分布：${JSON.stringify(byOp)}\n`);
process.stdout.write(JSON.stringify({ ...out, mutants: out.mutants.slice(0, 5) }, null, 2) + '\n');