// M2 治理组件的真实测试：去重账本、coverage 门控、R2 计数语义。
// 每条都对应一个"会静默失效"的点——这类组件最容易变成"写了但从不生效"。
import test from 'node:test';
import assert from 'node:assert/strict';
import { ContentLedger } from '../src/dedup.ts';
import { withCoverage, dispatch } from '../src/tools.ts';

const env = (over: Partial<any> = {}) => ({
  text: '正文',
  source: {} as Record<string, string>,
  coverage: { resolved: 1, unresolved: 0, dynamicHops: 0, trimmedFiles: 0 },
  freshness: 'fresh',
  ...over,
});

// ── 内容寻址账本 ────────────────────────────────────────────────
test('ledger: 同一片段第一次全文，第二次给引用占位', () => {
  const L = new ContentLedger();
  const src = { 'a.ts': 'export const x = 1;\n'.repeat(20) };
  L.nextTurn();
  const first = L.dedupe(src);
  L.nextTurn();
  const second = L.dedupe(src);
  assert.equal(first['a.ts'], src['a.ts'], '首次必须给全文');
  assert.match(second['a.ts'], /^<<ref:[0-9a-f]{12} /, '二次必须给引用占位');
  assert.ok(second['a.ts'].length < first['a.ts'].length / 2, '占位必须显著更短，否则去重没有收益');
});

test('ledger: 占位里带足够信息让模型判断要不要展开', () => {
  const L = new ContentLedger();
  const body = 'export function toDisplay(cents: number): string {\n  return cents / 100;\n}\n'.repeat(5);
  L.nextTurn();
  L.dedupe({ 'src/util/money.ts': body });
  L.nextTurn();
  const ph = L.dedupe({ 'src/util/money.ts': body })['src/util/money.ts'];
  assert.match(ph, /\d+c /, '要带长度');
  assert.match(ph, /money\.ts/, '要带来源');
  assert.match(ph, /首行/, '要带首行以判断内容');
});

test('ledger: 片段太小时不替换（占位反而更长，去重会亏）', () => {
  const L = new ContentLedger();
  const tiny = 'x=1';
  L.dedupe({ 'a.ts': tiny });
  const second = L.dedupe({ 'a.ts': tiny })['a.ts'];
  assert.equal(second, tiny, '占位比原文长时必须保留原文');
  assert.equal(L.snapshot().savedChars, 0, '这种情况下不该记"省了"');
  assert.equal(L.snapshot().repeats, 0);
});

test('ledger: 内容不同则不去重（哈希按内容，不按路径）', () => {
  const L = new ContentLedger();
  L.nextTurn();
  L.dedupe({ 'a.ts': 'AAA' });
  L.nextTurn();
  const out = L.dedupe({ 'a.ts': 'BBB' });
  assert.equal(out['a.ts'], 'BBB', '同路径不同内容必须重新发送');
});

test('ledger: 记账 savedChars / repeats 可复算', () => {
  const L = new ContentLedger();
  const text = 'x'.repeat(100);
  L.dedupe({ 'a.ts': text });
  L.dedupe({ 'a.ts': text });
  const s = L.snapshot();
  assert.equal(s.sentFragments, 1);
  assert.equal(s.repeats, 1);
  assert.ok(s.savedChars > 0);
  assert.equal(s.savedChars, text.length - L.dedupe({ 'a.ts': text })['a.ts'].length);
});

test('ledger: 跨轮标记，占位记录首次发送轮次', () => {
  const L = new ContentLedger();
  const body = 'export const value = 42;\n'.repeat(10);
  L.nextTurn(); L.nextTurn(); L.nextTurn();       // 第 3 轮发送
  L.dedupe({ 'a.ts': body });
  L.nextTurn();
  const ph = L.dedupe({ 'a.ts': body })['a.ts'];
  assert.match(ph, /第3轮/, '要能追溯首次发送时间，否则无法判断是否已被消费');
});

// ── R4 coverage 门控 ──────────────────────────────────────────
test('coverage: 健康查询不追加任何提示（自检也要算 token）', () => {
  assert.equal(withCoverage(env()), '正文');
});

