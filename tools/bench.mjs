#!/usr/bin/env node
// 性能基准（06 章 §8）：把 docs/13 §6 的数字变成可复跑的命令。
// 用法：node tools/bench.mjs [repo]   （不给 repo 则自建合成仓库）
import { execFileSync } from 'node:child_process';
import { sh } from './lib.mjs';
import { mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// 启动测速必须用 .mjs 快速入口：06 §3.1 的口径是 `modou --version`，
// 而 bin/modou.mjs 才是用户实际调用的入口（24–26ms）。
// 用 src/cli.ts 会测出 65–98ms，那是类型剥离成本，不是产品启动时间。
const CLI = new URL('../bin/modou.mjs', import.meta.url).pathname;
// 索引/查询仍需真实 CLI（要 .ts 的能力）
const TS_CLI = new URL('../src/cli.ts', import.meta.url).pathname;
const GEN = '/tmp/modou-bench-repo';

function synthRepo(files = 2000, linesPer = 50) {
  rmSync(GEN, { recursive: true, force: true });
  mkdirSync(join(GEN, 'src'), { recursive: true });
  for (let i = 0; i < files; i++) {
    let s = '';
    for (let j = 0; j < linesPer / 5; j++) {
      s += `export function fn${i}_${j}(a: number, b: number): number { return a + b + ${j}; }\n`;
      s += `export const c${i}_${j} = fn${i}_${j}(1, 2);\n`;
      s += `// filler ${j} of file ${i}\n`;
      s += `export function g${i}_${j}(x: number): number { return x * ${j + 1}; }\n`;
      s += `\n`;
    }
    writeFileSync(join(GEN, 'src', `f${i}.ts`), s);
  }
  writeFileSync(join(GEN, 'package.json'), '{"name":"bench","type":"module"}\n');
  return GEN;
}

function srcBytes(repo) {
  // 走 sh：管道任一环失败都会体现为 code≠0，此时返回 null 而不是 0——
  // 返回 0 会让体积比变成 Infinity/NaN，静默产出错误基准（这正是 pipefail 事故的另一面）。
  const r = sh(`find ${repo} \\( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.jsx' \\) -type f -print0 | du -cb --files0-from=- | tail -1 | cut -f1`);
  if (r.code !== 0) return null;
  const n = Number(r.out.trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

function startup(n = 9) {
  const runs = [];
  for (let i = 0; i < n; i++) {
    const s = process.hrtime.bigint();
    execFileSync('node', [CLI, '--version'], { stdio: 'pipe' });
    runs.push(Number(process.hrtime.bigint() - s) / 1e6);
  }
  runs.sort((a, b) => a - b);
  return { p50: Math.round(runs[Math.floor(n / 2)]), max: Math.round(runs[n - 1]), n };
}

async function main() {
  const repo = process.argv[2] || synthRepo();
  const files = readdirSync(join(repo, 'src')).length;

  const t0 = performance.now();
  const idxRun = sh(`node ${TS_CLI} index -C ${repo}`);
  if (idxRun.code !== 0) throw new Error(`索引失败：${idxRun.out.slice(-400)}`);
  const idx = idxRun.out;
  const indexMs = Math.round(performance.now() - t0);

  // 进程内测量：在子进程里跑，才能拿到峰值 RSS 且不污染本进程
  const probe = `
    import { GraphService } from '${new URL('../src/graph.ts', import.meta.url).pathname}';
    const g = await GraphService.open('${repo}');
    const t = performance.now();
    for (let i = 0; i < 200; i++) g.query('fn1_1');
    const q = (performance.now() - t) / 200;
    const t2 = performance.now();
    for (let i = 0; i < 50; i++) g.callers('fn1_1');
    const c = (performance.now() - t2) / 50;
    console.log(JSON.stringify({ query_ms: +q.toFixed(4), callers_ms: +c.toFixed(3) }));
    g.close();
  `;
  writeFileSync('/tmp/modou-bench-probe.ts', probe);
  const probeRun = sh(`node /tmp/modou-bench-probe.ts`);
  if (probeRun.code !== 0) throw new Error(`进程内探针失败：${probeRun.out.slice(-400)}`);
  const inproc = JSON.parse(probeRun.out.trim());
  // 峰值 RSS：子进程内 20ms 轮询 process.memoryUsage().rss（口径：索引全程采样最大值）
  const rssProbe = `
    import { GraphService } from '${new URL('../src/graph.ts', import.meta.url).pathname}';
    const g = await GraphService.open('${repo}');
    let peak = 0;
    const t = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
    await g.index();              // 已索引时是空跑；未索引时才真正索引
    clearInterval(t);
    peak = Math.max(peak, process.memoryUsage().rss);
    console.log(Math.round(peak / 1e6));
    g.close();
  `;
  writeFileSync('/tmp/modou-bench-rss.ts', rssProbe);
  const freshRepo = synthRepo();
  const rssRun = sh(`node /tmp/modou-bench-rss.ts`);
  const peakRssMb = rssRun.code === 0 ? Number(rssRun.out.trim()) || null : null;

  const sb = srcBytes(repo);
  const dbLine = /库 ([\d.]+)MB/.exec(idx)?.[1];
  const dbMb = dbLine ? Number(dbLine) : null;
  const linesRun = sh(`find ${repo}/src \\( -name '*.ts' \\) -type f -print0 | xargs -0 cat | wc -l`);
  const lines = linesRun.code === 0 ? Number(linesRun.out.trim()) || null : null;

  const out = {
    schema: 'modou/bench/v1',
    created_at: new Date().toISOString(),
    node: process.version,
    repo,
    files,
    lines,
    src_bytes: sb,
    startup: startup(),
    index_ms: indexMs,
    index_peak_rss_mb: peakRssMb,
    index_db_mb: dbMb,
    index_db_ratio: dbMb ? +(dbMb * 1e6 / sb).toFixed(2) : null,
    inproc,
  };
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}

await main();