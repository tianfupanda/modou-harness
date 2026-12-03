// 48 章的诊断结论必须可复核。
//
// 这一章经历了「我写错 → 数据推翻 → 重新验证」的完整过程，
// 所以每条结论都要有可重算的依据，不能只信文档里的叙述。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const EV = new URL('../research/evidence/48-baseline-gap.json', import.meta.url);

test('基线缺口: test 工具其实支持 glob（推翻我第一版的结论）', () => {
  const d = JSON.parse(readFileSync(EV, 'utf8'));
  const ev = d.findings.test_tool_actually_works.evidence;
  // 每个 glob 都要真的返回了用例数，而不是错误
  for (const [pattern, result] of Object.entries(ev)) {
    assert.match(String(result), /pass=\d+/, `${pattern} 应返回用例数，实际 ${result}`);
  }
  assert.equal(d.findings.test_tool_actually_works.claim_i_made_first.includes('不支持'), true,
    '要保留"我第一版说错了"这个记录——否则读者以为一次就对');
});

test('基线缺口: 既有失败与任务无关（这是根因的关键前提）', () => {
  const d = JSON.parse(readFileSync(EV, 'utf8'));
  // 既有失败在 agora-workspace-store，注入点在 engine-config
  assert.match(d.findings.pre_existing_failure.file, /agora-workspace-store/);
  assert.match(d.findings.trajectory.agent_edited[0], /engine-config/);
  assert.notEqual(d.findings.pre_existing_failure.file, d.findings.trajectory.agent_edited[0],
    '既有失败的文件必须与注入点不同——否则它不是"无关模块"');
  // 任务目标本身是干净的
  assert.match(d.findings.task_target_is_clean.status, /17 passed/,
    'engine-config 单独跑应全绿，证明任务本身没有被既有失败污染');
});

test('基线缺口: 仓库基线里恰有 1 个既有失败', () => {
  const d = JSON.parse(readFileSync(EV, 'utf8'));
  assert.match(d.findings.repo_baseline.status, /1 failed \| 1422 passed/);
});

test('基线缺口: 根因必须指向"没有基线概念"，且承认能力缺口', () => {
  const d = JSON.parse(readFileSync(EV, 'utf8'));
  assert.match(d.root_cause, /无法区分/);
  // 已有能力是"内容快照"，缺的是"哪些测试是红的"——两者不能混为一谈
  assert.match(d.existing_capability_gap.have, /内容快照/);
  assert.match(d.existing_capability_gap.missing, /哪些测试是红的/);
  assert.notEqual(d.existing_capability_gap.have, d.existing_capability_gap.missing);
});

test('基线缺口: 必须标注 n=1 与"未验证修法有效"', () => {
  const d = JSON.parse(readFileSync(EV, 'utf8'));
  const joined = d.caveats.join(' ');
  assert.match(joined, /n=1/, '必须承认单条轨迹');
  assert.match(joined, /没验证加基线提示后/, '必须承认修法未验证');
});
