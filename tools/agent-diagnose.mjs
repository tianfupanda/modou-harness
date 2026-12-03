#!/usr/bin/env node
// Agent 能力诊断：不测"成不成"，测"哪里不必要地费力"。
//
// 起因（47 章）：本仓库 32–46 章全在测外围机制，核心 agent 循环（1072 行）
// 基本没动过。43/44 章实测那些机制对完成率零效应。
// 要做"强 agent"，得先知道它现在弱在哪。
//
// **为什么不用成功率当主指标**：
//   - 在这批任务上成功率接近 1（42 章 A 臂 2/3~3/3），没有区分度（天花板）
//   - 更关键：成功了也可能过程很差（反复读同一文件、同一命令跑 5 次、来回改）
//   所以本工具测**过程效率**，四个可机械判定的浪费指标。
//
// 四个指标（全部从 --trace 的轨迹机械计算，不依赖模型自述）：
//   redundant_reads   同一文件被读多次（内容未变的重复读）
//   repeated_shell    同一 shell 命令跑了多次
//   edit_churn        同一文件被编辑 >2 次（来回改）
//   failed_tools      返回 ERROR 的工具调用占比
//
// 用法：
//   node tools/agent-diagnose.mjs [--tasks 5] [--json out.json]
import { readFileSync, writeFileSync, cpSync, rmSync, existsSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sh, exec } from './lib.mjs';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const MODOU = join(ROOT, 'src/cli.ts');
const SRC = process.env.REAL_REPO || join(process.env.HOME, 'Projects/open-source/ACEHarness');
const WORK = join(tmpdir(), 'agent-diag');

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const N = Number(arg('--tasks', 5));
const JSON_OUT = arg('--json', null);
const DRY = process.argv.includes('--dry-run');

// 复用 m1-real-eval 的任务集（已筛选为 DISCRIMINATING，有真测试当门禁）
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
    else if (cur) cur[k] = v;
  }
}

function prepare(task) {
  mkdirSync(WORK, { recursive: true });
  const root = mkdtempSync(join(WORK, `${task.id}-`));
  cpSync(SRC, root, {
    recursive: true,
    filter: s => !/(^|\/)(node_modules|\.git|\.codegraph|\.modou|\.run)(\/|$)/.test(s),
  });
  sh(`ln -s ${join(SRC, 'node_modules')} node_modules`, root);
  const p = join(root, task.file);
  const src = readFileSync(p, 'utf8');
  writeFileSync(p, src.replace(task.find, task.replace));
  sh('git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm base', root);
  return root;
}

/** 从轨迹机械计算四个浪费指标。全部基于 tool_calls，不看模型自述。 */
function analyze(trace, result, targetFile) {
  const reads = new Map();      // file → 次数
  const shells = new Map();     // cmd → 次数
  const edits = new Map();      // file → 次数
  let failed = 0;

  for (const t of trace) {
    const inp = t.input ?? {};
    if (t.name === 'file_read') {
      const f = String(inp.path ?? inp.file ?? '');
      reads.set(f, (reads.get(f) ?? 0) + 1);
    } else if (t.name === 'shell') {
      const c = String(inp.command ?? '').trim();
      if (c) shells.set(c, (shells.get(c) ?? 0) + 1);
    } else if (t.name === 'file_edit' || t.name === 'file_write') {
      const f = String(inp.path ?? inp.file ?? '');
      edits.set(f, (edits.get(f) ?? 0) + 1);
    }
    // 工具失败：轨迹里 out_len 不直接给内容，用 result.toolCalls 判断
  }
  // 失败率从完整 toolCalls 算（--trace 只给长度，需要另一份数据）
  for (const c of result.toolCalls ?? []) {
    if (String(c.output ?? '').startsWith('ERROR')) failed++;
  }

  // **偏离度**（48 章的根因）：编辑了注入点之外的文件 = 被无关失败误导的直接证据。
  // 为什么用它：48 章发现 agent 会去追"仓库既有的失败"，表现就是改错模块。
  // 这个指标比"轮次数"更能说明问题——轮次多可能是任务难，改错文件则一定是走偏了。
  // **必须按"是否指向同一个文件"判，不能比字符串**：
  // agent 可能用绝对路径（/tmp/xxx/src/lib/.../f.ts）也可能用相对路径（src/lib/.../f.ts），
  // 那是同一个文件。第一版直接比字符串，把绝对路径版本误判成"偏离"（实测踩到）。
  const sameFile = (a, b) => {
    if (!a || !b) return false;
    return a === b || a.endsWith('/' + b) || b.endsWith('/' + a);
  };
  const editedFiles = [...edits.keys()].filter(f => f && !sameFile(f, targetFile));
  const offTargetEdits = editedFiles.map(f => ({ file: f, times: edits.get(f) ?? 0 }));

  const redundantReads = [...reads.entries()].filter(([, n]) => n > 1);
  const repeatedShell = [...shells.entries()].filter(([, n]) => n > 1);
  const editChurn = [...edits.entries()].filter(([, n]) => n > 2);
  const total = trace.length;

  return {
    tool_calls: total,
    redundant_reads: redundantReads.map(([f, n]) => ({ file: f, times: n })),
    repeated_shell: repeatedShell.map(([c, n]) => ({ cmd: c.slice(0, 80), times: n })),
    edit_churn: editChurn.map(([f, n]) => ({ file: f, times: n })),
    failed_tools: failed,
    failed_rate: total ? +(failed / total).toFixed(3) : null,
    // 偏离度：是否编辑了目标之外的文件
    off_target_edits: offTargetEdits,
    on_target: editedFiles.length === 0,   // 只改了目标文件（或没改）
    // 浪费分：三个"重复"指标的加权计数（每个重复算一次浪费）
    waste: redundantReads.reduce((a, [, n]) => a + (n - 1), 0)
         + repeatedShell.reduce((a, [, n]) => a + (n - 1), 0)
         + editChurn.reduce((a, [, n]) => a + (n - 2), 0),
  };
}

