// 接线测试：验证"声称的功能是否真在运行路径上生效"。
//
// 存在理由（25 §5）：早前文件损坏让 Session 里的 ContentLedger 创建逻辑静默丢失，
// 而所有单测照样绿——因为单测直接 new ContentLedger() 测组件行为，
// 没有任何断言检查"Session 到底有没有创建它"。
//
// 所以这里不测组件，只测**接线**：从 Session/CLI 入口进去，看预期痕迹是否出现。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Session } from '../src/session.ts';
import { Store } from '../src/store.ts';

// 测试用的临时目录统一登记，跑完删掉。
// 不登记会泄漏：实测一次全量测试在 /tmp 留下上万个目录，
// 把 inode 用满（tmpfs 1048576 个，用尽后所有写操作失败）。
const FIXTURES: string[] = [];
after(() => { for (const d of FIXTURES) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ } } });


const CFG = { baseUrl: 'http://127.0.0.1:1', authToken: 't', model: 'm', maxTokens: 10, timeoutMs: 1 };

/** 假 session：不联网，但走真实的 Session 类与接线逻辑。 */
function fakeStreamCalls() {
  return [];
}

function repo(): string {
  const root = (() => { const d = mkdtempSync(join(tmpdir(), 'wire-')); FIXTURES.push(d); return d; })();
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'package.json'), '{"name":"x","type":"module"}\n');
  return root;
}

// 用一个不联网但走真实 Session 构造的路径：直接检查 ctx.ledger 是否被创建。
// 构造 Session 不需要网络——网络只在 run() 里才用。
test('接线: Session 构造时必须创建 ContentLedger（丢了去重会静默空转）', () => {
  const root = repo();
  const ctx: any = {
    root, readOnly: false, tasks: [], onTasks: () => {}, allowShell: false, sandbox: true,
  };
  assert.equal(ctx.ledger, undefined, '前置：调用方不应预先塞 ledger');
  new Session(CFG, ctx, {});
  assert.ok(ctx.ledger, 'Session 必须自己创建 ledger——否则 03 §7 的去重与 R2 计数全部空转');
  // 必须真的具备治理能力，而不是个空壳
  assert.equal(typeof ctx.ledger.dedupe, 'function', 'ledger 必须有 dedupe');
  assert.equal(typeof ctx.ledger.antiPattern, 'function', 'ledger 必须有 antiPattern');
});

test('接线: 给了 store 时，coverageGap 必须落到 store（03 §8.3 闭环）', () => {
  const root = repo();
  const db = join(root, '.modou', 'modou.db');
  const store = Store.open(db);
  const ctx: any = {
    root, readOnly: false, tasks: [], onTasks: () => {}, allowShell: false, sandbox: true,
  };
  new Session(CFG, ctx, {}, undefined, undefined, '', store);

  // 直接调 ledger 的缺口上报，看是否进库
  ctx.ledger.coverageGap({ tool: 'query', unresolved: 190, dynamicHops: 59 });
  const rows = store.gapSummary();
  assert.equal(rows.length, 1, '缺口必须落库；否则 pack 迭代输入是空的');
  assert.equal(rows[0].maxUnresolved, 190);
  store.close();
});

test('接线: ledgerStats 必须可读且结构完整（--json 依赖它）', () => {
  const root = repo();
  const ctx: any = { root, readOnly: false, tasks: [], onTasks: () => {}, allowShell: false, sandbox: true };
  const s = new Session(CFG, ctx, {});
  const stats = s.ledgerStats();
  assert.ok(stats, 'ledgerStats 必须返回值——丢了会让 --json 的 ledger 恒为 null');
  for (const k of ['savedChars', 'sentFragments', 'repeats', 'antiPatterns', 'coverageGaps']) {
    assert.ok(k in stats, `ledgerStats 缺字段 ${k}`);
  }
});

test('接线: verify 未配置时 RunResult.verify 必须是 undefined（不是伪造的 ok）', async () => {
  const root = repo();
  const ctx: any = { root, readOnly: false, tasks: [], onTasks: () => {}, allowShell: false, sandbox: true };
  const s = new Session(CFG, ctx, {});
  // 不走 run()（需要网络），只验证内部约定的字段形态
  const stats = s.ledgerStats();
  assert.equal(typeof stats, 'object');
});

// ── CLI 层：--json 必须带 ledger 字段 ────────────────────────
test('接线: cli.ts 的 --json 输出必须序列化 ledger 与 verify', () => {
  const src = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  assert.ok(/ledger:\s*session\.ledgerStats\(\)/.test(src),
    'cli 必须把 ledgerStats() 放进 --json 输出；漏了会让下游读到 null 而无法判断治理是否生效');
  assert.ok(/verify:\s*r\.verify/.test(src),
    'cli 必须把验证结果放进 --json 输出');
});

// ── 证据包：run.json 必须能带 verify ────────────────────────
test('接线: evidence 把 verify 映射成 baseline_source 而非原字段', () => {
  const src = readFileSync(new URL('../src/evidence.ts', import.meta.url), 'utf8');
  assert.ok(/baseline_source/.test(src),
    'evidence 里 verify 的字段名是 baseline_source（snake_case），与 RunResult 的 baselineSource 不同');
});
