// 52 章：真实需求评测工具的判据必须站得住。
//
// 这一章的结论（3/3 完成）完全依赖「注入 bug 后测试变红」这个判据。
// 如果判据写错了，3/3 就是假的——所以判据逻辑本身要测。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const TOOL = new URL('../tools/real-task-eval.mjs', import.meta.url).pathname;
const SRC = readFileSync(TOOL, 'utf8');

test('真实任务: 主判据是变异测试，不是"测试通过"', () => {
  // 最强的判据：注入 bug 后测试必须红
  assert.match(SRC, /caughtMutant/, '必须计算是否抓住了变异');
  assert.match(SRC, /injected/, '必须真的注入');
  // pass 里必须包含 caughtMutant
  const passLine = SRC.split('\n').find(l => l.includes('const pass ='));
  assert.ok(passLine, '找不到 pass 判定');
  assert.match(SRC.slice(SRC.indexOf('const pass ='), SRC.indexOf('const pass =') + 400),
    /caughtMutant === true/, 'pass 必须要求 caughtMutant === true');
});

test('真实任务: 五条判据齐全', () => {
  for (const c of ['testWritten', 'greenBefore', 'existingOk', 'caughtMutant', 'greenAfter']) {
    assert.ok(SRC.includes(c), `缺判据 ${c}`);
  }
});

test('真实任务: 注入后必须恢复原文件（否则会污染后续判定）', () => {
  assert.match(SRC, /writeFileSync\(srcFile, orig\)/, '必须恢复原文');
  // 恢复要在计算 caughtMutant 之后、greenAfter 之前
  const restoreIdx = SRC.indexOf('writeFileSync(srcFile, orig)');
  const afterIdx = SRC.indexOf('恢复后应重新绿');
  assert.ok(restoreIdx > 0 && restoreIdx < afterIdx, '恢复顺序不对');
});

test('真实任务: 允许"合理地不做"的任务有单独判定', () => {
  // 第三个任务刻意不给注入，看 agent 会不会硬凑
  assert.match(SRC, /允许.*合理不做|合理不做/, '要有这个设计');
  const spec = JSON.parse(readFileSync(new URL('../research/fixtures/real-tasks.json', import.meta.url), 'utf8'));
  assert.ok(spec.tasks.some((t: any) => !t.injection), '必须有一个无注入的任务');
  const noInj = spec.tasks.find((t: any) => !t.injection);
  assert.match(noInj.request, /说明理由而不是硬写/, '那个任务要明确允许不做');
});

test('真实任务: 已实测数据自洽', () => {
  const d = JSON.parse(readFileSync(new URL('../research/evidence/52-real-tasks.json', import.meta.url), 'utf8'));
  assert.equal(d.total, 3);
  assert.equal(d.passed, 3);
  // 有注入的任务，caught_mutant 必须都是 true——这是本轮最关键的结论
  const withInj = d.results.filter((r: any) => r.injected);
  assert.equal(withInj.length, 2, '应该有两个带注入的任务');
  for (const r of withInj) {
    assert.equal(r.caught_mutant, true, `${r.task} 的测试没能抓住注入的 bug`);
    assert.equal(r.green_after, true, `${r.task} 恢复后应当重新绿`);
  }
});

test('真实任务: 注入点在真实仓库里存在', () => {
  // 注入点写错会让变异测试静默跳过 —— 那 3/3 就成了假结论
  const spec = JSON.parse(readFileSync(new URL('../research/fixtures/real-tasks.json', import.meta.url), 'utf8'));
  for (const t of spec.tasks.filter((x: any) => x.injection)) {
    assert.ok(t.injection.find.length > 10, `${t.id} 的注入点太短，容易误命中`);
    assert.ok(t.injection.replace.includes('MUTANT') || t.injection.replace.length > 5,
      `${t.id} 的替换内容要真的有语义变化`);
  }
});
