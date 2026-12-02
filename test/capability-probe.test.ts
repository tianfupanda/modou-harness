// 能力边界实验工具。
//
// 这个实验的结论（A 失败 / A2、B 完成）是整条研究线里最反直觉的一条，
// 所以判据本身必须经得起检查——不能是"跑完看一眼觉得像成功"。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const TOOL = new URL('../tools/capability-probe.mjs', import.meta.url).pathname;
const SRC = readFileSync(TOOL, 'utf8');

test('边界实验: 判定必须五条全过，缺一条就不算完成', () => {
  // 五条：gate 绿 / diff 非空 / 改动落在目标文件 / 没改测试 / 客观判据
  assert.match(SRC, /res\.pass = res\.gate_ok && res\.changed && res\.target_touched && res\.tests_untouched && res\.criterion_met/,
    'pass 必须要求五条全过——少任何一条都会让"没做完"被算成"做完"');
});

test('边界实验: 客观判据必须是可 grep 的事实，不是模型自述', () => {
  assert.match(SRC, /mustNotMatch/, '必须有"旧模式还在不在"的机械判据');
  assert.match(SRC, /mustMatch/, '也要有"新模式进来了没有"的判据');
  // 第一版判据是"不许有裸 fetch("，实测这个文件只有 3 处，太松测不出边界。
  // 现在的判据是 138 处 throw new Error。
  const fixture = SRC.slice(SRC.indexOf("'api-error-unify'"), SRC.indexOf('function prepare'));
  assert.match(fixture, /throw new Error/, '判据要落在真正的重活上（138 处 throw）');
});

test('边界实验: 必须禁止改测试文件（否则等于作弊）', () => {
  assert.match(SRC, /tests_untouched/, '要检查有没有动测试');
  assert.match(SRC, /tests\?\\\//, '判定要匹配 tests/ 目录');
});

test('边界实验: A2 对照臂必须存在（区分能力不足与约束不可见）', () => {
  // 这是本实验最关键的方法学设计：
  // A 失败后，如果不加 A2，就无法排除"它只是没想到要自查"这个解释。
  assert.match(SRC, /function runA2\(/, 'A2 臂必须有');
  assert.match(SRC, /grep -c "throw new Error\("|grep -c \\"throw new Error/,
    'A2 的 prompt 要包含自查指令');
  // A2 与 A 的唯一差异应该只是这句提醒
  const a = SRC.slice(SRC.indexOf('function runA('), SRC.indexOf('function runA2('));
  const a2 = SRC.slice(SRC.indexOf('function runA2('), SRC.indexOf('function runC('));
  assert.match(a, /-p', task\.intent/, 'A 用原始 intent');
  assert.match(a2, /task\.intent \+/, 'A2 在原始 intent 上追加');
});

test('边界实验: 实测数据三臂齐全，且结论与文档一致', () => {
  const p = JSON.parse(readFileSync(new URL('../research/evidence/42-capability-probe.json', import.meta.url), 'utf8'));
  const byArm = Object.fromEntries(p.arms.map((x: any) => [x.arm, x]));
  assert.ok(byArm.A && byArm.A2 && byArm.B, '三臂都要有数据');
  assert.equal(byArm.A.pass, false, 'A 臂应当是失败的（这是本实验的起点）');
  assert.equal(byArm.A2.pass, true, 'A2 应当是成功的（证明失败根因是约束不可见）');
  assert.equal(byArm.B.pass, true, 'B 应当是成功的');
  // B 应该比 A2 快——这是"每轮注入"优于"末尾提醒一次"的证据
  assert.ok(byArm.B.wall_s < byArm.A2.wall_s,
    `B(${byArm.B.wall_s}s) 应快于 A2(${byArm.A2.wall_s}s)`);
});