test('coverage: 未解析引用多时明确告知模型"别凭图猜"', () => {
  const out = withCoverage(env({ coverage: { resolved: 1, unresolved: 190, dynamicHops: 59, trimmedFiles: 0 } }));
  assert.match(out, /未解析引用 190/);
  assert.match(out, /动态分派\/未解析调用 59/);
  assert.match(out, /modou_read/, '必须给出降级动作，而不只是报数字');
});

test('coverage: 索引过期时提示改用 read', () => {
  const out = withCoverage(env({ freshness: 'stale' }));
  assert.match(out, /索引已过期/);
});

test('coverage: 截断时明确说被截断（不能假装结果完整）', () => {
  const out = withCoverage(env({ coverage: { resolved: 1, unresolved: 0, dynamicHops: 0, trimmedFiles: 1 } }));
  assert.match(out, /截断/);
});

test('coverage: 阈值以下不打扰（20 条以内视为正常第三方 import）', () => {
  const out = withCoverage(env({ coverage: { resolved: 1, unresolved: 19, dynamicHops: 9, trimmedFiles: 0 } }));
  assert.equal(out, '正文');
});

// ── coverage_gap 事件（03 §8.3）────────────────────────────────
test('coverage_gap: 越线才上报，未越线不上报', () => {
  const gaps: any[] = [];
  const sink = (g: any) => gaps.push(g);
  withCoverage(env({ coverage: { resolved: 1, unresolved: 5, dynamicHops: 1, trimmedFiles: 0 } }), sink);
  assert.equal(gaps.length, 0, '正常查询不该产生缺口事件');
  withCoverage(env({ coverage: { resolved: 1, unresolved: 190, dynamicHops: 59, trimmedFiles: 0 }, tool: 'query' }), sink);
  assert.equal(gaps.length, 1);
  assert.deepEqual(gaps[0], { tool: 'query', unresolved: 190, dynamicHops: 59 });
});

test('coverage_gap: 经真实 dispatch 路径也能落库（方法摘下来会丢 this）', async () => {
  // 回归：emit() 曾把 ctx.ledger.coverageGap 摘成裸函数传出去，this 丢失后
  // 一访问 this.stats 就抛 TypeError。这类"只有接线后才炸"的 bug 必须端到端测。
  const L = new ContentLedger();
  const gapEnv = { text: 'x', source: {}, coverage: { resolved: 1, unresolved: 190, dynamicHops: 59, trimmedFiles: 0 }, freshness: 'fresh' };
  const g: any = { dedupe: (s: any) => s, antiPattern: () => {}, coverageGap: L.coverageGap.bind(L) };
  const root = '/tmp';
  const ctx: any = { root, readOnly: false, tasks: [], onTasks() {}, allowShell: false, sandbox: true, ledger: g,
    graph: { query: () => gapEnv, node: () => gapEnv, callers: () => gapEnv, explore: async () => gapEnv,
             impact: () => gapEnv, trace: () => gapEnv, read: () => gapEnv, search: () => gapEnv } };
  await dispatch('modou_query', { symbol: 'X' }, ctx);
  assert.equal(L.snapshot().coverageGaps['unknown']?.count ?? L.snapshot().coverageGaps['query']?.count, 1,
    'dispatch 路径必须把缺口写进账本');
});

test('coverage_gap: 按 tool 聚合，记录峰值而不是累加', () => {
  const L = new ContentLedger();
  L.coverageGap({ tool: 'query', unresolved: 50, dynamicHops: 5 });
  L.coverageGap({ tool: 'query', unresolved: 190, dynamicHops: 59 });
  L.coverageGap({ tool: 'trace', unresolved: 30, dynamicHops: 40 });
  const g = L.snapshot().coverageGaps;
  assert.equal(g['query'].count, 2, '同一 tool 要累加次数');
  assert.equal(g['query'].maxUnresolved, 190, '要记峰值，用于判断该补哪个解析');
  assert.equal(g['trace'].maxDynamicHops, 40);
});
