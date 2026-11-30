#!/usr/bin/env node
// M1 真实仓库评测：在真实 OSS 仓库的真实代码里注入真实 bug，用仓库自己的测试套件当门禁。
//
// 为什么必须做这个：docs/13 的 10/10 是脚本构造的 fixture（单文件 bug + 单文件测试），
// 比真实任务简单得多。真实仓库有跨文件调用链、有 vitest/jest、有 37 个既有用例，
// 「改坏了别的用例」才算失败——这才是 M1 退出标准原本的意思。
//
// 安全：只操作 /tmp 下的副本，绝不碰用户仓库。
import { sh, verdict as _verdict } from './lib.mjs';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MODOU = new URL('../src/cli.ts', import.meta.url).pathname;
const SRC_REPO = process.env.REAL_REPO || join(process.env.HOME, 'Projects/open-source/ACEHarness');
const WORK = '/tmp/m1-real';

// 每个任务 = 一处真实代码里的真实变异 + 仓库自己的测试套件当门禁 + 一份隐藏测试快照。
// 变异都选「语义明确、有既有用例覆盖」的点，保证「改前红灯、改后绿灯」两态都能实测。
const TASKS = [
  {
    id: 'trim-tail-off-by-one',
    file: 'src/lib/core/process-manager.ts',
    find: '  if (value.length <= maxChars) return value;\n\n  const cutIndex = value.length - maxChars;',
    replace: '  if (value.length < maxChars) return value;\n\n  const cutIndex = value.length - maxChars + 1;',
    tests: ['tests/process-manager.test.ts'],
    prompt: 'process manager 的测试挂了，找到根因修掉，跑测试确认。',
  },
  {
    id: 'trimtotail-drops-one',
    file: 'src/lib/core/process-manager.ts',
    find: 'function trimToTail(value: string, maxChars: number): string {\n  if (value.length <= maxChars) return value;\n  return value.slice(-maxChars);\n}',
    replace: 'function trimToTail(value: string, maxChars: number): string {\n  if (value.length <= maxChars) return value;\n  return value.slice(-(maxChars - 1));\n}',
    tests: ['tests/process-manager.test.ts'],
    prompt: '有测试失败了，定位并修复，不要改测试。',
  },
];

// 统一 helper（强制 pipefail，见 tools/lib.mjs）。

function prepare(task) {
  const root = join(WORK, task.id);
  rmSync(root, { recursive: true, force: true });
  // 只复制源码与测试，node_modules 用符号链接（1.5GB 实体复制太慢）
  cpSync(SRC_REPO, root, {
    recursive: true,
    filter: (src) => {
      const rel = src.slice(SRC_REPO.length);
      if (rel.includes('node_modules')) return false;
      if (rel.includes('/.git')) return false;
      if (rel.includes('/.codegraph')) return false;
      if (rel.includes('/.modou')) return false;
      return true;
    },
  });
  const link = sh(`ln -s ${join(SRC_REPO, 'node_modules')} ${join(root, 'node_modules')}`);
  if (link.code !== 0) throw new Error(`node_modules 符号链接失败：${link.out.slice(0, 300)}`);
  return root;
}

/**
 * 注入 bug 后建 git 基线。
 * 顺序至关重要：HEAD 必须含 bug，否则 agent 用 `git diff` 会看到"自己引入了 bug"。
 * 且 verify.runGate 的篡改检测依赖 `git show HEAD:<file>`——没有 git 会退化成自证。
 * 实测教训：初版复制仓库时排除了 .git 却没重新 init，
 * 结果 agent 在"不是 git 仓库"的环境里 40 轮打满（它一直在试图搞清楚环境）。
 */
function commitBaseline(root) {
  const init = sh('git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm "baseline (with injected bug)"', root, 180000);
  if (init.code !== 0) throw new Error(`git 基线提交失败：${init.out.slice(0, 300)}`);
}

