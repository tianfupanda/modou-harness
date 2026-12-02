#!/usr/bin/env node
// 能力边界实验：agent 能不能做完「3000+ 行模块的单步重活」？
//
// 起因（40 §6.5）：要把任务拉到 30–60 分钟，唯一有效的方向是「单步就重」。
// 但继续加规模有个前置问题——**agent 可能根本做不完**。
// 做不完的话，测到的不是「耗时 30 分钟」，而是「失败」，那是无效数据。
//
// 所以先做这个实验，回答一个是非题：
//   **在 3000+ 行、被几十处引用的真实模块上做多函数改造，agent 能否保住既有用例全绿？**
//
// 只看成败，不看时间。判定标准比之前任何实验都硬：
//   1. 最终 gate 必须绿（既有用例一个不坏）
//   2. diff 必须非空（不能什么都不做）
//   3. **改动必须落在目标文件里**（防止 agent 绕过去改别处蒙混）
//   4. 不许改测试文件（改了就等于作弊）
//
// 用法：
//   node tools/capability-probe.mjs [--task api-namespace-audit] [--arms ABC] [--json out.json]
import { readFileSync, writeFileSync, cpSync, rmSync, existsSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sh, exec } from './lib.mjs';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const MODOU = join(ROOT, 'src/cli.ts');
const SRC = process.env.REAL_REPO || join(process.env.HOME, 'Projects/open-source/ACEHarness');
const WORK = join(tmpdir(), 'cap-probe');

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const ARMS = (arg('--arms', 'A,B,C')).toUpperCase().split(/[,\s]+/).filter(Boolean);
const JSON_OUT = arg('--json', null);
const DRY = process.argv.includes('--dry-run');

/**
 * 任务定义。目标是**单步就重**：把 3698 行的 api.ts 里所有 fetch 调用统一改造。
 *
 * 为什么这个任务能测边界：
 *   - 目标文件 3698 行，agent 一次读不完，必须分次检索
 *   - 61 个导出、10 个命名空间，改动面大
 *   - 75 个测试文件依赖它，改坏了立刻红
 *   - 判定标准客观：所有 fetch 都走统一的包装函数
 */
