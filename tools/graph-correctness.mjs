#!/usr/bin/env node
// 图正确性：把 codegraph 的「调用/引用边」与 TypeScript 语言服务的真值对比。
//
// 为什么必须用 tsc 而不是"我们自己再算一遍"：用自己的图给自己的图打分不算证明（07 §5）。
// tsc 是独立实现，它给出的 definition/references 是编译器级别的真值。
//
// 口径（必须写清，否则数字不可比）：
//   · 只比「函数/方法符号」的引用关系，不比类型/变量
//   · 符号抽样：从图里按名字去重后取 N 个（默认 50），避免大文件占满样本
//   · 真值集合 = tsc 的 findReferences 命中的**文件**集合（去重）
//   · 图集合    = codegraph 的 incoming edges(calls/references/imports) 命中的**文件**集合（去重）
//   · precision = |图∩真值| / |图|；recall = |图∩真值| / |真值|
//
// 为什么按文件而不是按行（踩过的坑，23 §3）：
//   codegraph 的 calls 边 line 是**调用点**，tsc 的 findReferences 报的是**引用位置**，
//   在 .tsx 里两者能差几千行（实测 VirtualList：图报 2293/10332，tsc 报声明附近）。
//   按行比对会把口径差异误判成"图不准"：n=100 时 precision 0.807/recall 0.677，
//   而失败样本清一色是 React 组件——那是测量错，不是图错。
//   按文件比对回答的是"图有没有漏掉调用方文件"，这正是检索要用到的信息。
//
// 用法：node tools/graph-correctness.mjs <repo> [--sample 50] [--json out.json]
import { writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { verdict } from './lib.mjs';
import { join } from 'node:path';

// 必须 resolve 成绝对路径：传 "." 时，后面 join(repo,'node_modules','typescript') 会变成
// "node_modules/typescript"，动态 import 会当成裸包名解析并报 ERR_MODULE_NOT_FOUND。
const repo = resolvePath(process.argv[2] ?? '.');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? Number(process.argv[i + 1]) : d; };
const SAMPLE = arg('--sample', 50);
const jsonOut = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;
if (!repo) { console.error('用法：node tools/graph-correctness.mjs <repo> [--sample N]'); process.exit(2); }

// 1) 打开 codegraph
const cgMod = await import('@colbymchenry/codegraph');
const CodeGraph = cgMod.CodeGraph ?? cgMod.default?.CodeGraph;
if (!CodeGraph.isInitialized(repo)) { console.error('仓库未建图，先跑 modou index'); process.exit(2); }
const g = await CodeGraph.open(repo);

// 2) 起 tsc 语言服务
const ts = (await import(join(repo, 'node_modules', 'typescript', 'lib', 'typescript.js'))).default
  ?? (await import(join(repo, 'node_modules', 'typescript', 'lib', 'typescript.js')));
const tsconfigPath = ts.findConfigFile(repo, ts.sys.fileExists, 'tsconfig.json');
if (!tsconfigPath) { console.error('找不到 tsconfig.json，无法取真值'); process.exit(2); }
const cfg = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, repo);
const files = parsed.fileNames.filter(f => /\.(ts|tsx)$/.test(f) && !f.includes('node_modules'));
console.log(`tsc 加载 ${files.length} 个文件做真值`);

const host = {
  getScriptFileNames: () => files,
  getScriptVersion: () => '1',
  getScriptSnapshot: (f) => {
    const text = ts.sys.readFile(f);
    return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
  },
  getCurrentDirectory: () => repo,
  getCompilationSettings: () => parsed.options,
  getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
  fileExists: ts.sys.fileExists,
  readFile: ts.sys.readFile,
  readDirectory: ts.sys.readDirectory,
  directoryExists: ts.sys.directoryExists,
  getDirectories: ts.sys.getDirectories,
};
const service = ts.createLanguageService(host);

