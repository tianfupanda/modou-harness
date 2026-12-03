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

test('边界实验: 多轮数据三臂齐全，且只有 B 稳定', () => {
  const p = JSON.parse(readFileSync(new URL('../research/evidence/42-capability-probe.json', import.meta.url), 'utf8'));
  assert.equal(p.rounds, 3, '必须是多轮数据（n=1 时曾得出错误结论）');
  assert.ok(p.per_arm?.A && p.per_arm?.A2 && p.per_arm?.B, '三臂都要有统计');
  // n=3 的事实：A 与 A2 各失败 1 次，B 全过。
  // 注意：不能断言「A 一定失败」——n=1 时我这么写过，多轮证明那是偶发。
  assert.equal(p.per_arm.B.passed, 3, 'B 应当 3/3');
  assert.equal(p.per_arm.A.passed, 2, 'A 应当 2/3（不是 0/3——n=1 时看到的失败是偶发）');
  assert.equal(p.per_arm.A2.passed, 2, 'A2 应当 2/3（与 A 相同，所以"约束可见性"解释不成立）');
  // A 与 A2 通过率相同这一点，是推翻 n=1 结论的直接证据
  assert.equal(p.per_arm.A.passed, p.per_arm.A2.passed,
    'A 与 A2 通过率相同 —— 这正是 n=1 结论被推翻的依据');
});

// ── 机制开关（43 章的实验基础）────────────────────────────
// 这两个开关只在实验里用，但它们改的是生产代码路径，
// 所以必须有测试保证：默认关、开了要有醒目警告。

test('机制开关: 默认不生效（生产路径不受影响）', () => {
  const session = readFileSync(new URL('../src/session.ts', import.meta.url), 'utf8');
  const longrun = readFileSync(new URL('../src/longrun.ts', import.meta.url), 'utf8');
  // 两个开关都必须是"等于 1 才生效"，不能是"没设就当开"
  assert.match(session, /MODOU_EXPERIMENT_NO_INJECTION === '1'/, '注入块开关必须是 ===1 才生效');
  assert.match(longrun, /MODOU_EXPERIMENT_NO_GATE === '1'/, 'gate 开关必须是 ===1 才生效');
});

test('机制开关: 关掉 runGate 时必须有醒目警告（那会让假绿防护失效）', () => {
  const longrun = readFileSync(new URL('../src/longrun.ts', import.meta.url), 'utf8');
  // 关掉 runGate 会重新引入"空测试集也通过"这种假绿（12 §5.5 花整节防的东西）
  // 所以必须同时：① stderr 警告 ② 写进事件日志
  assert.match(longrun, /⚠ 实验模式：跳过 runGate/, '要写进事件日志，事后能看出来');
  assert.match(longrun, /MODOU_EXPERIMENT_NO_GATE=1：本次不跑 runGate/, '要打到 stderr');
});

test('机制开关: 四臂工具确实按机制分派（B1/B2/B0）', () => {
  assert.match(SRC, /arm === 'B1' \? runBWith\(root, task, \{ noGate: true \}\)/,
    'B1 = 只留注入块（关 gate）');
  assert.match(SRC, /arm === 'B2' \? runBWith\(root, task, \{ noInjection: true \}\)/,
    'B2 = 只留 gate（关注入块）');
  assert.match(SRC, /arm === 'B0' \? runBWith\(root, task, \{ noGate: true, noInjection: true \}\)/,
    'B0 = 都关');
});