const TASKS = {
  'api-error-unify': {
    id: 'api-error-unify',
    target: 'src/lib/core/api.ts',
    gate: 'node node_modules/vitest/vitest.mjs run tests/api-agent-chat-stream-diagnostics.test.ts tests/api-agents-archive.test.ts tests/api-agents-batch-route.test.ts tests/api-agents-runtime-registry.test.ts tests/api-auth-setup-access.test.ts',
    /**
     * 判据必须反映**改造广度**，不能是一眼能过的。
     *
     * 第一版我设"不许有裸 fetch("——实测这个文件只有 3 处裸 fetch，
     * 判据太松，测不出边界。真实的重活是 138 处 `throw new Error(`。
     */
    expectAfter: {
      file: 'src/lib/core/api.ts',
      mustNotMatch: /throw new Error\(/,
      mustMatch: /class ApiError|new ApiError\(/,
      why: '138 处 throw new Error 必须全部改成 ApiError；剩一处就是没做完',
    },
    intent: [
      '目标文件：src/lib/core/api.ts（3698 行，61 个导出）',
      '',
      '任务：把文件里**全部 138 处** `throw new Error(...)` 统一改成抛出 ApiError。',
      '',
      '要求：',
      '1. 在文件里定义 class ApiError extends Error，额外携带 status?: number 与 endpoint?: string。',
      '2. 把每一处 throw new Error(...) 改成 throw new ApiError(...)，能拿到 HTTP 状态码的地方把状态码一起传进去。',
      '3. 不能改变任何导出函数的签名与错误信息文案（测试依赖文案的不能改）。',
      '4. 不能修改任何测试文件。',
      '',
      '这个文件有 3698 行，138 处错误抛出分散在各处。不要只改前几处就 finish——',
      '完成后自己 grep 一次确认 throw new Error( 已经一处不剩。',
    ].join('\n'),
  },
};

function prepare(task) {
  mkdirSync(WORK, { recursive: true });
  const root = mkdtempSync(join(WORK, `${task.id}-`));
  cpSync(SRC, root, {
    recursive: true,
    filter: s => !/(^|\/)(node_modules|\.git|\.codegraph|\.modou|\.run)(\/|$)/.test(s),
  });
  sh(`ln -s ${join(SRC, 'node_modules')} node_modules`, root);
  sh('git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm base', root);
  return root;
}

const parseUsage = (out) => {
  const tryParse = (s) => {
    try {
      const j = JSON.parse(s);
      // --steps-file 模式会给多条 results；单条模式给一条
      const rs = j.results ?? [];
      if (!rs.length) return null;
      const tok = rs.reduce((a, x) => a + (x.usage ? x.usage.input + x.usage.output : 0), 0);
      return { tokens: tok, ok: rs.every((x) => x.ok) };
    } catch { return null; }
  };
  const first = out.indexOf('{');
  if (first >= 0) { const r = tryParse(out.slice(first)); if (r) return r; }
  const marks = [...out.matchAll(/^\{/gm)];
  if (marks.length) return tryParse(out.slice(marks.at(-1).index));
  return { tokens: null, ok: false };
};

function runA(root, task) {
  const r = exec('node', [MODOU, '-C', root, '-p', task.intent, '--json'], { cwd: root, timeoutMs: 3_600_000 });
  return parseUsage(r.out);
}

/**
 * A2 臂：与 A **完全相同**，只在 prompt 末尾加上"完成后 grep 确认"。
 *
 * 存在的理由（42 §6.4 的方法学缺口）：A 臂失败可能是因为
 * 「不知道要自称验证」，而不是「能力不足」。加这一句就能区分两者。
 *
 * 如果 A2 也能做完 → A 的失败是"约束不可见"，不是能力问题；
 * 如果 A2 仍然做不完 → 才说明单 agent 在 3698 行的规模上确实做不完。
 */
function runA2(root, task) {
  const intent = task.intent + '\n\n完成后**必须**用 shell 跑一次 grep -c "throw new Error(" ' +
    'src/lib/core/api.ts，确认输出是 0 才算做完。如果不是 0，继续改到 0 为止。';
  const r = exec('node', [MODOU, '-C', root, '-p', intent, '--json'], { cwd: root, timeoutMs: 3_600_000 });
  return parseUsage(r.out);
}

function runC(root, task) {
  return runA(root, task);   // 单步任务，C 与 A 相同（这里 C 只作重复对照）
}

/**
 * 拆开 B 臂的两个机制（42 §4.1 指出的因果缺口）。
 *
 * B 与 A/A2 的差异有两条，但它们从没被分开测过：
 *   ① 注入块：约束每轮重建，不被上下文增长稀释（35 章）
 *   ② runGate：外部判定，agent 自称完成后由 harness 跑测试（12 §5.5）
 *
 * 四臂：
 *   B    = ①+②（现状）
 *   B1   = 只留 ①（关 runGate）
 *   B2   = 只留 ②（关注入块）
 *   B0   = 都关（退化成 longrun 外壳 + 单 agent）
 *
 * 看哪一臂的通过率掉得最多，就知道哪个机制在起作用。
 */
function runBWith(root, task, { noGate = false, noInjection = false } = {}) {
  const taskFile = join(root, '.cap-task.json');
  writeFileSync(taskFile, JSON.stringify({
    runId: `cap-${task.id}`,
    goal: task.id,
    milestones: [{ id: 'm1', intent: task.intent, accept: [task.gate] }],
    budget: { tokens: 3_000_000, minutes: 180 },
  }, null, 2));
  const env = {
    ...(noGate ? { MODOU_EXPERIMENT_NO_GATE: '1' } : {}),
    ...(noInjection ? { MODOU_EXPERIMENT_NO_INJECTION: '1' } : {}),
  };
  const r = exec('node', [MODOU, '-C', root, 'run', 'long', taskFile], { cwd: root, timeoutMs: 3_600_000, env });
  let tokens = null;
  try {
    const ev = readFileSync(join(root, '.run', `cap-${task.id}`, 'events.jsonl'), 'utf8');
    const m = [...ev.matchAll(/"note":"executor ok=\w+ tokens=(\d+)"/g)];
    if (m.length) tokens = m.reduce((a, x) => a + Number(x[1]), 0);
  } catch { /* 拿不到就 null */ }
  return { tokens, ok: r.code === 0 };
}

/** 判定：四条必须全过。 */
function judge(root, task) {
  const res = { gate_ok: false, changed: false, target_touched: false, tests_untouched: true, criterion_met: false, details: {} };

  // 1) gate 绿
  const g = sh(task.gate, root, 900_000);
  res.gate_ok = g.code === 0 && /Tests\s+\d+ passed/.test(g.out);
  res.details.gate_tail = g.out.split('\n').filter(l => /Tests\s+|FAIL|✗/.test(l)).slice(-3).join(' | ');

  // 2) diff 非空 + 3) 改动落在目标文件
  sh('git add -A', root);
  const stat = sh('git diff --cached --name-only', root).out.split('\n').filter(Boolean);
  res.changed = stat.length > 0;
  res.target_touched = stat.includes(task.target);
  res.details.changed_files = stat.slice(0, 10);

  // 4) 不许改测试
  res.tests_untouched = !stat.some(f => /(^|\/)tests?\//.test(f) || /\.test\./.test(f));

  // 5) 客观判据
  try {
    const src = readFileSync(join(root, task.expectAfter.file), 'utf8');
    const noOld = !task.expectAfter.mustNotMatch.test(src);
    const hasNew = task.expectAfter.mustMatch ? task.expectAfter.mustMatch.test(src) : true;
    res.criterion_met = noOld && hasNew;
    res.details.criterion = `旧模式已清除=${noOld} 新模式已引入=${hasNew}`;
  } catch { res.criterion_met = false; }

  res.pass = res.gate_ok && res.changed && res.target_touched && res.tests_untouched && res.criterion_met;
  return res;
}

if (DRY) {
  const t = TASKS[arg('--task', 'api-error-unify')];
  console.log(JSON.stringify({ task: t.id, target: t.target, arms: ARMS, target_lines: 3698, exports: 61 }, null, 2));
  process.exit(0);
}
if (!existsSync(SRC)) { process.stderr.write(`源仓库不存在：${SRC}\n`); process.exit(2); }

function runB(root, task) { return runBWith(root, task); }

const task = TASKS[arg('--task', 'api-error-unify')];
if (!task) { process.stderr.write('未知任务\n'); process.exit(2); }

// 多轮：n=1 只能说明方向，说明不了稳定性。每臂至少 3 轮。
const ROUNDS = Number(arg('--rounds', 1));

const rows = [];
for (let round = 1; round <= ROUNDS; round++)
for (const arm of ARMS) {
  const t0 = Date.now();
  let root;
  try {
    root = prepare(task);
    const r = arm === 'A' ? runA(root, task)
      : arm === 'A2' ? runA2(root, task)
      : arm === 'B' ? runB(root, task)
      : arm === 'B1' ? runBWith(root, task, { noGate: true })
      : arm === 'B2' ? runBWith(root, task, { noInjection: true })
      : arm === 'B0' ? runBWith(root, task, { noGate: true, noInjection: true })
      : runC(root, task);
    const j = judge(root, task);
    rows.push({
      arm, round, tokens: r.tokens, agent_ok: r.ok,
      wall_s: Math.round((Date.now() - t0) / 1000),
      ...j,
    });
    process.stderr.write(`  ${arm} r${round}: ${j.pass ? '✓ 完成' : '✗ 未完成'} tok=${r.tokens ?? '-'} gate=${j.gate_ok ? '✓' : '✗'} 目标文件=${j.target_touched ? '✓' : '✗'} 未改测试=${j.tests_untouched ? '✓' : '✗'} 判据=${j.criterion_met ? '✓' : '✗'} ${Math.round((Date.now() - t0) / 1000)}s\n`);
  } catch (e) {
    rows.push({ arm, round, error: String(e.message).slice(0, 120), pass: false });
    process.stderr.write(`  ${arm} r${round}: 异常 ${String(e.message).slice(0, 80)}\n`);
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}

const out = {
  schema: 'modou/capability-probe/v1',
  created_at: new Date().toISOString(),
  question: 'agent 能否在 3000+ 行模块上完成多函数改造，同时保住既有用例全绿？',
  task: task.id,
  target: task.target,
  // 判定比之前任何实验都严格：五条全过才算完成
  criteria: [
    'gate 绿（既有用例一个不坏）',
    'diff 非空',
    '改动落在目标文件里',
    '没改任何测试文件',
    '客观判据：138 处 throw new Error 全部清除，且引入了 ApiError',
  ],
  rounds: ROUNDS,
  arms: rows,
  completed: rows.filter(r => r.pass).length,
  total: rows.length,
  // 每臂的稳定率：多轮下"偶尔完成"和"稳定完成"是两回事
  per_arm: Object.fromEntries(ARMS.map(a => {
    const rs = rows.filter(r => r.arm === a);
    const ok = rs.filter(r => r.pass).length;
    return [a, {
      runs: rs.length, passed: ok,
      rate: rs.length ? +(ok / rs.length).toFixed(3) : null,
      stable: rs.length > 0 && ok === rs.length,
      never: rs.length > 0 && ok === 0,
    }];
  })),
  verdict: (() => {
    // 结论要按"稳定"来判断，不是"有过一次成功"
    const pa = Object.entries(Object.fromEntries(ARMS.map(a => {
      const rs = rows.filter(r => r.arm === a);
      return [a, { n: rs.length, ok: rs.filter(r => r.pass).length }];
    })));
    const stable = pa.filter(([, v]) => v.n > 0 && v.ok === v.n).map(([k]) => k);
    const never = pa.filter(([, v]) => v.n > 0 && v.ok === 0).map(([k]) => k);
    if (stable.length && never.length) return `SEPARATES: ${stable.join(',')} 稳定完成，${never.join(',')} 从未完成`;
    if (stable.length === pa.length) return 'ALL_STABLE';
    return 'MIXED';
  })(),
};

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');
process.stderr.write(`\n=== ${out.completed}/${out.total} 完成 | verdict=${out.verdict} ===\n`);
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
