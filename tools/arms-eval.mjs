#!/usr/bin/env node
// 三臂对照：分离「longrun 机制」与「prompt 措辞」的效应。
//
// 起因（39 §3.2）：两臂试跑发现 B 臂（run long）比 A 臂（单 agent）便宜 70%，
// 但分不清是机制造成的还是措辞造成的——B 臂的执行器 prompt 里写了
// 「完成标准由外部验收器执行，你不需要自己跑」，agent 因此不跑测试。
//
// 三臂设计：
//   A  单 agent：给全部 intent 合成的一段 prompt，一次做完，不跑门禁
//   B  里程碑驱动：逐个 intent，走 longrun（注入块 + 检查点 + 每步 runGate 门禁）
//   C  同措辞对照：给与 B **逐字相同**的分步 prompt 序列，但**不走 longrun 机制**
//
// 于是：
//   B vs C  = 纯机制效应（措辞相同）
//   C vs A  = 纯措辞效应（机制相同 = 都没有）
//   B vs A  = 总效应
//
// 三臂都必须过**同一个总门禁**才计入配对。否则"省 token"可能只是"没做完"。
//
// 用法：
//   node tools/arms-eval.mjs [--tasks 3] [--rounds 1] [--arms ABC] [--json out.json]
import { readFileSync, writeFileSync, cpSync, rmSync, existsSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sh, exec } from './lib.mjs';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const MODOU = join(ROOT, 'src/cli.ts');
const FIXTURE = process.env.ARMS_FIXTURE || join(ROOT, 'research/fixtures/long-tasks.json');

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const N_TASKS = Number(arg('--tasks', 3));
const ROUNDS = Number(arg('--rounds', 1));
// 必须按逗号或空白分隔，不能 split('')——那会把 C1 拆成 C 和 1。
const ARMS = (arg('--arms', 'A,B,C')).toUpperCase().split(/[,\s]+/).filter(Boolean);
const JSON_OUT = arg('--json', null);
const DRY = process.argv.includes('--dry-run');

const spec = JSON.parse(readFileSync(FIXTURE, 'utf8'));
const SRC = process.env.REAL_REPO || join(process.env.HOME, 'Projects/open-source/ACEHarness');
const WORK = join(tmpdir(), 'arms-eval');

/** 每个臂拿到**逐字相同**的分步 prompt 序列——这是分离机制与措辞的关键。 */
function stepPrompts(task) {
  return task.milestones.map(m => [
    `# 当前里程碑：${m.id}`,
    ``,
    `## 这一步要做什么`,
    m.intent,
    ``,
    `## 完成标准`,
    ...m.accept.map(c => `- \`${c}\``),
  ].join('\n'));
}

/** A 臂：把全部步骤合成一段，一次做完。 */
function armAPrompt(task) {
  return [
    `# 任务：${task.id}`,
    ``,
    `按下面的顺序完成这几步。不要跳过任何一步。`,
    ``,
    ...task.milestones.flatMap((m, i) => [
      `## 第 ${i + 1} 步（${m.id}）`,
      m.intent,
      ``,
    ]),
    `## 完成标准`,
    `- \`${task.gate}\``,
    ``,
    `完成后调用 finish。`,
  ].join('\n');
}

function prepare(task) {
  // WORK 目录可能不存在（首次运行，或被手工清理过）——mkdtemp 不会自动建父目录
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
      const u = j.results?.[0]?.usage;
      return u ? { tokens: u.input + u.output, ok: !!j.ok } : null;
    } catch { return null; }
  };
  const first = out.indexOf('{');
  if (first >= 0) { const r = tryParse(out.slice(first)); if (r) return r; }
  const marks = [...out.matchAll(/^\{/gm)];
  if (marks.length) { const r = tryParse(out.slice(marks.at(-1).index)); if (r) return r; }
  return { tokens: null, ok: false };
};

/**
 * C1 臂：N 次**独立** CLI 调用（每步冷启动）。
 *
 * 保留它是为了并排对照：40 §1.1 发现 C 臂换实现后结论差 3 倍，
 * 但那两组数来自两次独立运行，不是同一次实验里并排测的。
 * 加 C1 后可以在同一批任务、同一时间窗口里对齐比较。
 */
