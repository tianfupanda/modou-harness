// Agent 能力诊断工具。
//
// 47 章的结论（"弱在轮次预算，不是弱在智力"）完全依赖这个工具的指标计算。
// 如果指标算错了，整个诊断结论就是错的——所以指标逻辑必须单独测。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const TOOL = new URL('../tools/agent-diagnose.mjs', import.meta.url).pathname;
const SRC = readFileSync(TOOL, 'utf8');

test('诊断: 四个浪费指标都存在，且从轨迹机械计算', () => {
  for (const m of ['redundant_reads', 'repeated_shell', 'edit_churn', 'failed_tools']) {
    assert.ok(SRC.includes(m), `缺指标 ${m}`);
  }
  // 不能依赖模型自述
  assert.match(SRC, /从轨迹机械计算/, '要说明指标来源');
});

test('诊断: waste 的定义是"额外次数"，不是"次数"', () => {
  // 读 2 次算 1 次浪费（不是 2 次）；编辑 3 次算 1 次浪费（超额部分）
  assert.match(SRC, /redundantReads\.reduce\(\(a, \[, n\]\) => a \+ \(n - 1\), 0\)/,
    '重复读的浪费 = n-1，不是 n');
  assert.match(SRC, /repeatedShell\.reduce\(\(a, \[, n\]\) => a \+ \(n - 1\), 0\)/,
    '重复命令的浪费 = n-1');
  assert.match(SRC, /editChurn\.reduce\(\(a, \[, n\]\) => a \+ \(n - 2\), 0\)/,
    '反复改的浪费 = n-2（前两次不算浪费）');
});

test('诊断: edit_churn 的阈值是 >2（前两次是正常的读改写）', () => {
  assert.match(SRC, /edits\.entries\(\)\]\.filter\(\(\[, n\]\) => n > 2\)/,
    '同一文件编辑 1-2 次是正常的，>2 才算来回改');
});

test('诊断: 已有的实测数据自洽', () => {
  const d = JSON.parse(readFileSync(new URL('../research/evidence/47-agent-diagnose.json', import.meta.url), 'utf8'));
  assert.equal(d.aggregate.tasks, 7);
  // 从原始 rows 重算 waste_per_task，必须一致
  const valid = d.rows.filter((r: any) => !r.skip);
  const recomputed = +(valid.reduce((a: number, r: any) => a + (r.waste ?? 0), 0) / valid.length).toFixed(2);
  assert.equal(recomputed, d.aggregate.waste_per_task, 'waste_per_task 必须能重算');
  // 47 §3.1 的核心证据：失败的那次打满轮次
  const failed = valid.filter((r: any) => !r.ok);
  assert.ok(failed.length > 0, '本批数据里应有失败样本');
  for (const f of failed) {
    assert.equal(f.turns, 40, `失败的 ${f.task} 应当是打满 40 轮上限，实际 ${f.turns}`);
  }
});

test('诊断: 轮次与 token 的相关性可从原始数据重算', () => {
  const d = JSON.parse(readFileSync(new URL('../research/evidence/47-agent-diagnose.json', import.meta.url), 'utf8'));
  const w = d.rows.filter((r: any) => r.tokens);
  const xs = w.map((r: any) => r.turns), ys = w.map((r: any) => r.tokens);
  const mx = xs.reduce((a: number, b: number) => a + b, 0) / xs.length;
  const my = ys.reduce((a: number, b: number) => a + b, 0) / ys.length;
  const num = xs.reduce((a: number, x: number, i: number) => a + (x - mx) * (ys[i] - my), 0);
  const den = Math.sqrt(
    xs.reduce((a: number, x: number) => a + (x - mx) ** 2, 0) *
    ys.reduce((a: number, y: number) => a + (y - my) ** 2, 0),
  );
  const r = num / den;
  // 47 §4.1 写的是 r=0.879。断言方向（强正相关），不锁死到小数点
  assert.ok(r > 0.8, `轮次与 token 应强正相关（47 章结论的前提），实际 r=${r.toFixed(3)}`);
});
