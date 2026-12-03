#!/usr/bin/env node
// 续跑成本实验（45 §8.1）：崩溃后续跑要多花多少？
//
// **为什么不需要真模型**：要测的「成本」是 executor 被调用的**次数**（每次 = 一次模型调用）。
// 用计数执行器就能精确得到这个数，比烧 token 更准，而且可重复。
// 真模型只会引入方差，不会让结论更可信。
//
// 三个臂：
//   baseline   一次跑完 N 个里程碑            → 应等于 N 次执行
//   between    跑完 k 个后崩，续跑            → 应等于 N 次（已完成的缓存命中，零成本）
//   intra      第 k 个执行完、验收前崩，续跑  → 应等于 N+1 次（那一步必须重跑）
//
// 第 2 个是核心：如果它等于 N，说明续跑**没有额外成本**——
// 那么「续跑省多少钱」就是个伪命题，真正的问题是「它会不会多做无用功」。
//
// 用法：node tools/resume-cost.mjs [--milestones 5] [--crash-at 3] [--json out.json]
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const NM = Number(arg('--milestones', 5));
const CRASH_AT = Number(arg('--crash-at', 3));
const JSON_OUT = arg('--json', null);

const { LongRun } = await import(join(ROOT, 'src/longrun.ts'));

// 必须用真测试：runGate 会判"空测试集"失败（假绿防护），用 process.exit(0) 会触发止损
const ACCEPT = ['node --test test/*.test.ts'];
const mkRepo = () => {
  const root = mkdtempSync(join(tmpdir(), 'rc-'));
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'test/a.test.ts'),
    `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok',()=>{assert.equal(1,1)});\n`);
  writeFileSync(join(root, '.gitignore'), '.run/\n');
  execFileSync('bash', ['-c', 'git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm init'], { cwd: root });
  return root;
};
const MS = Array.from({ length: NM }, (_, i) => ({ id: 'm' + (i + 1), intent: 'do ' + (i + 1), accept: ACCEPT }));

/** 计数执行器：每次被调用就 +1，返回固定 token。 */
const mkCounter = () => {
  const calls = [];
  const fn = async (a) => { calls.push(a.stepId); return { ok: true, tokens: 1000 }; };
  return { fn, calls };
};

const results = [];
const cleanup = [];

// ── 臂 1：baseline ──
{
  const root = mkRepo(); cleanup.push(root);
  const c = mkCounter();
  const lr = LongRun.start({ root, runId: 'base', goal: 'g', milestones: MS, budget: { tokens: 0, minutes: 0 } });
  await lr.continueRemaining(c.fn);
  lr.finish();
  results.push({ arm: 'baseline', desc: '一次跑完', executor_calls: c.calls.length, calls: c.calls, expected: NM });
}

// ── 臂 2：里程碑之间崩（m_k 完成后进程死掉）──
{
  const root = mkRepo(); cleanup.push(root);
  const c1 = mkCounter();
  const lr1 = LongRun.start({ root, runId: 'btw', goal: 'g', milestones: MS, budget: { tokens: 0, minutes: 0 } });
  // 只跑到第 CRASH_AT 个（模拟"跑到这里进程被 kill"）
  for (const m of MS.slice(0, CRASH_AT)) {
    await lr1.step(m.id, `${m.id}:${m.intent}`, m.accept);
    void c1;
  }
  lr1.finish();

  // "新进程"续跑
  const c2 = mkCounter();
  const { run } = LongRun.resume(root, 'btw');
  const r = await run.continueRemaining(c2.fn);
  run.finish();
  results.push({
    arm: 'between', desc: `跑完 ${CRASH_AT} 个后崩，续跑`,
    executor_calls: c2.calls.length, calls: c2.calls,
    expected: NM - CRASH_AT,
    total_across_processes: CRASH_AT + c2.calls.length,
    note: r.corrected.length ? `有 ${r.corrected.length} 个走 corrected` : '',
  });
}

// ── 臂 3：里程碑内部崩（executor 跑完、验收前死掉）──
{
  const root = mkRepo(); cleanup.push(root);
  const c1 = mkCounter();
  const lr1 = LongRun.start({ root, runId: 'intra', goal: 'g', milestones: MS, budget: { tokens: 0, minutes: 0 } });
  // 正常跑完前 CRASH_AT-1 个
  for (const m of MS.slice(0, CRASH_AT - 1)) {
    await lr1.step(m.id, `${m.id}:${m.intent}`, m.accept);
  }
  // 第 CRASH_AT 个：executor 跑了（花了一次成本），但**没有 step 完成**——
  // 用直接调 executor 模拟"跑完了但还没落盘 result 事件就被杀"
  const victim = MS[CRASH_AT - 1];
  await c1.fn({ stepId: victim.id, intent: victim.intent, accept: victim.accept, goal: 'g' });
  lr1.finish();

  const c2 = mkCounter();
  const { run } = LongRun.resume(root, 'intra');
  const r = await run.continueRemaining(c2.fn);
  run.finish();
  results.push({
    arm: 'intra', desc: `第 ${CRASH_AT} 个执行完但未落盘就崩，续跑`,
    executor_calls: c2.calls.length, calls: c2.calls,
    expected: NM - (CRASH_AT - 1),   // 那个 victim 要重跑
    total_across_processes: (CRASH_AT - 1) + 1 + c2.calls.length,
    note: r.corrected.length ? `有 ${r.corrected.length} 个走 corrected` : '',
  });
}

for (const d of cleanup) rmSync(d, { recursive: true, force: true });

// ── 结论 ──
const base = results[0].executor_calls;
const out = {
  schema: 'modou/resume-cost/v1',
  created_at: new Date().toISOString(),
  question: '崩溃后续跑要多花多少 executor 调用？',
  design: '用计数执行器代替真模型——成本就是执行次数，可精确测量、零方差',
  milestones: NM, crash_at: CRASH_AT,
  results,
  summary: {
    baseline_calls: base,
    // **跨进程总量**才是真实成本。只看续跑那一段会漏掉崩前已花的。
    between_total: results[1].total_across_processes,
    intra_total: results[2].total_across_processes,
    // 相对基线的额外开销（这才是"续跑多花了多少"）
    between_extra: results[1].total_across_processes - base,
    intra_extra: results[2].total_across_processes - base,
    verdict: (() => {
      const betweenOk = results[1].executor_calls === NM - CRASH_AT;
      const intraRepays = results[2].executor_calls === NM - (CRASH_AT - 1);
      if (betweenOk && intraRepays) return 'NO_WASTE_BETWEEN_MILESTONES_REPLAY_ONE_INSIDE';
      if (!betweenOk) return 'WASTE_BETWEEN_MILESTONES';
      return 'UNEXPECTED';
    })(),
  },
};

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');
for (const r of results) {
  process.stderr.write(`${r.arm.padEnd(8)} ${r.desc.padEnd(28)} executor 调用 ${r.executor_calls}（预期 ${r.expected}）${r.executor_calls === r.expected ? ' ✓' : ' ✗'}\n`);
}
process.stderr.write(`\nverdict: ${out.summary.verdict}\n`);
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