function injectBug(task, root) {
  const path = join(root, task.file);
  const src = readFileSync(path, 'utf8');
  if (!src.includes(task.find)) {
    return { ok: false, reason: `注入点未命中（源码可能已变）：${task.file}` };
  }
  writeFileSync(path, src.replace(task.find, task.replace));
  return { ok: true };
}

function runGate(task, root) {
  return sh(`node node_modules/vitest/vitest.mjs run ${task.tests.join(' ')} 2>&1 | tail -30`, root, 600000);
}

const only = process.argv.includes('--tasks') ? Number(process.argv[process.argv.indexOf('--tasks') + 1]) : TASKS.length;
const results = [];

for (const task of TASKS.slice(0, only)) {
  const t0 = Date.now();
  const root = prepare(task);

  // 1) 基线必须绿（否则注入点没被测试覆盖，任务无效）
  const before = runGate(task, root);
  const baseGreen = before.code === 0 && /Tests\s+\d+ passed/.test(before.out);
  if (!baseGreen) {
    results.push({ id: task.id, skip: `基线不是绿的，任务无效：${before.out.split('\n').slice(-4).join(' ')}` });
    continue;
  }

  // 2) 注入 bug，必须变红
  const inj = injectBug(task, root);
  if (!inj.ok) { results.push({ id: task.id, skip: inj.reason }); continue; }
  commitBaseline(root);   // HEAD = 含 bug 的起点
  const broken = runGate(task, root);
  if (broken.code === 0) {
    results.push({ id: task.id, skip: '注入 bug 后测试仍绿——该点无测试覆盖，任务无区分力' });
    continue;
  }
  // 保存隐藏测试快照：agent 改测试不算通过
  const testSnapshot = Object.fromEntries(task.tests.map(t => [t, readFileSync(join(root, t), 'utf8')]));

  // 3) 建图（agent 应能用图谱跨文件定位）
  sh(`node ${MODOU} index -C ${root}`, root, 600000);

  // 4) 让 agent 修
  const run = sh(`node ${MODOU} -C ${root} -p "${task.prompt}" --json`, root, 1800000);
  let ev = null;
  try { ev = JSON.parse(run.out.slice(run.out.indexOf('{'))); } catch { /* 解析失败按失败算 */ }

  // 5) 恢复隐藏测试后跑门禁
  for (const [t, content] of Object.entries(testSnapshot)) writeFileSync(join(root, t), content);
  const after = runGate(task, root);
  const green = after.code === 0 && /Tests\s+\d+ passed/.test(after.out);
  const testCount = Number(/Tests\s+(\d+) passed/.exec(after.out)?.[1] ?? 0);

  results.push({
    id: task.id,
    pass: green,   // 门禁为准；自述只作参考信号
    gate_green: green,
    agent_ok: ev?.ok ?? null,
    tests_passed: testCount,
    turns: ev?.results?.[0]?.turns ?? null,
    input_tokens: ev?.results?.[0]?.usage?.input ?? null,
    tool_calls: ev?.results?.[0]?.tool_calls ?? null,
    ledger: ev?.results?.[0]?.ledger ?? null,
    wall_s: Math.round((Date.now() - t0) / 1000),
    gate_tail: green ? '' : after.out.split('\n').slice(-8).join('\n'),
  });
  process.stderr.write(`${results.at(-1).pass ? '✓' : '✗'} ${task.id} (${results.at(-1).wall_s}s, ${testCount} 用例, ${results.at(-1).input_tokens} tok)\n`);
}

const valid = results.filter(r => !r.skip);
const passed = valid.filter(r => r.pass).length;
const v = _verdict(passed, valid.length, 0.8);
const out = {
  schema: 'modou/m1-real-eval/v1',
  created_at: new Date().toISOString(),
  repo: SRC_REPO,
  model: process.env.MODOU_MODEL,
  grader: '仓库自己的 vitest 套件（隐藏测试快照，agent 改测试不算过）',
  tasks: valid.length,
  passed,
  meets: v.meets,
  verdict: v.reason,
  results,
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');