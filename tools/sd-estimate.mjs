#!/usr/bin/env node
// 估 longrun 场景下的 sd（38 章 §10 指出的缺口）。
//
// 为什么必须先做这个：阶段 1 的 n=57 用的是 sdLog=1.087，而那个 sd 测的是
// **图 vs grep**，不是**有/无 longrun**。两者方差来源不同，套用可能差很远。
// 不说这一步，n=164 也只是假精确。
//
// **本实验的目标是估 sd，不是检测效应。** 这两件事的样本量要求差一个数量级：
//   估 sd：n=12–20 就够（sd 的 CI 由 n 决定，n=20 时约 1.5 倍宽）
//   检 1.5× 效应：n=57–164（取决于 sd 真值）
// 所以这里跑小样本是**对的**，不是偷工减料。
//
// 两臂设计：
//   A = 单 agent（`modou -p`），不做里程碑，不注入上下文
//   B = `modou run long`，里程碑执行器 + 注入块 + 检查点
// 同题、同副本、同模型，配对。
//
// 用法：
//   node tools/sd-estimate.mjs --tasks 7 --rounds 2 [--json out.json]
import { readFileSync, writeFileSync, cpSync, rmSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sh, exec } from './lib.mjs';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const MODOU = join(ROOT, 'src/cli.ts');
const SRC_REPO = process.env.REAL_REPO || join(process.env.HOME, 'Projects/open-source/ACEHarness');
const WORK = join(tmpdir(), 'sd-est');

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const N_TASKS = Number(arg('--tasks', 7));
const ROUNDS = Number(arg('--rounds', 2));
const JSON_OUT = arg('--json', null);
const DRY = process.argv.includes('--dry-run');

// 复用 m1-real-eval 的任务集（已筛选为 DISCRIMINATING）
// 任务定义在 m1-real-eval.mjs 里，find/replace 可能用单引号也可能用双引号。
// 用"逐行扫描 + 按字段收集"而不是一个大正则——后者对引号/转义的组合太脆
// （实测第一版只解析出 4/7 个，因为 find 用单引号时匹配不上）。
const evalSrc = readFileSync(join(ROOT, 'tools/m1-real-eval.mjs'), 'utf8');
const TASKS = [];
{
  let cur = null;
  for (const line of evalSrc.split('\n')) {
    const m = /^\s{4}(\w+): (.*?),?$/.exec(line);
    if (!m) continue;
    const [, k, raw] = m;
    let v;
    if (raw.startsWith("'") || raw.startsWith('"')) {
      try { v = JSON.parse(raw.startsWith("'") ? `"${raw.slice(1, -1).replace(/"/g, '\\"')}"` : raw); }
      catch { v = raw.slice(1, -1); }
    } else if (raw.startsWith('[')) {
      v = [...raw.matchAll(/'([^']*)'|"([^"]*)"/g)].map(x => x[1] ?? x[2]);
    } else continue;
    if (k === 'id') { cur = { id: v }; TASKS.push(cur); }
    else if (cur && k !== 'id') cur[k] = v;
  }
}

if (!TASKS.length) {
  process.stderr.write('无法从 m1-real-eval.mjs 解析任务集\n');
  process.exit(2);
}

/** 准备一个隔离副本，注入变异（两臂必须从**完全相同**的起点开始）。 */
function prepare(task) {
  const root = join(WORK, task.id);
  rmSync(root, { recursive: true, force: true });
  cpSync(SRC_REPO, root, {
    recursive: true,
    filter: s => !/(^|\/)(node_modules|\.git|\.codegraph|\.modou|\.run)(\/|$)/.test(s),
  });
  sh(`ln -s ${join(SRC_REPO, 'node_modules')} node_modules`, root);
  const p = join(root, task.file);
  const src = readFileSync(p, 'utf8');
  if (!src.includes(task.find)) throw new Error(`${task.id}: 变异点未命中`);
  writeFileSync(p, src.replace(task.find, task.replace));
  sh('git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm base', root);
  return root;
}

/** A 臂：单 agent，不做任何长期机制。 */
function runArmA(root, task) {
  // exec（数组传参）：prompt 里的反引号/$() 不能被 shell 解释
  const r = exec('node', [MODOU, '-C', root, '-p', task.prompt, '--json'], { cwd: root, timeoutMs: 1_800_000 });
  return parseUsage(r.out);
}

