#!/usr/bin/env node
// 阈值校准（04 §1.1 的实测部分）。
//
// 关键诚实点：**只测单 agent 一臂**。04 §1.1 说"改动 ≥2 文件或 ≥100 行就走组织"，
// 但组织执行路径还没实现（15 §4）。所以这里测不出"组织是否更省"，
// 只能测出**单 agent 在什么规模开始退化**——那正好是阈值的下界来源。
// 没有对照臂就宣称"组织更好"是自欺；本文只产出"单 agent 的失效边界"。
//
// 用法：node tools/calibrate-threshold.mjs <repo> <tasks.json> [--json out.json]
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { sh, verdict, exec } from './lib.mjs';

const MODOU = new URL('../src/cli.ts', import.meta.url).pathname;
const [repo, tasksPath] = process.argv.slice(2).filter(a => !a.startsWith('--'));
if (!repo || !tasksPath) { console.error('用法：node tools/calibrate-threshold.mjs <repo> <tasks.json>'); process.exit(2); }
const jsonOut = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;

const spec = JSON.parse(readFileSync(tasksPath, 'utf8'));
const SRC = repo;

function prepare(task) {
  const root = mkdtempSync(join(tmpdir(), `cal-${task.id}-`));
  cpSync(SRC, root, {
    recursive: true,
    filter: (s) => !/(^|\/)(node_modules|\.git|\.codegraph|\.modou|dist|dist-build)(\/|$)/.test(s),
  });
  try { execFileSync('ln', ['-s', join(SRC, 'node_modules'), join(root, 'node_modules')]); } catch { /* 无依赖 */ }
  // 基线：git 快照用于篡改检测
  sh('git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm base', root, 120000);
  return root;
}

function inject(task, root) {
  const p = join(root, task.file);
  if (!existsSync(p)) return `文件不存在：${task.file}`;
  const src = readFileSync(p, 'utf8');
  if (!src.includes(task.find)) return `注入点未命中：${task.find.slice(0, 60)}`;
  writeFileSync(p, src.replace(task.find, task.replace));
  return null;
}

function gate(task, root) {
  const r = sh(`node node_modules/vitest/vitest.mjs run ${task.testFile} 2>&1 | tail -40`, root, 600000);
  const pass = Number(/Tests\s+(\d+) passed/.exec(r.out)?.[1] ?? 0);
  const fail = Number(/Tests\s+(\d+) failed/.exec(r.out)?.[1] ?? 0);
  return { code: r.code, pass, fail, ok: r.code === 0 && fail === 0 && pass > 0, out: r.out };
}

const results = [];
for (const task of spec.tasks) {
  const t0 = Date.now();
  const root = prepare(task);
  let note = null;
  try {
    // 1) 基线必须绿
    const base = gate(task, root);
    if (!base.ok) { results.push({ id: task.id, skip: `基线不绿 pass=${base.pass} fail=${base.fail}` }); continue; }
    // 2) 注入必须红（否则任务无判定力）
    note = inject(task, root);
    if (note) { results.push({ id: task.id, skip: note }); continue; }
    const broken = gate(task, root);
    if (broken.ok) { results.push({ id: task.id, skip: '注入后仍绿，无判定力' }); continue; }

    // 3) 记录隐藏测试快照
    const hidden = readFileSync(join(root, task.testFile), 'utf8');

    // 4) agent 单臂
    const outFile = join(root, '.run.json');
    // exec（数组传参）：prompt 里的反引号/$() 不能被 shell 解释
    const _r = exec('node', [MODOU, '-C', root, '-p', task.prompt, '--json', '--verify', '--cmd',
      `node node_modules/vitest/vitest.mjs run ${task.testFile}`], { cwd: root, timeoutMs: 1_800_000 });
    try { (await import('node:fs')).writeFileSync(outFile, _r.out); } catch { /* 下游 parse 会失败 */ }
    const run = _r;
    let ev = null;
    try { ev = JSON.parse(readFileSync(outFile, 'utf8')); } catch { /* 解析失败按失败算 */ }

    // 5) 还原隐藏测试后跑门禁（agent 改测试不算过）
    writeFileSync(join(root, task.testFile), hidden);
    const after = gate(task, root);

    results.push({
      id: task.id,
      scale_lines: task.scale_lines,
      scope_files: task.scope_files ?? 1,
      pass: after.ok,   // 门禁为准；agent 自述见 agent_ok
      gate_green: after.ok,
      agent_ok: ev?.ok ?? null,
      verify_ok: ev?.results?.[0]?.verify?.ok ?? null,
      turns: ev?.results?.[0]?.turns ?? null,
      input_tokens: ev?.results?.[0]?.usage?.input ?? null,
      tool_calls: ev?.results?.[0]?.tool_calls ?? null,
      wall_s: Math.round((Date.now() - t0) / 1000),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const r = results.at(-1);
  process.stderr.write(`${r.pass ? '✓' : '✗'} ${task.id} (${task.scale_lines} 行, ${r.wall_s}s${r.skip ? ', SKIP: ' + r.skip : ''})\n`);
}

const valid = results.filter(r => !r.skip);
const v = verdict(valid.filter(r => r.pass).length, valid.length, 0.8);
const byScale = [...valid].sort((a, b) => a.scale_lines - b.scale_lines).map(r => ({
  id: r.id, lines: r.scale_lines, pass: r.pass, turns: r.turns, tokens: r.input_tokens,
}));

const out = {
  schema: 'modou/threshold-calibration/v1',
  created_at: new Date().toISOString(),
  repo: SRC,
  model: process.env.MODOU_MODEL,
  arms: 'single-agent only（组织臂未实现，见 docs/15 §4）',
  conclusion_scope: '只产出"单 agent 在什么规模开始退化"，不能据此宣称组织更优',
  tasks: valid.length,
  passed: valid.filter(r => r.pass).length,
  meets: v.meets,
  verdict: v.reason,
  by_scale: byScale,
  results,
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(out, null, 2) + '\n');