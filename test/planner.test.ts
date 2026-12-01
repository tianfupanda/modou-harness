// 规划器测试。校验层是重点：模型会输出各种不合规的计划，
// 每一条拒绝都必须有明确的错误码，而不是"静默接受然后跑到一半炸"。
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractJson, validatePlan, inferAcceptanceCommands } from '../src/planner.ts';
import { OrgError } from '../src/org.ts';

const codeOf = (fn: () => unknown) => {
  try { fn(); return null; } catch (e) { return e instanceof OrgError ? e.code : `X:${(e as Error).message}`; }
};

const good = () => ({
  tasks: [
    { id: 'a', goal: 'g1', acceptance: [{ cmd: 'npm test', expect_exit: 0 }], write_scope: ['src/a/**'] },
    { id: 'b', goal: 'g2', acceptance: [{ cmd: 'npm test', expect_exit: 0 }], write_scope: ['src/b/**'] },
  ],
});

// ── JSON 抽取：模型输出经常带围栏或前后废话 ──────────────────
test('extractJson: 从 ```json 围栏里取', () => {
  const v = extractJson('说明文字\n```json\n{"tasks":[{"id":"x"}]}\n```\n尾部说明');
  assert.deepEqual(v, { tasks: [{ id: 'x' }] });
});

test('extractJson: 裸 JSON 也能取', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
});

test('extractJson: 没有 JSON 时返回 null', () => {
  assert.equal(extractJson('我觉得应该重构一下代码'), null);
});

test('extractJson: 坏 JSON 返回 null 而不是抛', () => {
  assert.equal(extractJson('{"tasks": [}'), null);
});

// ── 校验：每一条拒绝都要有明确错误码 ────────────────────────
test('validatePlan: 合法计划通过并规范化字段', () => {
  const tasks = validatePlan(good(), 4);
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks[0].writeScope, ['src/a/**']);
  assert.equal(tasks[0].acceptance[0].expect_exit, 0);
  assert.deepEqual(tasks[0].dependsOn, [], '缺省 dependsOn 要为 []');
});

test('validatePlan: 没有验收命令的任务必须拒绝（04 §4）', () => {
  const bad = { tasks: [{ id: 'a', goal: 'g', acceptance: [], write_scope: ['src/a/**'] }] };
  assert.equal(codeOf(() => validatePlan(bad, 4)), 'MISSING_ACCEPTANCE');
});

test('validatePlan: 没有写域必须拒绝', () => {
  const bad = { tasks: [{ id: 'a', goal: 'g', acceptance: [{ cmd: 'x' }], write_scope: [] }] };
  assert.equal(codeOf(() => validatePlan(bad, 4)), 'PLAN_NO_SCOPE');
});

test('validatePlan: 写域重叠必须拒绝（并行会互相覆盖）', () => {
  const bad = {
    tasks: [
      { id: 'a', goal: 'g', acceptance: [{ cmd: 'x' }], write_scope: ['src/**'] },
      { id: 'b', goal: 'g', acceptance: [{ cmd: 'x' }], write_scope: ['src/a/x.ts'] },
    ],
  };
  assert.equal(codeOf(() => validatePlan(bad, 4)), 'PLAN_SCOPE_OVERLAP');
});

test('validatePlan: 任务过多拒绝', () => {
  const many = { tasks: Array.from({ length: 5 }, (_, i) => ({
    id: `t${i}`, goal: 'g', acceptance: [{ cmd: 'x' }], write_scope: [`src/${i}/**`],
  })) };
  assert.equal(codeOf(() => validatePlan(many, 4)), 'PLAN_TOO_MANY');
});

// 边界用例。没有这条，`> maxTasks` 被改成 `>= maxTasks` 抓不出来——
// 上面那个测例用 5/4，两个算子都为真。（33 章 §3.1 的实测发现）
test('validatePlan: 任务数正好等于上限时必须通过（边界）', () => {
  const exact = { tasks: Array.from({ length: 4 }, (_, i) => ({
    id: `t${i}`, goal: 'g', acceptance: [{ cmd: 'x' }], write_scope: [`src/${i}/**`],
  })) };
  // 4 个任务、上限 4 → 不该抛。若把 > 改成 >=，这里会抛 PLAN_TOO_MANY。
  const tasks = validatePlan(exact, 4);
  assert.equal(tasks.length, 4, '正好等于上限应当通过');
});

test('validatePlan: id 重复拒绝', () => {
  const dup = {
    tasks: [
      { id: 'a', goal: 'g', acceptance: [{ cmd: 'x' }], write_scope: ['src/a/**'] },
      { id: 'a', goal: 'g', acceptance: [{ cmd: 'x' }], write_scope: ['src/b/**'] },
    ],
  };
  assert.equal(codeOf(() => validatePlan(dup, 4)), 'PLAN_DUP_ID');
});

test('validatePlan: 空计划拒绝（不能把"没任务"当成功）', () => {
  assert.equal(codeOf(() => validatePlan({ tasks: [] }, 4)), 'PLAN_EMPTY');
});

test('validatePlan: 形状不对拒绝', () => {
  assert.equal(codeOf(() => validatePlan({ nope: 1 }, 4)), 'PLAN_SHAPE');
  assert.equal(codeOf(() => validatePlan(null, 4)), 'PLAN_SHAPE');
});

test('validatePlan: 验收缺 cmd 拒绝', () => {
  const bad = { tasks: [{ id: 'a', goal: 'g', acceptance: [{ expect_exit: 0 }], write_scope: ['src/a/**'] }] };
  assert.equal(codeOf(() => validatePlan(bad, 4)), 'PLAN_BAD_ACCEPTANCE');
});

// ── 验收命令推断 ────────────────────────────────────────────
test('inferAcceptanceCommands: 总能给出 node --test 兜底', () => {
  const cmds = inferAcceptanceCommands('/nonexistent-path-xyz');
  assert.ok(cmds.includes('node --test'), '没有 package.json 时也要有可用命令');
});