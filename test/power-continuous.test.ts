// 配对连续指标的功效分析，含方差不确定性。
//
// 为什么必须测：这段代码是纯数学，算错了不会有任何运行时症状——
// 只会让"该跑多少样本"这个决策悄悄偏掉。实测我自己就写出过两个错：
//   1. 漏掉 erfc 的 √2，Φ(1.96) 算成 0.997 → n 从 57 变 47
//   2. χ² 分位数用错 df → sd CI 从 [0.770,1.851] 变 [0.852,1.569]
// 两个都"看起来合理"。所以每个中间量都要用已知值钉住。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const TOOL = new URL('../tools/power-continuous.mjs', import.meta.url).pathname;
const runTool = (args: string[] = []) =>
  JSON.parse(execFileSync('node', [TOOL, ...args], { encoding: 'utf8' }));

test('功效工具: sd 点估计下复现设计里的 n=57', () => {
  // 设计（evidence/11 §6）写的是 "sdLog=1.087 → 检 1.5× 需 57/臂"。
  // 如果这个数变了，要么公式错了，要么设计的数错了——两种都必须先解释清楚。
  const r = runTool(['--sd', '1.087', '--n', '12', '--ratio', '1.5']);
  assert.equal(r.required_n.optimistic.n, 57,
    'sd 点估计下必须复现 57，否则说明公式与设计不一致');
});

test('功效工具: sd 的 95%CI 用 χ² 分布，与手算一致', () => {
  // n=12 → df=11；χ²(0.975)=3.816, χ²(0.025)=21.920
  // sd·sqrt(11/21.920)=0.770, sd·sqrt(11/3.816)=1.846
  const r = runTool(['--sd', '1.087', '--n', '12']);
  assert.ok(Math.abs(r.sd_ci95.low - 0.770) < 0.01, `下界应≈0.770，实际 ${r.sd_ci95.low}`);
  assert.ok(Math.abs(r.sd_ci95.high - 1.846) < 0.02, `上界应≈1.846，实际 ${r.sd_ci95.high}`);
  assert.ok(r.sd_ci95.ratio > 2.3, 'n=12 时 sd 的 CI 应有 2 倍以上宽度');
});

test('功效工具: sd 取上界时所需 n 显著大于点估计', () => {
  const r = runTool(['--sd', '1.087', '--n', '12']);
  assert.ok(r.required_n.conservative.n > r.required_n.optimistic.n * 2,
    'sd 上界下的 n 应至少是点估计的 2 倍——这正是"方差不确定性没传递"的后果');
});

test('功效工具: 按 n=57 跑时，sd 越大功效越低（单调性）', () => {
  const r = runTool(['--sd', '1.087', '--n', '12']);
  const pts = r.power_of_optimistic_n;
  for (let i = 1; i < pts.length; i++) {
    assert.ok(pts[i].power <= pts[i - 1].power + 1e-9,
      `功效应随 sd 单调下降：sd=${pts[i - 1].sd} 功效 ${pts[i - 1].power} vs sd=${pts[i].sd} 功效 ${pts[i].power}`);
  }
});

test('功效工具: 结论必须明确说"该用哪个 n"，不能含糊', () => {
  const r = runTool(['--sd', '1.087', '--n', '12']);
  assert.match(r.verdict, /n=\d+/, '结论里要给出具体数字，不能只说"不确定"');
});

test('功效工具: n 很大（方差已知）时结论应转为"可用"', () => {
  // n=500 估出的 sd，CI 很窄，点估计够用
  const r = runTool(['--sd', '1.087', '--n', '500']);
  assert.ok(r.sd_ci95.ratio < 1.2, 'n 大时 sd CI 应收窄');
  assert.match(r.verdict, /可用/, '方差足够确定时应直接说 n 可用');
});