function runC1(root, task) {
  let tokens = 0, allOk = true, misses = 0;
  for (const p of stepPrompts(task)) {
    const r = exec('node', [MODOU, '-C', root, '-p', p, '--json'], { cwd: root, timeoutMs: 1_800_000 });
    const u = parseUsage(r.out);
    if (u.tokens == null) { misses++; allOk = false; continue; }
    tokens += u.tokens;
    allOk = allOk && u.ok;
  }
  return { tokens: misses === task.milestones.length ? null : tokens, ok: allOk, usage_misses: misses };
}

/** A 臂：一次跑完全部步骤，不逐步入门禁。 */
function runA(root, task) {
  // 必须用 exec（数组传参）而不是 sh：prompt 里的反引号/$() 会被 bash 解释。
  // 实测事故：prompt 含 `node test.js`，经 sh() 后被当成命令替换，A 臂调用失败。
  const r = exec('node', [MODOU, '-C', root, '-p', armAPrompt(task), '--json'], { cwd: root, timeoutMs: 3_600_000 });
  const u = parseUsage(r.out);
  if (u.tokens == null) {
    // 解析失败时必须留证据：否则只能看到 tok=-，无从判断是 CLI 失败还是格式变化
    process.stderr.write(`    [A 诊断] code=${r.code} out_len=${r.out.length} 尾部=${JSON.stringify(r.out.slice(-200))}\n`);
  }
  return u;
}

/**
 * C 臂：与 B **逐字相同**的分步 prompt，无 longrun 机制。
 *
 * **用同一进程的多轮会话，不是 N 次独立 CLI 调用。**
 * 第一版用独立调用，每步都冷启动（重读源码、重建上下文），于是 C 臂多付了一份
 * 「进程冷启动惩罚」——那与实验变量（机制 vs 措辞）无关，是第二个变量。
 * 实测后果：C 臂墙钟是 A 臂的 1.2–10 倍，把「措辞效应」污染成了
 * 「措辞效应 + 冷启动惩罚」。
 *
 * 用 `--steps-file` 后上下文自然累积，C 臂才是干净的「分步但无机制」对照。
 */
