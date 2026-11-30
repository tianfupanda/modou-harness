// 组织层确定性内核的测试。这一层不碰模型，所以可以像 12 章阶段 0 那样钉死：
// 失败就是代码错，不允许用"模型不稳定"解释。
import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskGraph, OrgError, inScope, scopeOverlap, shouldUseOrg, globToRe } from '../src/org.ts';

const card = (over: Partial<any> = {}) => ({
  id: 't1', goal: 'g', acceptance: [{ cmd: 'npm test', expect_exit: 0 }],
  writeScope: ['src/a/**'], dependsOn: [], ...over,
});

const errCode = (fn: () => unknown) => {
  try { fn(); return null; } catch (e) { return e instanceof OrgError ? e.code : `UNEXPECTED:${e}`; }
};

// ── 写域匹配：必须精确到路径段，不能是字符串前缀 ──────────────
test('inScope: 按段匹配，src/a/* 不放行 src/ab/x', () => {
  assert.equal(inScope('src/a/x.ts', ['src/a/*']), true);
  assert.equal(inScope('src/ab/x.ts', ['src/a/*']), false, '前缀匹配会让 src/ab 越界');
});

test('inScope: ** 跨目录', () => {
  assert.equal(inScope('src/a/b/c/d.ts', ['src/a/**']), true);
  assert.equal(inScope('src/b/x.ts', ['src/a/**']), false);
});

test('inScope: 点号不能被当成正则通配', () => {
  assert.equal(inScope('src/a/xXts', ['src/a/x.ts']), false, '. 必须转义');
  assert.equal(inScope('src/a/x.ts', ['src/a/x.ts']), true);
});

test('globToRe: 特殊字符不破坏正则', () => {
  assert.equal(globToRe('a+b.ts').test('a+b.ts'), true);
  assert.equal(globToRe('a+b.ts').test('aab.ts'), false);
});

// ── 租约冲突：宁可多报，不能漏报 ──────────────────────────────
test('scopeOverlap: 同目录不同文件算冲突（保守）', () => {
  assert.notEqual(scopeOverlap(['src/**'], ['src/a/*.ts']), null);
  assert.notEqual(scopeOverlap(['src/a/**'], ['src/a/b/**']), null);
});

test('scopeOverlap: 不相干的目录不冲突', () => {
  assert.equal(scopeOverlap(['src/a/**'], ['src/b/**']), null);
  assert.equal(scopeOverlap(['docs/**'], ['src/**']), null);
});

// ── DAG 构建：验收必填、依赖存在、无环 ────────────────────────
test('TaskGraph: 没有 acceptance 的任务直接拒绝（04 §4）', () => {
  assert.equal(errCode(() => TaskGraph.from([card({ acceptance: [] })])), 'MISSING_ACCEPTANCE');
});

test('TaskGraph: 依赖不存在的任务报错', () => {
  assert.equal(errCode(() => TaskGraph.from([card({ dependsOn: ['nope'] })])), 'UNKNOWN_DEP');
});

test('TaskGraph: 环检测在构建期就失败', () => {
  assert.equal(errCode(() => TaskGraph.from([
    card({ id: 'a', dependsOn: ['b'] }),
    card({ id: 'b', dependsOn: ['a'] }),
  ])), 'CYCLE');
});

test('TaskGraph: 自环也要抓到', () => {
  assert.equal(errCode(() => TaskGraph.from([card({ id: 'a', dependsOn: ['a'] })])), 'CYCLE');
});

// ── 就绪计算 ──────────────────────────────────────────────────
test('TaskGraph: 依赖未完成时 blocked，完成后 ready', () => {
  const g = TaskGraph.from([
    card({ id: 'a' }), card({ id: 'b', dependsOn: ['a'], writeScope: ['src/b/**'] }),
  ]);
  assert.deepEqual(g.ready().map(t => t.id), ['a']);
  g.claim('a', 'impl-1');
  g.advance('a', 'self-test', true); g.advance('a', 'verify', true);
  g.advance('a', 'review', true); g.advance('a', 'integrate', true);
  assert.deepEqual(g.ready().map(t => t.id), ['b']);
});

test('TaskGraph: 不能认领 blocked 任务', () => {
  const g = TaskGraph.from([card({ id: 'a' }), card({ id: 'b', dependsOn: ['a'] })]);
  assert.equal(errCode(() => g.claim('b', 'impl-2')), 'NOT_READY');
});

// ── 租约：冲突拒绝、TTL 回收、续租要证据 ──────────────────────
test('lease: 写域重叠的其他 owner 被拒', () => {
  const g = TaskGraph.from([
    card({ id: 'a', writeScope: ['src/**'] }),
    card({ id: 'b', writeScope: ['src/a/x.ts'] }),
  ]);
  g.claim('a', 'impl-1');
  assert.equal(errCode(() => g.claim('b', 'impl-2')), 'LEASE_CONFLICT');
});

test('lease: 同一 owner 可持有多个不冲突的租约', () => {
  const g = TaskGraph.from([
    card({ id: 'a', writeScope: ['src/a/**'] }),
    card({ id: 'b', writeScope: ['src/b/**'] }),
  ]);
  g.claim('a', 'impl-1');
  g.claim('b', 'impl-1');
  assert.equal(g.leasesSnapshot().length, 2);
});