/** B 臂：里程碑驱动（注入块 + 执行器 + 检查点）。 */
function runArmB(root, task) {
  // 一个里程碑 = 整个任务。多里程碑留给阶段 1 的真实长任务。
  const taskFile = join(root, '.sd-task.json');
  writeFileSync(taskFile, JSON.stringify({
    runId: `sd-${task.id}`,
    goal: task.prompt,
    milestones: [{
      id: 'm1',
      intent: task.prompt,
      accept: [`node node_modules/vitest/vitest.mjs run ${task.tests.join(' ')}`],
    }],
    budget: { tokens: 500_000, minutes: 30 },
  }, null, 2));
  const r = sh(`node ${MODOU} -C ${JSON.stringify(root)} run long ${JSON.stringify(taskFile)}`, root, 1_800_000);
  // run long 的人可读输出里没有 usage JSON，从事件日志取
  const runDir = join(root, '.run', `sd-${task.id}`);
  let tokens = null;
  try {
    const ev = readFileSync(join(runDir, 'events.jsonl'), 'utf8');
    const m = [...ev.matchAll(/"note":"executor ok=\w+ tokens=(\d+)"/g)];
    if (m.length) tokens = m.reduce((a, x) => a + Number(x[1]), 0);
  } catch { /* 拿不到就留 null，不猜 */ }
  return { tokens, ok: r.code === 0 };
}

function parseUsage(out) {
  // lib.mjs 在命令非零退出时把 stderr 拼在 stdout 前面，于是 indexOf('{')
  // 可能落在错误位置（28 章记过同一问题：4/21 条 token 因此恒为 null）。
  // 这里先试首块，失败再从**最后一个行首 {** 退一次。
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
  if (marks.length) {
    const r = tryParse(out.slice(marks.at(-1).index));
    if (r) return r;
  }
  return { tokens: null, ok: false };
}

// ── 主流程 ────────────────────────────────────────────
if (DRY) {
  console.log(JSON.stringify({ tasks: TASKS.map(t => t.id), rounds: ROUNDS, pairs: TASKS.slice(0, N_TASKS).length * ROUNDS }, null, 2));
  process.exit(0);
}
if (!existsSync(SRC_REPO)) {
  process.stderr.write(`源仓库不存在：${SRC_REPO}\n用 REAL_REPO=<path> 指定。\n`);
  process.exit(2);
}

const pairs = [];
for (let round = 1; round <= ROUNDS; round++) {
  for (const task of TASKS.slice(0, N_TASKS)) {
    const t0 = Date.now();
    let a, b;
    try {
      const root = prepare(task);
      a = runArmA(root, task);
      // B 臂必须从**同一变异起点**重来：A 臂已经改过代码了
      const rootB = prepare(task);
      b = runArmB(rootB, task);
      rmSync(root, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
    } catch (e) {
      process.stderr.write(`✗ ${task.id} 失败：${e.message.slice(0, 80)}\n`);
      continue;
    }
    if (a.tokens == null || b.tokens == null) {
      process.stderr.write(`- ${task.id}: token 缺失（A=${a.tokens} B=${b.tokens}），剔除\n`);
      continue;
    }
    const logRatio = Math.log(b.tokens / a.tokens);
    pairs.push({
      id: task.id, round, a_tokens: a.tokens, b_tokens: b.tokens,
      a_ok: a.ok, b_ok: b.ok, log_ratio: +logRatio.toFixed(4), ratio: +(b.tokens / a.tokens).toFixed(3),
      wall_s: Math.round((Date.now() - t0) / 1000),
    });
    process.stderr.write(`${pairMark(logRatio)} ${task.id} r${round}: A=${a.tokens} B=${b.tokens} ratio=${(b.tokens / a.tokens).toFixed(2)} (${Math.round((Date.now() - t0) / 1000)}s)\n`);
  }
}
function pairMark(x) { return x > 0 ? '+' : '-'; }

// ── 统计 ──────────────────────────────────────────────
const xs = pairs.map(p => p.log_ratio);
const n = xs.length;
const mean = n ? xs.reduce((a, b) => a + b, 0) / n : null;
// 样本 sd（n-1 分母）：这是**要估的量**
const sd = n > 1 ? Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1)) : null;
const geomean = n ? Math.exp(mean) : null;

