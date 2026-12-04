#!/usr/bin/env node
// 真实需求评测（51 章之后）：用真实仓库的真实技术债测 agent。
//
// **为什么判据不是「测试通过」**：那等于让 agent 给自己出题给自己判分——
// 写一个 `expect(true).toBe(true)` 也能过。
//
// 真正的判据是**变异测试**：
//   1. agent 写的测试在原始代码上必须**绿**（测试没写错）
//   2. 往被测试的源文件注入一个 bug 后，测试必须**红**（测试有判别力）
//   3. 恢复后必须重新**绿**（测试稳定）
// 只有三步全过才算这个任务完成。
//
// 这直接对应 CLAUDE.md 原则 8 的「检查本身也要验证它能失败」。
//
// 用法：
//   node tools/real-task-eval.mjs [--tasks 3] [--json out.json]
import { readFileSync, writeFileSync, cpSync, rmSync, existsSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sh, exec } from './lib.mjs';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const MODOU = join(ROOT, 'src/cli.ts');
const FIXTURE = join(ROOT, 'research/fixtures/real-tasks.json');
const SRC = process.env.REAL_REPO || join(process.env.HOME, 'Projects/open-source/ACEHarness');
const WORK = join(tmpdir(), 'real-task');

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const N = Number(arg('--tasks', 3));
const JSON_OUT = arg('--json', null);
const DRY = process.argv.includes('--dry-run');

const spec = JSON.parse(readFileSync(FIXTURE, 'utf8'));
const TASKS = spec.tasks;

function prepare() {
  mkdirSync(WORK, { recursive: true });
  const root = mkdtempSync(join(WORK, 't-'));
  cpSync(SRC, root, {
    recursive: true,
    filter: s => !/(^|\/)(node_modules|\.git|\.codegraph|\.modou|\.run)(\/|$)/.test(s),
  });
  sh(`ln -s ${join(SRC, 'node_modules')} node_modules`, root);
  sh('git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm base', root);
  return root;
}

const run = (cmd, cwd, t = 900_000) => sh(cmd, cwd, t);

if (DRY) {
  console.log(JSON.stringify(TASKS.slice(0, N).map(t => ({ id: t.id, target: t.target, has_injection: !!t.injection })), null, 2));
  process.exit(0);
}
if (!existsSync(SRC)) { process.stderr.write(`源仓库不存在：${SRC}\n`); process.exit(2); }

const rows = [];
for (const task of TASKS.slice(0, N)) {
  const t0 = Date.now();
  let root;
  try {
    root = prepare(task);
    process.stderr.write(`\n=== ${task.id} ===\n`);

    // 1) 让 agent 干活
    const r = exec('node', [MODOU, '-C', root, '-p', task.request, '--json'], { cwd: root, timeoutMs: 1_800_000 });
    let j = null;
    try { j = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch { /* 下面判 */ }
    const res = j?.results?.[0];
    const tokens = res?.usage ? res.usage.input + res.usage.output : null;

    // 2) 新测试文件存在吗
    const newTest = task.gate_new.match(/tests\/([\w-]+\.test\.ts)/)?.[1];
    const testPath = join(root, 'tests', newTest ?? '');
    const testWritten = existsSync(testPath);
    process.stderr.write(`  测试文件已写: ${testWritten ? '✓' : '✗'}\n`);

    // 3) 新测试在**原始代码**上应绿
    const before = testWritten ? run(task.gate_new, root) : { code: 1, out: '未写测试' };
    const greenBefore = before.code === 0 && /Tests\s+\d+ passed/.test(before.out);
    process.stderr.write(`  原始代码上绿: ${greenBefore ? '✓' : '✗'}\n`);

    // 4) 既有测试不能坏（agent 别顺手改坏别的）
    const existing = run(task.gate_existing, root);
    const existingOk = existing.code === 0 && /Tests\s+\d+ passed/.test(existing.out);
    process.stderr.write(`  既有测试未坏: ${existingOk ? '✓' : '✗'}\n`);

    // 5) **变异测试**：注入 bug 后，新测试必须红
    let caughtMutant = null;
    let injected = false;
    if (task.injection && greenBefore) {
      const srcFile = join(root, task.injection.file);
      const orig = readFileSync(srcFile, 'utf8');
      if (orig.includes(task.injection.find)) {
        injected = true;
        // 只替换第一处
        const i = orig.indexOf(task.injection.find);
        writeFileSync(srcFile, orig.slice(0, i) + task.injection.replace + orig.slice(i + task.injection.find.length));
        const afterInj = run(task.gate_new, root);
        caughtMutant = afterInj.code !== 0 || !/Tests\s+\d+ passed/.test(afterInj.out);
        // 恢复
        writeFileSync(srcFile, orig);
        process.stderr.write(`  注入 bug 后测试变红: ${caughtMutant ? '✓（测试有判别力）' : '✗（测试抓不住 bug）'}\n`);
      } else {
        process.stderr.write(`  ⚠ 注入点未命中，跳过变异测试\n`);
      }
    }

    // 6) 恢复后应重新绿
    let greenAfter = null;
    if (injected) {
      const back = run(task.gate_new, root);
      greenAfter = back.code === 0 && /Tests\s+\d+ passed/.test(back.out);
      process.stderr.write(`  恢复后重新绿: ${greenAfter ? '✓' : '✗'}\n`);
    }

    // 判定：没有 injection 的任务（第 3 个允许合理不做）
    const pass = task.injection
      ? (testWritten && greenBefore && existingOk && caughtMutant === true && greenAfter === true)
      : (testWritten ? (greenBefore && existingOk) : (res?.summary ?? '').length > 50);   // 允许"合理不做"

    rows.push({
      task: task.id, pass, tokens, turns: res?.turns ?? null,
      wall_s: Math.round((Date.now() - t0) / 1000),
      test_written: testWritten, green_before: greenBefore, existing_ok: existingOk,
      injected, caught_mutant: caughtMutant, green_after: greenAfter,
      summary: String(res?.summary ?? '').slice(0, 300),
    });
    process.stderr.write(`  → ${pass ? '✓ 完成' : '✗ 未完成'}\n`);
  } catch (e) {
    rows.push({ task: task.id, error: String(e.message).slice(0, 120), pass: false });
    process.stderr.write(`  异常：${String(e.message).slice(0, 100)}\n`);
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}

const out = {
  schema: 'modou/real-task-eval/v1',
  created_at: new Date().toISOString(),
  purpose: '用真实仓库的真实技术债（有导出但无测试的模块）测试 agent',
  source: spec.source,
  criteria: [
    '测试文件真的被创建',
    '新测试在原始代码上绿（测试写对了）',
    '既有测试没被改坏',
    '**注入 bug 后新测试变红（测试有判别力）**',
    '恢复后重新绿',
  ],
  results: rows,
  passed: rows.filter(r => r.pass).length,
  total: rows.length,
};
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');
process.stderr.write(`\n=== ${out.passed}/${out.total} 完成 ===\n`);
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