if (DRY) {
  console.log(JSON.stringify({ tasks: TASKS.slice(0, N).map(t => t.id), metrics: ['redundant_reads', 'repeated_shell', 'edit_churn', 'failed_tools'] }, null, 2));
  process.exit(0);
}
if (!existsSync(SRC)) { process.stderr.write(`源仓库不存在：${SRC}\n`); process.exit(2); }

const rows = [];
for (const task of TASKS.slice(0, N)) {
  const t0 = Date.now();
  let root;
  try {
    root = prepare(task);
    const r = exec('node', [MODOU, '-C', root, '-p', task.prompt, '--json', '--trace'], { cwd: root, timeoutMs: 1_800_000 });
    let j = null;
    try { j = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch { /* 下面报 */ }
    if (!j?.results?.[0]?.trace) {
      rows.push({ task: task.id, skip: `trace 不可用（exit=${r.code}, len=${r.out.length}）` });
      continue;
    }
    const res = j.results[0];
    // 需要完整 toolCalls 判断失败；--trace 不给内容，所以再读证据包
    let toolCalls = [];
    try {
      const { readdirSync } = await import('node:fs');
      const dir = join(root, '.modou', 'runs');
      const latest = readdirSync(dir).map(f => join(dir, f))
        .sort((a, b) => Number(readdirSync(dir).length) && 0)[0];
      const pack = JSON.parse(readFileSync(latest, 'utf8'));
      toolCalls = (pack.results?.[0]?.tool_calls ?? []).map((c) => ({ output: c.output }));
    } catch { /* 拿不到就只算三个指标 */ }
    const a = analyze(res.trace, { toolCalls }, task.file);
    rows.push({
      task: task.id, ok: res.ok, turns: res.turns,
      tokens: res.usage ? res.usage.input + res.usage.output : null,
      wall_s: Math.round((Date.now() - t0) / 1000),
      ...a,
    });
    process.stderr.write(`${task.id.padEnd(24)} ok=${res.ok ? '✓' : '✗'} turns=${res.turns} 浪费=${a.waste} 重复读=${a.redundant_reads.length} 重复命令=${a.repeated_shell.length} 反复改=${a.edit_churn.length}\n`);
  } catch (e) {
    rows.push({ task: task.id, skip: String(e.message).slice(0, 100) });
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}

const valid = rows.filter(r => !r.skip);
const agg = {
  tasks: valid.length,
  skipped: rows.length - valid.length,
  ok_rate: valid.length ? +(valid.filter(r => r.ok).length / valid.length).toFixed(3) : null,
  total_waste: valid.reduce((a, r) => a + (r.waste ?? 0), 0),
  // 每任务平均浪费次数——这是"agent 有多啰嗦"的直接度量
  waste_per_task: valid.length ? +(valid.reduce((a, r) => a + (r.waste ?? 0), 0) / valid.length).toFixed(2) : null,
  tasks_with_redundant_reads: valid.filter(r => r.redundant_reads?.length).length,
  tasks_with_repeated_shell: valid.filter(r => r.repeated_shell?.length).length,
  tasks_with_edit_churn: valid.filter(r => r.edit_churn?.length).length,
  // 48 章的核心观察：有多少任务编辑了目标之外的文件
  tasks_off_target: valid.filter(r => r.off_target_edits?.length > 0).length,
  avg_turns: valid.length ? +(valid.reduce((a, r) => a + (r.turns ?? 0), 0) / valid.length).toFixed(1) : null,
};

const out = {
  schema: 'modou/agent-diagnose/v1',
  created_at: new Date().toISOString(),
  question: 'agent 现在弱在哪？（不是"成不成"，是"哪里不必要地费力"）',
  metrics: {
    redundant_reads: '同一文件被读多次',
    repeated_shell: '同一 shell 命令跑多次',
    edit_churn: '同一文件被编辑 >2 次（来回改）',
    failed_tools: '工具调用失败次数',
    waste: '重复读+重复命令的额外次数 + 反复改的超额次数（越少越好）',
  },
  aggregate: agg,
  rows,
};

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');
process.stderr.write(`\n汇总：ok=${agg.ok_rate} 平均浪费=${agg.waste_per_task}/任务 平均轮次=${agg.avg_turns}\n`);
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