// sd 的 95%CI（χ²，df=n-1）——用它判断"这次估得够不够准"
function chi2Quantile(df, p) {
  // Wilson–Hilferty
  const z = p < 0.5 ? -invNorm(1 - p) : invNorm(p);
  const t = 1 - 2 / (9 * df) + z * Math.sqrt(2 / (9 * df));
  return df * t * t * t;
}
function normCdf(x) {
  const z = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.5 * z);
  const erfc = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196
    + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398
    + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? 1 - erfc / 2 : erfc / 2;
}
function invNorm(p) { let lo = -10, hi = 10; for (let i = 0; i < 200; i++) { const m = (lo + hi) / 2; if (normCdf(m) < p) lo = m; else hi = m; } return (lo + hi) / 2; }

const df = Math.max(1, n - 1);
const sdLo = sd ? sd * Math.sqrt(df / chi2Quantile(df, 0.975)) : null;
const sdHi = sd ? sd * Math.sqrt(df / chi2Quantile(df, 0.025)) : null;

const out = {
  schema: 'modou/sd-estimate/v1',
  created_at: new Date().toISOString(),
  // **必须写清目标**：这是估 sd，不是检效应
  purpose: 'estimate sd of paired log(token_B/token_A) for longrun vs single-agent; NOT an effect test',
  arms: { A: 'modou -p（单 agent）', B: 'modou run long（里程碑 + 注入块 + 检查点）' },
  task_set: 'tools/m1-real-eval.mjs 的 7 个 DISCRIMINATING 任务（借用）',
  n: pairs.length,
  planned_pairs: N_TASKS * ROUNDS,
  valid_pairs: pairs.length,
  excluded: N_TASKS * ROUNDS - pairs.length,
  stats: {
    mean_log_ratio: mean === null ? null : +mean.toFixed(4),
    geomean_ratio: geomean === null ? null : +geomean.toFixed(3),
    // 这就是要回填到 38 章的数字
    sd_log_ratio: sd === null ? null : +sd.toFixed(4),
    sd_ci95: sd === null ? null : [+sdLo.toFixed(4), +sdHi.toFixed(4)],
    ci_width_ratio: sd === null ? null : +(sdHi / sdLo).toFixed(3),
    // 与旧假设（图 vs grep 的 1.087）对比
    old_sd_assumed: 1.087,
    sd_ratio_vs_old: sd === null ? null : +(sd / 1.087).toFixed(3),
  },
  // 用新 sd 重算阶段 1 所需 n
  implied_n_for_phase1: (() => {
    if (sd === null) return null;
    const za = 1.959963984540054, zb = 0.8416212335729143;
    const nFor = (s) => Math.ceil((za + zb) ** 2 * s * s / Math.log(1.5) ** 2);
    return { at_point_estimate: nFor(sd), at_ci_high: nFor(sdHi) };
  })(),
  pairs,
};

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');
process.stderr.write(`\n=== n=${n} 对 ===\n`);
process.stderr.write(`几何均值比值: ${geomean === null ? '-' : geomean.toFixed(3)}\n`);
process.stderr.write(`sd(log ratio): ${sd === null ? '-' : sd.toFixed(4)}  95%CI [${sdLo === null ? '-' : sdLo.toFixed(3)}, ${sdHi === null ? '-' : sdHi.toFixed(3)}] 宽度 ${sd === null ? '-' : (sdHi / sdLo).toFixed(2)}×\n`);
if (sd !== null) {
  process.stderr.write(`对照旧假设 1.087：本次是它的 ${(sd / 1.087).toFixed(2)} 倍\n`);
  const za = 1.959963984540054, zb = 0.8416212335729143;
  process.stderr.write(`阶段 1 所需 n（用新 sd）：点估计 ${Math.ceil((za + zb) ** 2 * sd * sd / Math.log(1.5) ** 2)}，CI 上界 ${Math.ceil((za + zb) ** 2 * sdHi * sdHi / Math.log(1.5) ** 2)}\n`);
}
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