function runC(root, task) {
  const stepsFile = join(root, '.c-steps.json');
  writeFileSync(stepsFile, JSON.stringify(stepPrompts(task)));
  const r = exec('node', [MODOU, '-C', root, '--steps-file', stepsFile, '--json'], { cwd: root, timeoutMs: 3_600_000 });
  const tryParse = (s) => {
    try { return JSON.parse(s); } catch { return null; }
  };
  const j = tryParse(r.out) ?? (() => {
    const m = [...r.out.matchAll(/^\{/gm)];
    return m.length ? tryParse(r.out.slice(m.at(-1).index)) : null;
  })();
  if (!j?.results) return { tokens: null, ok: false, usage_misses: task.milestones.length };
  let tokens = 0, misses = 0, allOk = true;
  for (const x of j.results) {
    if (!x.usage) { misses++; allOk = false; continue; }
    tokens += x.usage.input + x.usage.output;
    allOk = allOk && x.ok;
  }
  return { tokens: misses === j.results.length ? null : tokens, ok: allOk, usage_misses: misses };
}

/** B 臂：走 longrun（注入块 + 检查点 + 每步 runGate）。 */
function runB(root, task) {
  const taskFile = join(root, '.arms-task.json');
  writeFileSync(taskFile, JSON.stringify({
    runId: `arms-${task.id}`,
    goal: task.id,
    milestones: task.milestones.map(m => ({ id: m.id, intent: m.intent, accept: m.accept })),
    budget: { tokens: 2_000_000, minutes: 120 },
  }, null, 2));
  const r = sh(`node ${MODOU} -C ${JSON.stringify(root)} run long ${JSON.stringify(taskFile)}`, root, 3_600_000);
  let tokens = null;
  try {
    const ev = readFileSync(join(root, '.run', `arms-${task.id}`, 'events.jsonl'), 'utf8');
    const m = [...ev.matchAll(/"note":"executor ok=\w+ tokens=(\d+)"/g)];
    if (m.length) tokens = m.reduce((a, x) => a + Number(x[1]), 0);
  } catch { /* 拿不到就 null，不猜 */ }
  return { tokens, ok: r.code === 0 };
}

/** 总门禁：三臂都必须过它，且**必须有实际改动**（防"什么都不做也过"）。 */
function gate(root, task) {
  const r = sh(task.gate, root, 900_000);
  const ok = r.code === 0 && /Tests\s+\d+ passed/.test(r.out);
  // diff 非空检查：任务都是重构类，不动文件也可能过门禁
  const diff = sh('git add -A && git diff --cached --stat HEAD', root, 60_000);
  const changed = diff.out.trim().length > 0;
  return { ok, changed, out: r.out.slice(-200) };
}

// ── 主流程 ────────────────────────────────────────────
if (DRY) {
  console.log(JSON.stringify({
    arms: ARMS, tasks: spec.tasks.slice(0, N_TASKS).map(t => ({ id: t.id, milestones: t.milestones.length })),
    planned_runs: spec.tasks.slice(0, N_TASKS).length * ROUNDS * ARMS.length,
  }, null, 2));
  process.exit(0);
}
if (!existsSync(SRC)) { process.stderr.write(`源仓库不存在：${SRC}\n`); process.exit(2); }

const rows = [];
for (let round = 1; round <= ROUNDS; round++) {
  for (const task of spec.tasks.slice(0, N_TASKS)) {
    const res = {};
    for (const arm of ARMS) {
      const t0 = Date.now();
      let root;
      try {
        root = prepare(task);
        res[arm] = arm === 'A' ? runA(root, task)
          : arm === 'B' ? runB(root, task)
          : arm === 'C1' ? runC1(root, task)
          : runC(root, task);
        // 总门禁对三臂一视同仁
        const g = gate(root, task);
        res[arm].gate_ok = g.ok;
        res[arm].changed = g.changed;
        res[arm].wall_s = Math.round((Date.now() - t0) / 1000);
      } catch (e) {
        res[arm] = { tokens: null, ok: false, gate_ok: false, changed: false, error: String(e.message).slice(0, 100) };
      } finally {
        if (root) rmSync(root, { recursive: true, force: true });
      }
      const x = res[arm];
      process.stderr.write(`  ${arm} ${task.id} r${round}: tok=${x.tokens ?? '-'} gate=${x.gate_ok ? '✓' : '✗'} diff=${x.changed ? '✓' : '✗'} ${x.wall_s ?? '-'}s\n`);
    }
    // 只有**三臂都过总门禁且都有实际改动**才构成有效配对
    const valid = ARMS.every(a => res[a]?.gate_ok && res[a]?.changed && res[a]?.tokens != null);
    rows.push({ task: task.id, round, arms: res, valid_pair: valid });
  }
}

// ── 统计 ──────────────────────────────────────────────
const validRows = rows.filter(r => r.valid_pair);
const paired = (x, y) => validRows
  .filter(r => r.arms[x]?.tokens && r.arms[y]?.tokens)
  .map(r => Math.log(r.arms[y].tokens / r.arms[x].tokens));
const describe = (xs) => {
  const n = xs.length;
  if (!n) return null;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1)) : null;
  return { n, geomean: +Math.exp(mean).toFixed(3), mean_log: +mean.toFixed(4), sd_log: sd === null ? null : +sd.toFixed(4) };
};

const out = {
  schema: 'modou/arms-eval/v1',
  created_at: new Date().toISOString(),
  purpose: 'separate longrun mechanism effect (B vs C) from prompt-wording effect (C vs A)',
  arms: spec.arms,
  fixture: 'research/fixtures/long-tasks.json',
  planned: rows.length,
  valid: validRows.length,
  // 三条对比：每条都是一个配对 log 比
  contrasts: {
    // B vs C：措辞相同，只有机制不同 → 这是本次最想要的数字
    mechanism_B_over_C: describe(paired('C', 'B')),
    // C vs A：机制相同（都没有），只有措辞不同
    wording_C_over_A: describe(paired('A', 'C')),
    // B vs A：总效应
    total_B_over_A: describe(paired('A', 'B')),
    // C 臂实现的并排对照：C1（独立调用）vs C（多轮会话）
    // 这是 40 §1.1 那个「换实现结论差 3 倍」的同批验证
    c_arm_implementation: describe(paired('C1', 'C')),
  },
  rows,
};
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');

process.stderr.write(`\n=== 有效配对 ${validRows.length}/${rows.length} ===\n`);
for (const [k, v] of Object.entries(out.contrasts)) {
  if (!v) { process.stderr.write(`${k}: 无有效配对\n`); continue; }
  process.stderr.write(`${k.padEnd(20)} n=${v.n} 几何均值=${v.geomean} sd(log)=${v.sd_log ?? '-'}\n`);
}
process.stdout.write(JSON.stringify({ ...out, rows: undefined }, null, 2) + '\n');
