#!/usr/bin/env node
// 变异筛选（threshold calibration 的前置步骤）。
//
// 为什么必须先筛：阈值校准的每个数据点都来自"给 agent 一个任务，看它能否修好"。
// 如果注入的变异本身不可被测试检出，这个数据点就是噪声——不是"agent 失败"，
// 而是"这个任务没有判定力"。之前的真实仓库评测已经踩过：两个变异点注入后测试仍绿。
//
// 做法：对一个真实仓库的真实源文件做语义保持的变异，跑它自己的测试，只保留"注入即红"的。
// 用法：node tools/find-mutants.mjs <repo> <mutant.json>
import { mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sh } from './lib.mjs';

const repo = process.argv[2];
const specPath = process.argv[3];
if (!repo || !specPath) {
  console.error('用法：node tools/find-mutants.mjs <repo> <mutants.json>');
  process.exit(2);
}

const spec = JSON.parse(readFileSync(specPath, 'utf8'));
// spec: { testCmd, mutants: [{ id, file, find, replace, testFile }] }

function prepare() {
  const iso = mkdtempSync(join(tmpdir(), 'mut-'));
  cpSync(repo, iso, {
    recursive: true,
    filter: (s) => !/(^|\/)(node_modules|\.git|\.codegraph|\.modou|dist|dist-build)(\/|$)/.test(s),
  });
  sh(`ln -s ${join(repo, 'node_modules')} ${join(iso, 'node_modules')}`, iso);
  return iso;
}

const runTest = (iso, testFile) => {
  const r = sh(`node node_modules/vitest/vitest.mjs run ${testFile} 2>&1 | tail -40`, iso, 600000);
  const passed = /Tests\s+(\d+) passed/.exec(r.out)?.[1];
  const failed = /Tests\s+(\d+) failed/.exec(r.out)?.[1];
  return { code: r.code, pass: Number(passed ?? 0), fail: Number(failed ?? 0), out: r.out };
};

const results = [];
for (const m of spec.mutants) {
  const iso = prepare();
  try {
    // 1) 基线必须绿
    const before = runTest(iso, m.testFile);
    if (!(before.code === 0 && before.fail === 0 && before.pass > 0)) {
      results.push({ id: m.id, verdict: 'SKIP_BASELINE_RED', detail: `pass=${before.pass} fail=${before.fail}` });
      continue;
    }
    // 2) 注入变异
    const path = join(iso, m.file);
    const src = readFileSync(path, 'utf8');
    if (!src.includes(m.find)) {
      results.push({ id: m.id, verdict: 'SKIP_PATTERN_MISS', detail: `未命中：${m.find.slice(0, 50)}` });
      continue;
    }
    writeFileSync(path, src.replace(m.find, m.replace));
    // 3) 必须变红
    const after = runTest(iso, m.testFile);
    const caught = after.code !== 0 || after.fail > 0;
    results.push({
      id: m.id, verdict: caught ? 'DISCRIMINATING' : 'NOT_COVERED',
      detail: caught ? `注入后 fail=${after.fail}` : '注入后测试仍绿——该点无覆盖，不能用',
      sourceLines: src.split('\n').length,
    });
  } finally {
    rmSync(iso, { recursive: true, force: true });
  }
  process.stderr.write(`  ${results.at(-1).verdict.padEnd(16)} ${m.id}\n`);
}

const good = results.filter(r => r.verdict === 'DISCRIMINATING');
console.log(JSON.stringify({
  schema: 'modou/mutants/v1',
  repo,
  total: results.length,
  discriminating: good.length,
  results,
}, null, 2));