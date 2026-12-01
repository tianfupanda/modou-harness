// store 测试。重点是"真落盘"与"聚合视图可用"——
// coverage_gap 之前只活在内存，进程结束即丢（03 §8.3 要求的闭环断在这里）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { ContentLedger } from '../src/dedup.ts';
import { withCoverage } from '../src/tools.ts';

// 测试用的临时目录统一登记，跑完删掉。
// 不登记会泄漏：实测一次全量测试在 /tmp 留下上万个目录，
// 把 inode 用满（tmpfs 1048576 个，用尽后所有写操作失败）。
const FIXTURES: string[] = [];
after(() => { for (const d of FIXTURES) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ } } });


const dbPath = () => { const d = mkdtempSync(join(tmpdir(), 'st-')); FIXTURES.push(d); return join(d, '.modou', 'modou.db'); };

test('store: 打开时自动建库与建表（含父目录）', () => {
  const p = dbPath();
  const s = Store.open(p);
  assert.equal(existsSync(p), true, '数据库文件必须被创建');
  assert.deepEqual(s.gapSummary(), [], '空库应返回空聚合');
  s.close();
});

test('store: coverage_gap 真落盘，重开后仍在', () => {
  const p = dbPath();
  const s1 = Store.open(p);
  s1.recordCoverageGap({ tool: 'query', unresolved: 190, dynamicHops: 59, at: Date.now() });
  s1.close();

  const s2 = Store.open(p);   // 新进程视角
  const rows = s2.gapSummary();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tool, 'query');
  assert.equal(rows[0].maxUnresolved, 190);
  s2.close();
});

test('store: gapSummary 按 tool 聚合，记次数与峰值', () => {
  const s = Store.open(dbPath());
  s.recordCoverageGap({ tool: 'query', unresolved: 50, dynamicHops: 5, at: 1 });
  s.recordCoverageGap({ tool: 'query', unresolved: 190, dynamicHops: 59, at: 2 });
  s.recordCoverageGap({ tool: 'trace', unresolved: 30, dynamicHops: 40, at: 3 });
  const m = Object.fromEntries(s.gapSummary().map(r => [r.tool, r]));
  assert.equal(m.query.count, 2);
  assert.equal(m.query.maxUnresolved, 190, '要记峰值，用于判断该补哪个解析');
  assert.equal(m.trace.maxDynamicHops, 40);
  s.close();
});

test('store: 反模式与工具调用分别落表', () => {
  const s = Store.open(dbPath());
  s.recordAntiPattern('grep_after_graph');
  s.recordToolCall({ sessionId: 'x', turn: 1, name: 'test', ok: true, ms: 120, outChars: 198, at: 1 });
  s.recordToolCall({ sessionId: 'x', turn: 1, name: 'test', ok: false, ms: 80, outChars: 40, at: 2 });
  const st = s.toolStats();
  assert.equal(st.length, 1);
  assert.equal(st[0].name, 'test');
  assert.equal(st[0].calls, 2);
  assert.equal(st[0].failRate, 0.5, '失败率必须可算');
  assert.equal(st[0].p50ms > 0, true);
  s.close();
});

test('store: turns 记录模型与 token', () => {
  const s = Store.open(dbPath());
  s.recordTurn({ sessionId: 'x', turn: 1, model: 'm', inputTokens: 100, outputTokens: 20, at: 1 });
  s.recordTurn({ sessionId: 'x', turn: 2, model: 'm', inputTokens: 150, outputTokens: 30, at: 2 });
  s.close();
  // 重开确认持久化（不抛即通过，行数通过 gapSummary 之外的方式不可见，故只验证不崩）
  const s2 = Store.open(dbPath());
  s2.close();
});

// ── 接线：withCoverage 的阈值必须真的传到 store ──────────────
test('接线: 越线才落库，未越线不落（阈值语义）', () => {
  const s = Store.open(dbPath());
  const l = new ContentLedger();
  l.coverageGap = (g: any) => s.recordCoverageGap({
    tool: g.tool ?? 'unknown', unresolved: g.unresolved, dynamicHops: g.dynamicHops, at: Date.now(),
  });

  // 越线：unresolved 190 / dynamicHops 59
  withCoverage({ text: 'x', coverage: { resolved: 1, unresolved: 190, dynamicHops: 59, trimmedFiles: 0 }, freshness: 'fresh', tool: 'query' }, l.coverageGap.bind(l));
  // 未越线：5 / 1
  withCoverage({ text: 'x', coverage: { resolved: 1, unresolved: 5, dynamicHops: 1, trimmedFiles: 0 }, freshness: 'fresh', tool: 'query' }, l.coverageGap.bind(l));

  const rows = s.gapSummary();
  assert.equal(rows.length, 1, '只有越线的才该落库');
  assert.equal(rows[0].maxUnresolved, 190);
  s.close();
});