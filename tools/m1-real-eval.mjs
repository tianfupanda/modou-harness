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
  // 全部经 tools/find-mutants.mjs 筛选，7/7 DISCRIMINATING（跨 5 模块 / 24–159 行）。
  // 未筛选的变异点会 produce skip，而 skip 会让通过率变成 0/0 的假达标。
  {
    id: 'engcfg-skills-subdir',
    file: 'src/lib/engines/engine-config.ts',
    find: "return `${getEngineConfigDir(engineType)}/skills`;",
    replace: "return `${getEngineConfigDir(engineType)}/skill`;",
    tests: ['tests/engine-config.test.ts'],
    prompt: '引擎配置的测试挂了，找到根因修掉，跑测试确认。不要改测试文件。',
  },
  {
    id: 'engcfg-shared-dir',
    file: 'src/lib/engines/engine-config.ts',
    find: "export const SHARED_AGENT_CONFIG_DIR = '.agents';",
    replace: "export const SHARED_AGENT_CONFIG_DIR = '.agent';",
    tests: ['tests/engine-config.test.ts'],
    prompt: '有测试失败了，定位并修复，不要改测试。',
  },
  {
    id: 'slash-sdk-strip',
    file: 'src/lib/chat/engine-slash-command.ts',
    find: ".replace(/-sdk$/, '')",
    replace: ".replace(/-sdkx$/, '')",
    tests: ['tests/engine-slash-command.test.ts'],
    prompt: '斜杠命令归一化的测试挂了，找到根因修复。',
  },
  {
    id: 'wfc-entry-bool',
    file: 'src/lib/chat/workflow-creator-entry.ts',
    find: 'export function isAiWorkflowCreatorAction(input: unknown): boolean {',
    replace: 'export function isAiWorkflowCreatorAction(input: unknown): boolean { return false; }\nfunction _unused(input: unknown): boolean {',
    tests: ['tests/workflow-creator-entry.test.ts'],
    prompt: '工作流创建入口的判断有 bug，测试挂了，修好它。',
  },
  {
    id: 'patchitem-validate',
    file: 'src/lib/ai/workflow-patch-items.ts',
    find: 'export function validateWorkflowPatchItem(',
    replace: 'export function validateWorkflowPatchItem_(',
    tests: ['tests/workflow-patch-items.test.ts'],
    prompt: 'workflow patch 的校验函数有问题，测试失败，定位并修复。',
  },
  {
    id: 'selfupd-at-shorthand',
    file: 'src/lib/core/self-update.ts',
    find: "if (/^@[^/]+$/.test(trimmed)) return trimmed.slice(1);",
    replace: "if (/^@[^/]+$/.test(trimmed)) return trimmed;",
    tests: ['tests/self-update.test.ts'],
    prompt: '自更新模块的测试挂了，定位并修复，跑测试确认。',
  },
  {
    id: 'selfupd-slice-offset',
    file: 'src/lib/core/self-update.ts',
    find: 'normalizedTarget.slice(packageName.length + 1)',
    replace: 'normalizedTarget.slice(packageName.length)',
    tests: ['tests/self-update.test.ts'],
    prompt: 'npm 包版本解析有 bug，测试失败，修好并验证。',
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
// 重复轮数。单轮是点估计，无法算 CI；每任务 ≥3 次才能报"成功率"。
// 成本参考：7 任务 × 1 轮 ≈ 46 万 token / 23 分钟。
const rounds = process.argv.includes('--rounds') ? Number(process.argv[process.argv.indexOf('--rounds') + 1]) : 1;
const results = [];

for (let round = 1; round <= rounds; round++)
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
  // --json 契约：stdout 必须只有一份 JSON（进度走 stderr）。
  // 但 lib.mjs 在命令非零退出时把 stderr 拼在 stdout **前面**，于是 indexOf('{')
  // 可能落在错误位置。所以先取**最后一个**以行首 { 开头的块来解析，并在失败时
  // 记录原因——之前是 catch 里静默忽略，导致 4/21 条记录 agent_ok/tokens 恒为 null，
  // 成本被低估而看不出来（与 25 章那批"静默失效"同源）。
  let ev = null, parseErr = null;
  try {
    ev = JSON.parse(run.out.slice(run.out.indexOf('{')));
  } catch (e) {
    parseErr = `首块解析失败: ${e.message.slice(0, 80)}；stdout 长度 ${run.out.length}，exit ${run.code}`;
    // 退化尝试：从最后一个行首 "{" 起解析
    const m = [...run.out.matchAll(/^\{/gm)].pop();
    if (m) {
      try { ev = JSON.parse(run.out.slice(m.index)); parseErr = null; }
      catch (e2) { parseErr += `；末块也失败: ${e2.message.slice(0, 80)}`; }
    }
  }

  // 5) 恢复隐藏测试后跑门禁
  for (const [t, content] of Object.entries(testSnapshot)) writeFileSync(join(root, t), content);
  const after = runGate(task, root);
  const green = after.code === 0 && /Tests\s+\d+ passed/.test(after.out);
  const testCount = Number(/Tests\s+(\d+) passed/.exec(after.out)?.[1] ?? 0);

  results.push({
    id: task.id,
    round,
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
    // 解析失败必须留痕：否则 tokens/turns 静默为 null，成本被低估且无从察觉
    agent_parse_error: parseErr,
  });
  process.stderr.write(`${results.at(-1).pass ? '✓' : '✗'} ${task.id} (${results.at(-1).wall_s}s, ${testCount} 用例, ${results.at(-1).input_tokens} tok)\n`);
}

const valid = results.filter(r => !r.skip);
const passed = valid.filter(r => r.pass).length;
const v = _verdict(passed, valid.length, 0.8);

// 按任务聚合：单轮是点估计，多轮才能看稳定性
const byTask = {};
for (const r of valid) {
  const b = byTask[r.id] ??= { id: r.id, n: 0, pass: 0, runs: [] };
  b.n++; b.pass += r.pass ? 1 : 0; b.runs.push(r.pass ? 1 : 0);
}
// Wilson 95% CI（比例的小样本标准做法，二项正态近似在 n 小时不可靠）
const wilson = (k, n) => {
  if (!n) return null;
  const z = 1.959963984540054, p = k / n;
  const d = 1 + z * z / n;
  const c = p + z * z / (2 * n);
  const s = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [+((c - s) / d).toFixed(3), +((c + s) / d).toFixed(3)];
};
const perTask = Object.values(byTask).map(b => ({
  id: b.id, runs: b.n, passed: b.pass,
  rate: +(b.pass / b.n).toFixed(3),
  wilson95: wilson(b.pass, b.n),
  unstable: b.pass > 0 && b.pass < b.n,   // 有时过有时不过 = 不稳定
}));
const unstableTasks = perTask.filter(t => t.unstable);
// 总体稳定率：把"每任务多轮"当成一个整体看，比 passed/valid 更保守
// （后者把同一任务的多次运行当独立样本，会高估确定性）。
const totalRuns = perTask.reduce((a, t) => a + t.runs, 0);
const totalPass = perTask.reduce((a, t) => a + t.passed, 0);
const out = {
  schema: 'modou/m1-real-eval/v1',
  created_at: new Date().toISOString(),
  repo: SRC_REPO,
  model: process.env.MODOU_MODEL,
  grader: '仓库自己的 vitest 套件（隐藏测试快照，agent 改测试不算过）',
  rounds,
  tasks: valid.length,
  passed,
  meets: v.meets,
  verdict: v.reason,
  // 这三项之前算了却不进输出——28 章声称有 per-task 稳定率，实际 JSON 里读不到。
  // 与 25 §5.1「有库无入口」同类：算出来没有出口 = 等于没算。
  per_task: perTask,
  unstable_tasks: unstableTasks.map(t => t.id),
  // 自述 JSON 解析失败的条数。>0 说明成本数字（tokens/turns）不可信，
  // 但**通过率仍然有效**——判定只看门禁。
  agent_parse_errors: results.filter(r => r.agent_parse_error).length,
  overall: {
    runs: totalRuns,
    passed: totalPass,
    rate: totalRuns ? +(totalPass / totalRuns).toFixed(3) : null,
    wilson95: wilson(totalPass, totalRuns),
  },
  results,
};

const jsonPath = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;
if (jsonPath) {
  writeFileSync(jsonPath, JSON.stringify(out, null, 2) + '\n');
  // 摘要走 stderr，标准输出仍给完整 JSON（保持既有下游兼容）
  process.stderr.write(`\n写入 ${jsonPath}\n`);
  process.stderr.write(`总结：${totalPass}/${totalRuns} 次通过（rate ${out.overall.rate}，Wilson ${JSON.stringify(out.overall.wilson95)}），不稳定任务 ${unstableTasks.length} 个\n`);
}
process.stdout.write(JSON.stringify(out, null, 2) + '\n');