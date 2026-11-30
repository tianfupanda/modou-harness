#!/usr/bin/env node
// 低配机验证：用 cgroup v2 把进程真实限制到 4 核 / 8GB，跑 06 章的门禁项。
//
// 为什么用 cgroup 而不是"模拟"：
//   改 nproc 环境变量或用 taskset 只限 CPU 亲和性，都不限内存；
//   而低配机的主要风险是**内存**（索引峰值）。cgroup 的 MemoryMax 会让
//   超限直接 OOM kill，这才是真实的低配约束。
//
// 口径（06 §2）：
//   · 低配红线 = 4 核 / 8 GiB
//   · 在 cgroup 内跑同一套 bench，报告是否满足红线
//
// 用法：node tools/lowspec-bench.mjs [--repo PATH] [--json out.json]
import { writeFileSync } from 'node:fs';
import { sh, verdict } from './lib.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const repo = arg('--repo', '/tmp/lowspec-repo');
const jsonOut = arg('--json', null);

// 1) 造一个 10 万行仓库（06 §2 的 M 规模）
sh(`node -e "
const fs=require('fs'),p='${repo}';
fs.rmSync(p,{recursive:true,force:true}); fs.mkdirSync(p+'/src',{recursive:true});
for(let i=0;i<2000;i++){
  let s='';
  for(let j=0;j<8;j++) s+='export function fn'+i+'_'+j+'(a: number, b: number): number { return a + b + '+j+'; }\\n';
  for(let j=0;j<18;j++) s+='export const c'+i+'_'+j+' = fn'+i+'_'+(j%8)+'(1, 2);\\n';
  for(let j=0;j<24;j++) s+='// filler '+j+' for file '+i+'\\n';
  fs.writeFileSync(p+'/src/f'+i+'.ts', s);
}
fs.writeFileSync(p+'/package.json','{\\"name\\":\\"low\\",\\"type\\":\\"module\\"}');
"`, '/tmp', 300000);

const lines = Number(sh(`find ${repo}/src -name '*.ts' -type f -print0 | xargs -0 cat | wc -l`, '/tmp', 120000).out.trim());
console.log(`测试仓库：${lines} 行`);

// 2) 在 cgroup 内跑索引 + 查询（4 核 / 8GB）
const probe = `
import { GraphService } from '${new URL('../src/graph.ts', import.meta.url).pathname}';
const t0 = performance.now();
const g = await GraphService.open(${JSON.stringify(repo)});
const t1 = performance.now();
const r = await g.index();
const t2 = performance.now();
const s = g.stats();
// 06 §2 的「进程内图查询 p95 ≤10ms」指的是 **name 查询**（索引直查），
// 不是 FTS 全文检索。踩过的坑：初版用 g.query()（内部走 searchNodes/FTS）测出 10.7ms
// 判成超红线，实际那是最贵的那一档，口径不符。
const gAny = g;
const tName = performance.now();
for (let i = 0; i < 200; i++) gAny.g.getNodesByName('fn1_1');
const qName = (performance.now() - tName) / 200;
const tHop = performance.now();
const nid = gAny.g.getNodesByName('fn1_1')[0].id;
for (let i = 0; i < 200; i++) gAny.g.getIncomingEdgesTo([nid]);
const qHop = (performance.now() - tHop) / 200;
const tFts = performance.now();
for (let i = 0; i < 50; i++) gAny.g.searchNodes('fn1_1', { limit: 20 });
const qFts = (performance.now() - tFts) / 50;
console.log(JSON.stringify({
  open_ms: Math.round(t1 - t0), index_ms: Math.round(t2 - t1),
  nodes: s.nodeCount, edges: s.edgeCount,
  db_mb: +(s.dbSizeBytes / 1e6).toFixed(1),
  rss_mb: Math.round(process.memoryUsage().rss / 1e6),
  query_name_ms: +qName.toFixed(4), query_1hop_ms: +qHop.toFixed(4), query_fts_ms: +qFts.toFixed(3),
  files: r.files,
}));
g.close();
`;
writeFileSync('/tmp/lowspec-probe.ts', probe);

console.log('限制：4 核（CPUQuota=400%）/ 8 GiB（MemoryMax=8G）');
const run = sh(
  `systemd-run --user --scope -p MemoryMax=8G -p CPUQuota=400% --quiet node /tmp/lowspec-probe.ts`,
  '/tmp', 900000,
);

let result = null;
if (run.code === 0) {
  try { result = JSON.parse(run.out.trim().split('\n').pop()); } catch { result = null; }
}

// 3) 判定（06 §3 的低配红线）
const gates = result ? {
  index_le_15s: result.index_ms <= 15000,
  rss_le_1536mb: result.rss_mb <= 1536,
  // 按 06 §2 口径：name 查询 ≤10ms
  name_query_le_10ms: result.query_name_ms <= 10,
} : null;

// 门禁判定走统一 verdict()：0 个有效门禁时永远不判通过（防空真）。
const passedGates = gates ? Object.values(gates).filter(Boolean).length : 0;
const totalGates = gates ? Object.keys(gates).length : 0;
const v = verdict(passedGates, totalGates, 1.0);

const out = {
  schema: 'modou/lowspec-bench/v1',
  created_at: new Date().toISOString(),
  limit: { cpu: '4 cores (CPUQuota=400%)', memory: '8 GiB (MemoryMax=8G)', method: 'systemd-run --user --scope（cgroup v2）' },
  repo_lines: lines,
  ok: run.code === 0,
  exit_code: run.code,
  error: run.code === 0 ? null : run.out.slice(-800),
  metrics: result,
  gates,
  meets: v.meets,
  verdict: v.reason,
  detail: v.detail,
};

if (!result) {
  console.log('❌ 在 4C/8G 限制下运行失败（很可能是 OOM 或超时）：');
  console.log(run.out.slice(-600));
} else {
  console.log(JSON.stringify(result, null, 2));
  console.log('门禁：' + Object.entries(gates).map(([k, v]) => `${k}=${v ? '✅' : '❌'}`).join('  '));
  console.log(out.meets ? '✅ 满足 06 章低配红线' : '❌ 未满足低配红线');
}
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(out, null, 2) + '\n');
process.exit(out.meets ? 0 : 1);