// 3) 抽样：图里的函数/方法符号，按名字去重
const kinds = ['function', 'method'];
const all = [];
for (const k of kinds) all.push(...g.getNodesByKind(k).filter(n => n.filePath && !n.filePath.includes('node_modules')));
const byName = new Map();
for (const n of all) if (!byName.has(n.name)) byName.set(n.name, n);
// 只在 tsc 真正加载的文件里抽样。
// 踩过的坑：初版从全图抽样，结果 50 个里 34 个位于 packages/napi-cj/（不在 tsconfig include 内），
// tsc 取不到它们 → skip；而 tp 仍算 38，precision/recall 显示 1.0。
// 那 1.0 是分母太小的假象，不是真的准确。必须保证"图样本"和"真值样本"是同一批文件。
const tscFiles = new Set(files.map(f => ts.sys.resolvePath(f)));
const inTsc = [...byName.values()].filter(n => tscFiles.has(ts.sys.resolvePath(join(repo, n.filePath))));
// 按文件均匀分布取样，避免全落在同一个大文件
const byFile = new Map();
for (const n of inTsc) { const a = byFile.get(n.filePath) ?? []; a.push(n); byFile.set(n.filePath, a); }
const picked = [];
let mi = 0;
while (picked.length < SAMPLE && mi < 1000) {
  let added = false;
  for (const arr of byFile.values()) {
    if (picked.length >= SAMPLE) break;
    if (arr[mi]) { picked.push(arr[mi]); added = true; }
  }
  if (!added) break;
  mi++;
}
const sampled = picked;
console.log(`tsc 覆盖范围内的去重符号 ${inTsc.length} 个，跨 ${byFile.size} 个文件，抽样 ${sampled.length}`);
console.log(`图里函数/方法 ${all.length} 个（去重 ${byName.size}），抽样 ${sampled.length}`);

const near = (a, b) => Math.abs(a - b) <= 2;
let tp = 0, fp = 0, fn = 0, skipped = 0;
const rows = [];

for (const n of sampled) {
  const abs = join(repo, n.filePath);
  const sf = service.getProgram()?.getSourceFile(abs);
  if (!sf) { skipped++; continue; }
  // 找到该符号在文件里的声明位置（按名字 + 起始行）
  let found = null;
  const visit = (node) => {
    if (found) return;
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name?.getText(sf) === n.name) {
      const pos = sf.getLineAndCharacterOfPosition(node.name.getStart(sf));
      if (near(pos.line + 1, n.startLine)) found = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) { skipped++; continue; }

  // 真值：tsc 的 findReferences 命中的文件集合
  const refs = service.findReferences(abs, found.name.getStart(sf)) ?? [];
  const truthFiles = new Set();
  for (const r of refs) {
    for (const ref of r.references) {
      const f = ts.sys.resolvePath(ref.fileName);
      // 排除声明自身所在文件（图不计自引用）
      if (f !== ts.sys.resolvePath(abs)) truthFiles.add(f);
    }
  }

  // 图：incoming edges 的源节点所在文件
  const inc = g.getIncomingEdgesTo([n.id], ['calls', 'references', 'imports', 'instantiates']);
  const graphFiles = new Set();
  for (const e of inc) {
    const src = g.getNode(e.source);
    if (src) {
      const f = ts.sys.resolvePath(join(repo, src.filePath));
      if (f !== ts.sys.resolvePath(abs)) graphFiles.add(f);
    }
  }

  const matched = [...graphFiles].filter(f => truthFiles.has(f)).length;
  tp += matched;
  fp += graphFiles.size - matched;
  fn += truthFiles.size - matched;
  rows.push({ name: n.name, file: n.filePath, graph: graphFiles.size, truth: truthFiles.size, matched });
}

const precision = tp + fp ? tp / (tp + fp) : null;
const recall = tp + fn ? tp / (tp + fn) : null;
const out = {
  schema: 'modou/graph-correctness/v1',
  created_at: new Date().toISOString(),
  repo,
  method: 'codegraph incoming edges vs TypeScript language service findReferences（±2 行容差）',
  sample_requested: SAMPLE,
  sample_used: sampled.length,
  skipped,
  tp, fp, fn,
  precision: precision === null ? null : +precision.toFixed(3),
  recall: recall === null ? null : +recall.toFixed(3),
  targets: { precision: 0.95, recall: 0.85 },
  // 达标判定走统一 verdict()：两个指标都过才算过；样本为空时永远不判通过（防空真）。
  meets: verdict(precision !== null && precision >= 0.95 ? 1 : 0, 1, 1).meets
      && verdict(recall !== null && recall >= 0.85 ? 1 : 0, 1, 1).meets,
  verdict: [precision === null ? 'NO_PRECISION_SAMPLE' : precision >= 0.95 ? 'PRECISION_OK' : 'PRECISION_LOW',
            recall === null ? 'NO_RECALL_SAMPLE' : recall >= 0.85 ? 'RECALL_OK' : 'RECALL_LOW'].join('+'),
  per_symbol: rows,
};
console.log(JSON.stringify({ ...out, per_symbol: undefined }, null, 2));
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(out, null, 2) + '\n');
g.close();
// 不达标必须退出非 0——否则 CI 里这条命令永远绿，等于把门槛当装饰品。
// 这是 CLAUDE.md 原则 8「检查本身也要验证它能失败」的直接要求。
if (!out.meets) process.exit(1);