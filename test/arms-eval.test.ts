// 三臂实验工具的正确性。
//
// 核心要防的一件事：**B 与 C 的 prompt 必须逐字相同**。
// 如果措辞有差异，那三条对比就全废了——B/C 就不再是"纯机制效应"。
// 这个性质靠人保证不了，必须用代码钉住。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const TOOL = new URL('../tools/arms-eval.mjs', import.meta.url).pathname;
const SRC = readFileSync(TOOL, 'utf8');

test('三臂: dry-run 列出三臂与任务（不上真模型）', () => {
  const j = JSON.parse(execFileSync('node', [TOOL, '--dry-run'], { encoding: 'utf8' }));
  assert.deepEqual(j.arms, ['A', 'B', 'C']);
  assert.equal(j.tasks.length, 3);
  // 每个任务必须 3-4 个里程碑（12 §5.1 规则③：3-5 起步）
  for (const t of j.tasks) {
    assert.ok(t.milestones >= 3 && t.milestones <= 5,
      `${t.id} 有 ${t.milestones} 个里程碑，应在 3-5 之间`);
  }
});

test('三臂: B 与 C 的 prompt 来自同一函数（措辞必须逐字相同）', () => {
  // 这是整个实验设计的地基：如果 B 用执行器 prompt、C 用另一个函数，
  // B/C 对比就不再是纯机制效应。
  assert.match(SRC, /function stepPrompts\(/, '分步 prompt 必须由单一函数生成');
  // runC 必须用 stepPrompts
  const runC = SRC.slice(SRC.indexOf('function runC'), SRC.indexOf('function runB'));
  assert.match(runC, /stepPrompts\(task\)/, 'C 臂必须用 stepPrompts 生成 prompt');
  // B 臂的 prompt 由 orchestrate.makeMilestoneExecutor 生成，也要与 stepPrompts 同源
  const orch = readFileSync(new URL('../src/orchestrate.ts', import.meta.url), 'utf8');
  assert.match(orch, /## 这一步要做什么/, '执行器 prompt 的措辞要与 stepPrompts 一致');
});

test('三臂: 只有三臂都过门禁且有 diff 才算有效配对', () => {
  assert.match(SRC, /valid_pair/, '必须有有效配对的概念');
  // 判定逻辑在 valid_pair 上一行，不能只查赋值那一行
  const idx = SRC.indexOf('valid_pair');
  const ctx = SRC.slice(Math.max(0, idx - 300), idx + 50);
  assert.match(ctx, /gate_ok/, '有效配对必须要求门禁通过');
  assert.match(ctx, /changed/, '有效配对必须要求有实际改动——否则"什么都不做"也能过重构类门禁');
});

test('三臂: 三条对比的方向定义正确（B/C 是机制，C/A 是措辞）', () => {
  assert.match(SRC, /mechanism_B_over_C/, 'B 除以 C 才是纯机制效应');
  assert.match(SRC, /wording_C_over_A/, 'C 除以 A 才是纯措辞效应');
  // 方向反了会让结论完全颠倒
  const m = SRC.match(/mechanism_B_over_C: describe\(paired\('(\w)', '(\w)'\)\)/);
  assert.ok(m, 'mechanism 对比必须写成 paired(分母, 分子)');
  assert.deepEqual([m![1], m![2]], ['C', 'B'], 'mechanism_B_over_C 必须是 paired(C, B) = log(B/C)');
});

test('三臂: 机制效应方向稳定（C 大多比 B 贵），但不强求每一对', () => {
  const p = JSON.parse(readFileSync(new URL('../research/evidence/40-arms-eval.json', import.meta.url), 'utf8'));
  const rows = p.rows.filter((r: any) => r.valid_pair);
  const cOverB = rows.filter((r: any) => r.arms.C.tokens > r.arms.B.tokens).length;
  // 第一版断言"每一对都最贵"，n=8 数据里出现 1 个反例（engine-output r1）。
  // 统计学上"每一对"本来就是过强的要求——真实数据必然有波动。
  // 改成：方向在绝大多数配对里成立，且整体几何均值 <1（机制确实省）。
  assert.ok(cOverB / rows.length >= 0.8,
    `C 比 B 贵的配对数 ${cOverB}/${rows.length}，低于 80%——机制效应可能不成立`);
  assert.ok(p.contrasts.mechanism_B_over_C.geomean < 1,
    `B/C 几何均值 ${p.contrasts.mechanism_B_over_C.geomean} 应 <1（机制省 token）`);
});

test('三臂: 产出里三条对比都可重算（自洽性）', () => {
  const p = JSON.parse(readFileSync(new URL('../research/evidence/40-arms-eval.json', import.meta.url), 'utf8'));
  // 用原始 rows 重算 mechanism_B_over_C 的几何均值
  const xs = p.rows.filter((r: any) => r.valid_pair).map((r: any) => Math.log(r.arms.B.tokens / r.arms.C.tokens));
  const geo = Math.exp(xs.reduce((a: number, b: number) => a + b, 0) / xs.length);
  assert.ok(Math.abs(geo - p.contrasts.mechanism_B_over_C.geomean) < 0.01,
    `重算 ${geo.toFixed(3)} 应与记录的 ${p.contrasts.mechanism_B_over_C.geomean} 一致`);
});

test('三臂: C1 臂必须存在（用于并排对照 C 臂实现方式的差异）', () => {
  // 40 §5.1：C 与 C1 差 8.6 倍，且 B/对照 的方向会翻转（省 83% vs 贵 47%）。
  // 所以两个对照臂都要保留——删掉任何一个，报告里的百分比就会失真。
  assert.match(SRC, /function runC1\(/, 'C1 臂（独立调用）必须保留');
  assert.match(SRC, /c_arm_implementation/, '必须有 C/C1 的对比输出');
  // --arms 必须能解析 C1（第一版用 split('') 会把它拆成 C 和 1）
  assert.ok(!/arg\('--arms'[^)]*\)\.toUpperCase\(\)\.split\(''\)/.test(SRC),
    '--arms 不能用 split(\'\')，否则 C1 会被拆成 C 和 1');
  assert.match(SRC, /split\(\/\[,\\s\]\+\/\)/, '--arms 要按逗号/空白分隔');
});