test('lease: TTL 到期后自动回收，别人可以拿到', () => {
  const g = TaskGraph.from([
    card({ id: 'a', writeScope: ['src/**'] }),
    card({ id: 'b', writeScope: ['src/a/x.ts'], dependsOn: [] }),
  ]);
  const t0 = 1_000_000;
  g.claim('a', 'impl-1', t0, 1000);
  assert.equal(errCode(() => g.claim('b', 'impl-2', t0 + 500)), 'LEASE_CONFLICT');
  // 过 TTL 后可认领
  g.claim('b', 'impl-2', t0 + 2000);
  assert.equal(g.leasesSnapshot().filter(l => l.owner === 'impl-2').length, 1);
});

test('lease: 没有进度证据不能续租（防僵尸租约）', () => {
  const g = TaskGraph.from([card({ id: 'a' })]);
  g.claim('a', 'impl-1');
  assert.equal(g.renew('a', false), false, '无进度不得续租');
  assert.equal(g.renew('a', true), true);
});

// ── 写入守卫：这是组织层唯一真正的安全边界 ────────────────────
test('assertWritable: 越界写入被拒（越界改动率 = 0 靠这条）', () => {
  const g = TaskGraph.from([card({ id: 'a', writeScope: ['src/a/**'] })]);
  g.claim('a', 'impl-1');
  assert.doesNotThrow(() => g.assertWritable('a', 'impl-1', 'src/a/x.ts'));
  assert.equal(errCode(() => g.assertWritable('a', 'impl-1', 'src/b/x.ts')), 'OUT_OF_SCOPE');
});

test('assertWritable: 无租约、非持有者都写不了', () => {
  const g = TaskGraph.from([card({ id: 'a' })]);
  assert.equal(errCode(() => g.assertWritable('a', 'impl-1', 'src/a/x.ts')), 'NO_LEASE');
  g.claim('a', 'impl-1');
  assert.equal(errCode(() => g.assertWritable('a', 'impl-2', 'src/a/x.ts')), 'WRONG_OWNER');
});

// ── 门禁：顺序、打回、熔断 ────────────────────────────────────
test('gate: 不能跳过门禁顺序', () => {
  const g = TaskGraph.from([card({ id: 'a' })]);
  g.claim('a', 'impl-1');
  assert.equal(errCode(() => g.advance('a', 'review', true)), 'GATE_ORDER', '没过 verify 就 review 必须拒');
});

test('gate: 任一门禁失败即打回并累计返工', () => {
  const g = TaskGraph.from([card({ id: 'a' })]);
  g.claim('a', 'impl-1');
  const st = g.advance('a', 'self-test', false);
  assert.equal(st, 'failed');
  assert.equal(g.get('a').reworkCount, 1);
});

test('gate: 返工超过 3 次熔断（04 §10）', () => {
  const g = TaskGraph.from([card({ id: 'a' })]);
  g.claim('a', 'impl-1');
  let code = null;
  for (let i = 0; i < 5 && !code; i++) {
    g.get('a').status = 'running';
    code = errCode(() => g.advance('a', 'self-test', false));
  }
  assert.equal(code, 'CIRCUIT_OPEN');
});

test('gate: 全绿后任务 done 且租约释放', () => {
  const g = TaskGraph.from([card({ id: 'a' })]);
  g.claim('a', 'impl-1');
  g.advance('a', 'self-test', true);
  g.advance('a', 'verify', true);
  g.advance('a', 'review', true);
  g.advance('a', 'integrate', true);
  assert.equal(g.get('a').status, 'done');
  assert.equal(g.leasesSnapshot().length, 0, '完成后必须释放租约');
});

// ── 打回的任务不能被 refresh 复活（实测无限重跑 bug）──────────
test('TaskGraph: failed 任务不会在 refresh 后变回 ready', () => {
  const g = TaskGraph.from([card({ id: 'a' })]);
  g.claim('a', 'impl-1');
  g.advance('a', 'self-test', false);
  assert.equal(g.get('a').status, 'failed');
  g.refresh();
  assert.equal(g.get('a').status, 'failed', '打回的任务自动复活会导致编排无限重跑');
  assert.equal(g.ready().length, 0, 'failed 任务不得出现在就绪队列');
});

// ── 组织启用阈值：默认单 agent ────────────────────────────────
test('shouldUseOrg: 小改动走单 agent（组织不是默认宗教）', () => {
  assert.equal(shouldUseOrg({ files: 1, lines: 10, touchesPublicApi: false, risk: 'low' }).org, false);
});

test('shouldUseOrg: 跨文件、大改动、高风险、动公共接口都升级', () => {
  assert.equal(shouldUseOrg({ files: 2, lines: 5, touchesPublicApi: false, risk: 'low' }).org, true);
  assert.equal(shouldUseOrg({ files: 1, lines: 100, touchesPublicApi: false, risk: 'low' }).org, true);
  assert.equal(shouldUseOrg({ files: 1, lines: 5, touchesPublicApi: false, risk: 'high' }).org, true);
  assert.equal(shouldUseOrg({ files: 1, lines: 5, touchesPublicApi: true, risk: 'low' }).org, true);
});