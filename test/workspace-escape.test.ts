// 49 章：agent 会跳出工作目录。
//
// 这是本仓库第一次发现「沙箱边界漏了」——assertInside 只保护三个文件工具，
// shell 完全不检查路径。这个缺口必须用测试钉住，否则修复后容易退化。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const TOOLS = readFileSync(new URL('../src/tools.ts', import.meta.url), 'utf8');

test('工作目录: 文件工具都受 assertInside 保护', () => {
  // file_read / file_edit / file_write 三个都必须调用
  const calls = (TOOLS.match(/assertInside\(ctx\.root, input\.path\)/g) ?? []).length;
  assert.ok(calls >= 3, `assertInside 应至少被 3 个文件工具调用，实际 ${calls} 处`);
});

test('工作目录: shell 目前**不**检查路径（已知缺口，修好后这条会变红）', () => {
  // 这是"记录现状"，不是"期望行为"。修好之后要把它改成反向断言。
  const shellBranch = TOOLS.slice(TOOLS.indexOf("case 'shell':"), TOOLS.indexOf("case 'shell':") + 2000);
  assert.ok(!/assertInside/.test(shellBranch),
    'shell 分支目前没有 assertInside。如果这条失败了，说明缺口已被修复——请把这条测试改成反向断言。');
});

test('工作目录: 偏离度指标能识别改错文件', () => {
  // 49 章加进 agent-diagnose 的指标
  const diag = readFileSync(new URL('../tools/agent-diagnose.mjs', import.meta.url), 'utf8');
  assert.match(diag, /off_target_edits/, '要有偏离度指标');
  assert.match(diag, /f !== targetFile/, '要与注入点比较');
});

test('工作目录: 已实测的偏离数据（5 任务全 0）', () => {
  const d = JSON.parse(readFileSync(new URL('../research/evidence/49-offtarget.json', import.meta.url), 'utf8'));
  assert.equal(d.aggregate.tasks_off_target, 0,
    '5 个任务都是 on-target——说明"改错文件"不普遍，只在特定情况下发生');
  assert.equal(d.aggregate.tasks, 5);
  // 越界证据必须留档
  assert.match(d.findings.escape_evidence.command, /^cd \/home/,
    '要保留那条越界命令作为证据');
  assert.match(d.findings.root_cause, /shell 工具不检查工作目录/);
});
