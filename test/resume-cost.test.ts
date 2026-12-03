// 续跑成本实验工具。
//
// 这个工具的输出（"崩在里程碑之间零额外成本"）是本仓库少见的强结论之一，
// 所以它自己的判定逻辑必须站得住：不能是"跑完看一眼觉得对"。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const TOOL = new URL('../tools/resume-cost.mjs', import.meta.url).pathname;
const SRC = readFileSync(TOOL, 'utf8');

test('续跑成本: 三个臂齐全（基线 / 里程碑间崩 / 里程碑内崩）', () => {
  assert.match(SRC, /arm: 'baseline'/, '必须有基线臂');
  assert.match(SRC, /arm: 'between'/, '必须有"里程碑之间崩"的臂——这是核心');
  assert.match(SRC, /arm: 'intra'/, '必须有"里程碑内部崩"的臂');
});

test('续跑成本: 用计数执行器，不烧真模型 token', () => {
  // 成本 = executor 调用次数。用真模型只会引入方差，不会让结论更可信。
  assert.match(SRC, /mkCounter/, '必须用计数执行器');
  assert.match(SRC, /executor_calls/, '要数调用次数');
  assert.ok(!/makeMilestoneExecutor/.test(SRC),
    '不该引入真模型执行器——本实验刻意零 token');
});

test('续跑成本: 额外开销按**跨进程总量**算，不是只看续跑那一段', () => {
  // 只看续跑段的调用数会漏掉"崩前已经花掉的"。
  // 第一版就是这么错的：intra_extra 算出 0，看起来像"没多花钱"。
  assert.match(SRC, /total_across_processes/, '必须记录跨进程总调用');
  const s = SRC.slice(SRC.indexOf('summary: {'), SRC.indexOf('verdict: (() =>'));
  assert.match(s, /between_extra: results\[1\]\.total_across_processes - base/,
    'between 的额外开销要相对基线总量算');
  assert.match(s, /intra_extra: results\[2\]\.total_across_processes - base/,
    'intra 的额外开销要相对基线总量算');
});

test('续跑成本: 已有的实测数据符合"里程碑之间零浪费"', () => {
  const d = JSON.parse(readFileSync(new URL('../research/evidence/46-resume-cost.json', import.meta.url), 'utf8'));
  assert.equal(d.summary.between_extra, 0,
    '崩在里程碑之间时，跨进程总调用应等于基线（零额外成本）');
  assert.equal(d.summary.intra_extra, 1,
    '崩在里程碑内部时，应多付恰好 1 次执行');
  // 跨进程总量必须能对上
  assert.equal(d.results[1].total_across_processes, d.summary.baseline_calls);
  assert.equal(d.results[2].total_across_processes, d.summary.baseline_calls + 1);
});
