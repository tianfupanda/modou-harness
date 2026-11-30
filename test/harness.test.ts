// 评测 harness 自身的测试。
// 为什么需要：这套脚本已经两次因为"管道掩盖退出码"给出错误结论，
// 而评测脚本出错比产品代码出错更危险——它会让错误的实验看起来可信。
import test from 'node:test';
import assert from 'node:assert/strict';
import { sh, verdict } from '../tools/lib.mjs';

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
