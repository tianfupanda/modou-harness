// 评测 harness 自身的测试。
// 为什么需要：这套脚本已经两次因为"管道掩盖退出码"给出错误结论，
// 而评测脚本出错比产品代码出错更危险——它会让错误的实验看起来可信。
import test from 'node:test';
import assert from 'node:assert/strict';
import { sh, verdict, wilson95, proportion } from '../tools/lib.mjs';

// ── pipefail：管道不能掩盖上游失败 ───────────────────────────
test('sh: 管道尾部成功不能掩盖上游失败（vitest | tail 事故）', () => {
  const r = sh('node -e "process.exit(3)" | tail -3');
  assert.notEqual(r.code, 0, '上游 exit 3 必须体现在 code 上，否则失败的测试会被判成通过');
});

test('sh: 管道尾部失败也要体现（find | wc -l 事故）', () => {
  const r = sh('node -e "process.exit(0)" | node -e "process.exit(4)"');
  assert.notEqual(r.code, 0);
});

test('sh: 全链路成功时 code 为 0 且拿到输出', () => {
  const r = sh('echo hello | tr a-z A-Z');
  assert.equal(r.code, 0);
  assert.match(r.out, /HELLO/);
});

test('sh: 失败时仍保留 stdout（诊断信息不能丢）', () => {
  const r = sh('echo "有用信息" && node -e "process.exit(2)"');
  assert.notEqual(r.code, 0);
  assert.match(r.out, /有用信息/);
});

test('sh: 不存在的命令不算成功', () => {
  const r = sh('definitely-not-a-command-xyz');
  assert.notEqual(r.code, 0);
});

// ── 空真：0/0 永远不算通过 ──────────────────────────────────
test('verdict: 0 个样本必须判不通过（空真是最危险的假绿）', () => {
  const v = verdict(0, 0, 0.8);
  assert.equal(v.meets, false);
  assert.equal(v.reason, 'NO_VALID_SAMPLES');
});

test('verdict: 达到门槛才算过，且门槛向上取整', () => {
  assert.equal(verdict(8, 10, 0.8).meets, true);
  assert.equal(verdict(7, 10, 0.8).meets, false);
  // 3 × 0.8 = 2.4 → 需要 3 个，不是 2 个
  assert.equal(verdict(2, 3, 0.8).meets, false);
  assert.equal(verdict(3, 3, 0.8).meets, true);
});

test('verdict: 说明里给出分子分母，能复算', () => {
  const v = verdict(1, 2, 0.8);
  assert.match(v.detail, /1\/2/);
  assert.match(v.detail, /≥2/);
});

// ── proportion / wilson95：统计口径的单一来源 ──────────────────
// 这三组数散在各脚本里曾导致同一个实验报不同结论（m1-eval 裸比例、
// m1-real-eval Wilson）。统一后必须逐个锁住语义，否则会悄悄漂回去。

test('wilson95: 与教科书值一致（公式没写错）', () => {
  // 标准 Wilson 区间：3/3 → [0.439, 1]；7/7 → [0.646, 1]
  assert.deepEqual(wilson95(3, 3), [0.439, 1]);
  assert.deepEqual(wilson95(7, 7), [0.646, 1]);
  // 0/0 不假装知道
  assert.equal(wilson95(0, 0), null);
});

test('wilson95: 区间必须落在 [0,1] 内（正态近似会越界，Wilson 不会）', () => {
  for (const [k, n] of [[0, 3], [1, 3], [2, 3], [3, 3], [0, 1], [1, 1], [17, 40]]) {
    const ci = wilson95(k, n);
    assert.ok(ci, `${k}/${n} 不该返回 null`);
    assert.ok(ci[0] >= 0 && ci[0] <= 1, `${k}/${n} 下界 ${ci[0]} 越界`);
    assert.ok(ci[1] >= 0 && ci[1] <= 1, `${k}/${n} 上界 ${ci[1]} 越界`);
    assert.ok(ci[0] <= ci[1], `${k}/${n} 下界大于上界`);
  }
});

test('proportion: n 小的时候必须标 smallSample，不许让 3/3 看起来像"稳定"', () => {
  const small = proportion(3, 3, 0.8);
  assert.equal(small.rate, 1, '点估计是 1');
  assert.equal(small.smallSample, true, '但 n=3 必须标小样本');
  assert.ok(small.caution, '且必须给出警告文案');
  assert.equal(small.wilson95?.[0], 0.439, '区间下界暴露真实可信度');

  const big = proportion(30, 40, 0.8);
  assert.equal(big.smallSample, false);
  assert.equal(big.caution, undefined);
  assert.ok((big.wilson95?.[0] ?? 0) > 0.5, 'n=40 时下界明显更高');
});

test('proportion: 0 个样本时三个字段一致指向"无结论"', () => {
  const p = proportion(0, 0, 0.8);
  assert.equal(p.rate, null);
  assert.equal(p.wilson95, null);
  assert.equal(p.meets, false);
  assert.equal(p.verdict, 'NO_VALID_SAMPLES');
  assert.equal(p.smallSample, false, 'n=0 不是"小样本"，是"无样本"');
});
