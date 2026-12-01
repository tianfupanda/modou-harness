// 组织臂测试。分两层：
//   ① 确定性层（阈值、权限、成本熔断）—— 全部无模型
//   ② 装配层（角色 ctx 是否真的收窄权限）—— 无模型，校验的是接线不是模型
// 真正跑模型的端到端在 tools/org-arm-eval.mjs，不在这里（单测不该依赖网络）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROLES, runOrg } from '../src/orchestrate.ts';
import { shouldUseOrg } from '../src/org.ts';

// 测试用的临时目录统一登记，跑完删掉。
// 不登记会泄漏：实测一次全量测试在 /tmp 留下上万个目录，
// 把 inode 用满（tmpfs 1048576 个，用尽后所有写操作失败）。
const FIXTURES: string[] = [];
after(() => { for (const d of FIXTURES) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ } } });


/**
 * 组织臂的 verifier 是确定性的（直接跑验收命令），所以测试需要一个**真实仓库**：
 * 有 git 基线、有能通过的测试。用 '/tmp' 会让验证器试图复制整个 /tmp。
 */
function realRepo(): string {
  const root = (() => { const d = mkdtempSync(join(tmpdir(), 'orgt-')); FIXTURES.push(d); return d; })();
  mkdirSync(join(root, 'test'), { recursive: true });
  mkdirSync(join(root, 'src/a'), { recursive: true });
  mkdirSync(join(root, 'src/b'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"name":"x","type":"module"}\n');
  writeFileSync(join(root, 'src/a/x.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'src/b/y.ts'), 'export const b = 1;\n');
  writeFileSync(join(root, 'test/a.test.ts'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert.equal(1, 1); });\n`);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'i'], { cwd: root });
  return root;
}
const ACCEPT = 'node --test test/*.test.ts';

const CFG = { baseUrl: 'http://x', authToken: 't', model: 'm', maxTokens: 100, timeoutMs: 1000 };

// 假会话：不起网络。单测验证的是"编排逻辑"，不是"模型能力"——
// 后者属于端到端评测（tools/org-arm-eval.mjs），不该混进单测。
function fakeSession(opts: { implOk?: boolean; verifyOk?: boolean; tokens?: number } = {}) {
  return () => ({
    async run() {
      const u = { input: opts.tokens ?? 100, output: 10, cacheRead: 0, cacheCreate: 0 };
      return { ok: true, summary: 'fake', turns: 1, usage: u, wallMs: 1, tasks: [], toolCalls: [] };
    },
  });
}
const card = (over: Partial<any> = {}) => ({
  id: 't1', goal: 'g', acceptance: [{ cmd: 'true', expect_exit: 0 }],
  writeScope: ['src/a/x.ts'], dependsOn: [], ...over,
});

// ── 阈值：不达线就不组队（04 §1.1 是设计约束，不是建议）──────────
test('runOrg: 单文件小改动不组队，明确降级', async () => {
  const r = await runOrg({ cfg: CFG, root: '/tmp', goal: 'g', tasks: [card()] });
  assert.equal(r.usedOrg, false);
  assert.match(r.degraded ?? '', /单 agent/);
  assert.equal(r.runs.length, 0, '没组队就不该产生角色运行记录');
});

test('runOrg: 跨文件才组队', async () => {
  const r = await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g',
    tasks: [card({ id: 'a', writeScope: ['src/a/**'], acceptance: [{ cmd: ACCEPT, expect_exit: 0 }] }),
            card({ id: 'b', writeScope: ['src/b/**'], acceptance: [{ cmd: ACCEPT, expect_exit: 0 }] })],
    sessionFactory: fakeSession() as any,
  });
  assert.equal(r.usedOrg, true, r.reason);
  // verifier 是确定性的（直接跑验收命令），不产生 session；4 次调用已不是必须的
  assert.ok(r.runs.some(x => x.role === 'implementer'));
  assert.ok(r.runs.some(x => x.role === 'verifier'), '必须有 verifier 记录');
});

test('阈值与 shouldUseOrg 保持一致（不允许两套判定）', () => {
  assert.equal(shouldUseOrg({ files: 1, lines: 10, touchesPublicApi: false, risk: 'low' }).org, false);
  assert.equal(shouldUseOrg({ files: 2, lines: 10, touchesPublicApi: false, risk: 'low' }).org, true);
});

// ── 构建期校验必须冒到 API 层，不能吞 ──────────────────────────
test('runOrg: 缺 acceptance 的任务直接失败并透出错误码', async () => {
  const r = await runOrg({
    cfg: CFG, root: '/tmp', goal: 'g',
    tasks: [card({ id: 'a', acceptance: [], writeScope: ['src/a/**'] }), card({ id: 'b', writeScope: ['src/b/**'] })],
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /MISSING_ACCEPTANCE/);
});

test('runOrg: 依赖成环直接失败', async () => {
  const r = await runOrg({
    cfg: CFG, root: '/tmp', goal: 'g',
    tasks: [
      card({ id: 'a', writeScope: ['src/a/**'], dependsOn: ['b'] }),
      card({ id: 'b', writeScope: ['src/b/**'], dependsOn: ['a'] }),
    ],
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /CYCLE/);
});

// ── 角色权限：靠 ctx 表达，不靠 prompt 请求 ────────────────────
test('角色卡: verifier 与 lead 不可写，implementer 可写', () => {
  assert.equal(ROLES.verifier.canWrite, false);
  assert.equal(ROLES.lead.canWrite, false);
  assert.equal(ROLES.implementer.canWrite, true);
});

test('角色卡: verifier 拿不到图谱检索工具（无图可依赖，只能跑验收）', () => {
  assert.ok(ROLES.verifier.tools?.includes('test'));
  assert.ok(!ROLES.verifier.tools?.includes('modou_query'), 'verifier 不该用图定位，它只做独立复核');
});

test('角色卡: 三档模型都指向已接线的档位名', () => {
  for (const r of Object.values(ROLES)) {
    assert.ok(['haiku', 'sonnet', 'opus', 'reasoning'].includes(r.tier), `${r.name} 的 tier 非法`);
  }
});

// ── 成本熔断（04 §12）────────────────────────────────────────
test('runOrg: 预算耗尽时熔断并给出原因', async () => {
  // baselineTokens 极小 → 第一轮就超 1.6×
  const r = await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g',
    tasks: [card({ id: 'a', writeScope: ['src/a/**'], acceptance: [{ cmd: ACCEPT, expect_exit: 0 }] }),
            card({ id: 'b', writeScope: ['src/b/**'], acceptance: [{ cmd: ACCEPT, expect_exit: 0 }] })],
    baselineTokens: 10, costCeilingRatio: 1.6, maxTurnsPerRole: 1,
    sessionFactory: fakeSession({ tokens: 1000 }) as any,   // implementer 每轮 1000 token，远超基线 10
  });
  assert.match(r.degraded ?? '', /熔断|超/, '超预算必须熔断，不能静默继续');
});

// ── 接线正确性：权限与隔离必须体现在 ctx 上，不是 prompt 里 ────
test('runOrg: implementer 拿到写权限且带租约守卫，verifier 是只读', async () => {
  const seen: Array<{ role: string; readOnly: boolean; hasGuard: boolean }> = [];
  // 注意：verifier 现在是确定性的（直接跑验收命令），不再创建 Session。
  // 所以这里只校验 implementer 的 ctx；verifier 的独立性由"它根本不看模型输出"保证。
  const capture = () => ({
    async run(prompt: string) {
      // 从 prompt 无法判断角色，所以靠 ctx 调用顺序：先 impl 后 verifier
      return { ok: true, summary: '', turns: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheCreate: 0 }, wallMs: 1, tasks: [], toolCalls: [] };
    },
  });
  // 角色由 ctx 特征判定（不靠调用顺序）：implementer 可写且带守卫，verifier 只读无守卫。
  const factory = (c: any, ctx: any) => {
    const role = ctx.readOnly ? 'verifier' : 'implementer';
    seen.push({ role, readOnly: ctx.readOnly, hasGuard: !!ctx.orgGuard });
    return capture() as any;
  };
  await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g',
    tasks: [{ id: 'a', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] },
            { id: 'b', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/b/**'], dependsOn: [] }],
    sessionFactory: factory as any,
  });
  const impl = seen.filter(s => s.role === 'implementer');
  assert.ok(impl.length >= 1, 'implementer 必须真的被创建');
  assert.ok(impl.every(s => s.readOnly === false), 'implementer 必须可写');
  assert.ok(impl.every(s => s.hasGuard === true), 'implementer 必须带写域守卫（越界靠工具层拒绝）');
  assert.equal(seen.filter(s => s.role === 'verifier').length, 0,
    'verifier 不应创建模型会话——它的职责是确定性复跑验收命令，不是再问一次模型');
});

test('runOrg: verifier 拿不到 implementer 的自述（防被说服）', async () => {
  const prompts: string[] = [];
  const factory = () => ({
    async run(prompt: string) {
      prompts.push(prompt);
      return { ok: true, summary: 'IMPLEMENTER_SECRET_SUMMARY', turns: 1,
        usage: { input: 1, output: 1, cacheRead: 0, cacheCreate: 0 }, wallMs: 1, tasks: [], toolCalls: [] };
    },
  });
  await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g',
    tasks: [{ id: 'a', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] },
            { id: 'b', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/b/**'], dependsOn: [] }],
    sessionFactory: factory as any,
  });
  // verifier 不再收 prompt，所以"自述泄漏"的情况在结构上就不存在了：
  // 它只拿到验收命令并直接执行。这里断言的是这个结构性保证。
  assert.equal(prompts.filter(p => p.includes('独立验证')).length, 0,
    'verifier 不该收到任何 prompt——它只跑确定性验收');
});

// ── 并行：只有写域互斥才能并行（安全前提）──────────────────────
test('并行: 写域互斥的任务会被并行执行', async () => {
  let concurrent = 0;
  let peak = 0;
  const factory = () => ({
    async run() {
      concurrent++; peak = Math.max(peak, concurrent);
      await new Promise(r => setTimeout(r, 30));
      concurrent--;
      return { ok: true, summary: '', turns: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheCreate: 0 }, wallMs: 1, tasks: [], toolCalls: [] };
    },
  });
  const r = await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g', maxParallel: 3,
    tasks: [
      { id: 'a', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] },
      { id: 'b', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/b/**'], dependsOn: [] },
      { id: 'c', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/c/**'], dependsOn: [] },
    ],
    sessionFactory: factory as any,
  });
  assert.ok(peak >= 2, `写域互斥的任务必须并行（实测峰值并发 ${peak}）`);
  assert.ok((r.observedParallelism ?? 0) >= 2, '结果里要能观察到并行度');
});

test('并行: 写域冲突的任务严禁并行（会互相覆盖）', async () => {
  let concurrent = 0;
  let peak = 0;
  const factory = () => ({
    async run() {
      concurrent++; peak = Math.max(peak, concurrent);
      await new Promise(r => setTimeout(r, 30));
      concurrent--;
      return { ok: true, summary: '', turns: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheCreate: 0 }, wallMs: 1, tasks: [], toolCalls: [] };
    },
  });
  await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g', maxParallel: 3,
    tasks: [
      // 两者都写 src/shared/** → 必须串行
      { id: 'a', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/shared/**'], dependsOn: [] },
      { id: 'b', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/shared/x.ts'], dependsOn: [] },
    ],
    sessionFactory: factory as any,
  });
  assert.equal(peak, 1, `写域冲突的任务不能并行（实测峰值并发 ${peak}），否则会互相覆盖`);
});

test('并行: maxParallel=1 时退化为串行', async () => {
  let concurrent = 0;
  let peak = 0;
  const factory = () => ({
    async run() {
      concurrent++; peak = Math.max(peak, concurrent);
      await new Promise(r => setTimeout(r, 20));
      concurrent--;
      return { ok: true, summary: '', turns: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheCreate: 0 }, wallMs: 1, tasks: [], toolCalls: [] };
    },
  });
  await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g', maxParallel: 1,
    tasks: [
      { id: 'a', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] },
      { id: 'b', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/b/**'], dependsOn: [] },
    ],
    sessionFactory: factory as any,
  });
  assert.equal(peak, 1, 'maxParallel=1 必须串行（对照臂用）');
});

test('并行: 默认 maxParallel=1（19 §2 实测并行墙钟 6.1×，无证据支持默认开）', async () => {
  let concurrent = 0;
  let peak = 0;
  const factory = () => ({
    async run() {
      concurrent++; peak = Math.max(peak, concurrent);
      await new Promise(r => setTimeout(r, 20));
      concurrent--;
      return { ok: true, summary: '', turns: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheCreate: 0 }, wallMs: 1, tasks: [], toolCalls: [] };
    },
  });
  await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g',   // 不传 maxParallel
    tasks: [
      { id: 'a', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] },
      { id: 'b', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/b/**'], dependsOn: [] },
    ],
    sessionFactory: factory as any,
  });
  assert.equal(peak, 1, '默认必须串行；开并行要显式传 maxParallel 并自行承担成本');
});

// ── 合并成本：并行后必须跑一次全量门禁 ────────────────────────
test('合并成本: 批内并行后跑全量门禁并记录耗时', async () => {
  const r = await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g', maxParallel: 3,
    tasks: [
      { id: 'a', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] },
      { id: 'b', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/b/**'], dependsOn: [] },
    ],
    sessionFactory: fakeSession() as any,
  });
  assert.ok(r.merge, '批大小 >1 时必须做合并检查');
  assert.equal(typeof r.merge?.ms, 'number');
  assert.equal(r.merge?.ok, true, `合并门禁应通过：${r.merge?.failed}`);
});

test('合并成本: 串行时不做合并检查（批大小 1 无意义）', async () => {
  const r = await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g', maxParallel: 1,
    tasks: [
      { id: 'a', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] },
      { id: 'b', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/b/**'], dependsOn: [] },
    ],
    sessionFactory: fakeSession() as any,
  });
  assert.equal(r.merge, undefined, '串行不需要合并检查');
});

test('implementer prompt: 必须告诉模型不要重复跑测试、不要 ls 探索', async () => {
  // 回归：20 §10.5 实测这两句提示把 N=8 的成本比从 1.53× 降到 0.87×。
  // 删掉它们会让组织成本翻倍，而且是静默的——没有断言就发现不了。
  const prompts: string[] = [];
  const factory = () => ({
    async run(p: string) {
      prompts.push(p);
      return { ok: true, summary: '', turns: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheCreate: 0 }, wallMs: 1, tasks: [], toolCalls: [] };
    },
  });
  await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g', maxParallel: 1,
    // 必须 ≥2 个跨文件任务，否则 runOrg 按阈值拒绝组队，根本不会构造 prompt
    tasks: [{ id: 'a', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] },
            { id: 'b', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/b/**'], dependsOn: [] }],
    sessionFactory: factory as any,
  });
  const impl = prompts[0];
  assert.ok(impl, 'implementer prompt 必须存在（检查任务是否满足组队阈值）');
  assert.ok(impl.includes('不需要先用 ls/find 探索'), '缺这条会白烧一轮探索');
  assert.ok(impl.includes('不要再用 shell 重复跑'), '缺这条会白烧一轮重复测试');
  assert.match(impl, /验收命令/, '任务卡必须带验收命令');
});

// ── 轮数预算：压方差的主要手段（20 §11.1.5）──────────────────
test('轮数预算: maxTurnsPerRole 会传给 implementer（压方差）', async () => {
  // 实测方差主要来自轮数（8–14，1.8×），不是端点延迟。
  // 固定轮数预算是最直接的约束手段——所以它必须真的传下去，不能被默认值覆盖。
  const seen: number[] = [];
  const factory = () => ({
    async run(_p: string, maxTurns?: number) {
      seen.push(maxTurns ?? -1);
      return { ok: true, summary: '', turns: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheCreate: 0 }, wallMs: 1, tasks: [], toolCalls: [] };
    },
  });
  await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g', maxParallel: 1, maxTurnsPerRole: 6,
    tasks: [{ id: 'a', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] },
            { id: 'b', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/b/**'], dependsOn: [] }],
    sessionFactory: factory as any,
  });
  assert.ok(seen.length > 0, 'implementer 必须被调用');
  assert.ok(seen.every(n => n === 6), `maxTurnsPerRole 必须原样传给 session，实际收到 ${JSON.stringify(seen)}`);
});

// ── 中介变量：写域重叠判定（符号错误会让它永远报 0）──────────
test('contextOverlap: 同写域必须判重叠（** 不能短路成 false）', async () => {
  // 回归：初版遇到 ** 直接 return false，导致 `src/parser/**` 与它自己判不重叠，
  // 重叠任务集的 overlap 全报 0.00——一个让中介变量永久失效的错误。
  const { contextOverlap } = await import('../tools/fixture-hetero.mjs');
  assert.equal(contextOverlap({ writeScope: ['src/parser/**'] }, { writeScope: ['src/parser/**'] }), true);
  assert.equal(contextOverlap({ writeScope: ['src/a/**'] }, { writeScope: ['src/b/**'] }), false);
  assert.equal(contextOverlap({ writeScope: ['src/**'] }, { writeScope: ['src/a/x.ts'] }), true, '** 覆盖子路径');
  assert.equal(contextOverlap({ writeScope: ['docs/**'] }, { writeScope: ['src/**'] }), false);
});

test('编排: 验证通过后必须走完 review/integrate 释放租约', async () => {
  // 回归：组织臂只做 G3(自测)+G4(验证)，G5/G6 没有对应角色。
  // 不显式补 advance(review)/advance(integrate)，任务会停在 verifying、租约永不释放，
  // 下一个同写域任务永远 LEASE_CONFLICT（实测：4 张同写域卡只有第 1 张能跑）。
  const r = await runOrg({
    cfg: CFG, root: realRepo(), goal: 'g', maxParallel: 4,
    tasks: [
      { id: 'a', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/shared/**'], dependsOn: [] },
      { id: 'b', goal: 'g', acceptance: [{ cmd: ACCEPT, expect_exit: 0 }], writeScope: ['src/shared/**'], dependsOn: [] },
    ],
    sessionFactory: fakeSession() as any,
  });
  assert.equal(r.ok, true, `两个同写域任务应能串行完成：${r.runs.map(x => x.summary).join(' | ')}`);
  assert.equal(r.observedParallelism, 1, '同写域必须串行');
  const failed = r.runs.filter(x => x.role === 'implementer' && !x.ok);
  assert.equal(failed.length, 0, `不应有 implementer 失败：${failed.map(f => f.summary).join(' | ')}`);
});

// ── 结果结构 ─────────────────────────────────────────────────
test('runOrg: 返回结构包含角色运行记录与总用量', async () => {
  const r = await runOrg({ cfg: CFG, root: '/tmp', goal: 'g', tasks: [card()] });
  assert.ok('runs' in r && 'totalUsage' in r && 'wallMs' in r);
  assert.equal(typeof r.totalUsage.input, 'number');
});