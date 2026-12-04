// 组织臂（04 章）：Lead 规划 → Implementer 在租约内实现 → Verifier 独立复跑。
//
// 设计约束来自 04 章自己写的反证：
//   · 只在"跨 ≥2 文件 / ≥100 行 / 高风险"时才组队（§1.1），否则单 agent 更省
//   · Verifier 看不到 Implementer 的自述（§2），否则会被说服
//   · 写域冲突走拒绝而不是自动拆分（§5），自动决策最难审计
//   · 成本超 1.6× 且墙钟无改善 → 自动降级（§12）
//
// 刻意不做：事件邮箱、多 Implementer 并行、Reviewer rubric、仲裁。
// 那些只有在核心三链路被证明有价值之后才值得写；现在写就是"假装高级的抽象"。
import type { Usage } from './model.ts';
import { TaskGraph, OrgError, shouldUseOrg, scopeOverlap, type TaskCard } from './org.ts';
import { Session, type SessionEvents, type VerifyConfig, type RunResult } from './session.ts';
import { buildEvidence, writeEvidence } from './evidence.ts';
import type { MilestoneExecutor } from './longrun.ts';
import type { ToolContext } from './tools.ts';
import type { ModelConfig } from './model.ts';

export type RoleName = 'lead' | 'implementer' | 'verifier';

export interface RoleProfile {
  name: RoleName;
  /** 允许使用的工具白名单；undefined = 全部 */
  tools?: string[];
  /** 模型档位（见 model.ts 的 resolveModel） */
  tier: 'haiku' | 'sonnet' | 'opus' | 'reasoning';
  /** 是否允许写文件 */
  canWrite: boolean;
}

/**
 * 角色卡默认值（04 §3 的声明式 profile，但只保留当前真正用到的字段）。
 * 不给 system_prompt 单独文件：角色差异靠"工具面 + 写权限 + 任务卡"表达，
 * 三份 200 词的 prompt 文件没有实测支撑，属于 02 §17 说的"为未来造抽象"。
 */
export const ROLES: Record<RoleName, RoleProfile> = {
  lead: { name: 'lead', tier: 'reasoning', canWrite: false, tools: ['modou_query', 'modou_explore', 'modou_impact', 'task', 'finish'] },
  implementer: { name: 'implementer', tier: 'sonnet', canWrite: true },
  verifier: { name: 'verifier', tier: 'reasoning', canWrite: false, tools: ['test', 'shell', 'finish'] },
};

export interface OrgRunOptions {
  cfg: ModelConfig;
  root: string;
  graph?: ToolContext['graph'];
  goal: string;
  /** Lead 产出的任务卡；也可由调用方直接给（跳过规划） */
  tasks?: Array<Omit<TaskCard, 'status'>>;
  verify?: VerifyConfig;
  events?: SessionEvents;
  /** 每个角色的轮次上限 */
  maxTurnsPerRole?: number;
  /**
   * 已装载的 skill 段（58 章）。组织臂原先硬传 ''，
   * 内置方法论在 Lead/Implementer/Verifier 三个角色上全部失效。
   */
  skillSection?: string;
  /** 成本熔断：组织总 token 超过单 agent 估算的倍数即降级（04 §12 的 1.6×） */
  costCeilingRatio?: number;
  /** 单 agent 基线 token（用于成本熔断比较）。缺省则不做熔断。 */
  baselineTokens?: number;
  /**
   * 并行 Implementer 上限。
   *
   * **默认 1（串行）**：19 §2 的四臂实测显示并行墙钟 6.1× 而非目标 ≤0.8×，
   * 且 n=2 方差 3.4×，没有证据支持默认开并行。
   */
  maxParallel?: number;
  /**
   * 会话工厂。默认是真实 Session；测试注入假实现，
   * 这样"编排逻辑"可以无网络验证。
   */
  sessionFactory?: (cfg: ModelConfig, ctx: ToolContext, ev: SessionEvents) => Pick<Session, 'run'>;
}

export interface RoleRun {
  role: RoleName;
  ok: boolean;
  summary: string;
  turns: number;
  usage: Usage;
  wallMs: number;
  verify?: { ok: boolean; reason: string; baselineSource: 'git' | 'worktree' };
}

export interface OrgResult {
  ok: boolean;
  /** 是否满足 04 §1.1 的组队阈值 */
  usedOrg: boolean;
  reason: string;
  tasks: TaskCard[];
  runs: RoleRun[];
  totalUsage: Usage;
  wallMs: number;
  /** 是否因成本超限而降级 */
  degraded?: string;
  /**
   * 合并成本：批内并行后的全量门禁结果。
   * 不做这一步，并行的"省时间"是拿正确性换的。
   */
  merge?: { ok: boolean; failed: string[]; ms: number };
  /** 实际观察到的最大并行度（用于验证并行真的发生了） */
  observedParallelism?: number;
}

const ZERO: Usage = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
const add = (a: Usage, b: Usage): Usage => ({
  input: a.input + b.input, output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead, cacheCreate: a.cacheCreate + b.cacheCreate,
});

/**
 * 角色专属的工具上下文。
 * 关键：Implementer 带 orgGuard（越界写被工具层直接拒绝），
 * 其他角色 readOnly —— **权限靠 ctx 表达，不靠 prompt 请求**。
 */
function ctxFor(base: ToolContext, role: RoleProfile, guard?: ToolContext['orgGuard']): ToolContext {
  return {
    ...base,
    readOnly: !role.canWrite,
    orgGuard: guard,
    // 每个角色独立的账本：共享账本会让"这段源码我发过了"跨角色生效，
    // 但 Verifier 在独立上下文里并不真正持有那段源码——那会造成假的省 token。
    ledger: undefined,
    graphUsed: false,
  };
}

function evFor(outer: SessionEvents | undefined, role: RoleName): SessionEvents {
  if (!outer) return {};
  const tag = `[${role}] `;
  return {
    ...outer,
    onText: t => outer.onText?.(tag + t),
    onToolStart: (id, name, input) => outer.onToolStart?.(`${role}:${id}`, name, input),
    onToolResult: (id, name, out, ms) => outer.onToolResult?.(`${role}:${id}`, name, out, ms),
    onThinking: undefined,   // 多角色时思考流会互相干扰，不合并
  };
}

/**
 * 跑一个任务卡：Implementer 实现 → Verifier 独立复跑。
 * 两条硬规则：
 *   1. Verifier 只拿到"验收命令 + diff"，拿不到 Implementer 的 summary；
 *   2. 两者用不同的 ctx（Verifier readOnly），权限差异不是靠 prompt 约定。
 */
async function runTask(
  opts: OrgRunOptions, graph: TaskGraph, taskId: string,
): Promise<{ impl: RoleRun; verify?: RoleRun }> {
  const card = graph.get(taskId);
  const owner = `impl-${taskId}`;
  // 租约冲突直接抛——不自动等待/拆分（04 §5）
  graph.claim(taskId, owner);

  const base: ToolContext = {
    root: opts.root, graph: opts.graph, readOnly: false, tasks: [],
    onTasks: () => {}, allowShell: true, sandbox: process.env.MODOU_NO_SANDBOX !== '1',
  };

  const mk = opts.sessionFactory ?? ((c, x, e) => new Session(c, x, e, undefined, undefined, opts.skillSection ?? ''));
  const implSession = mk(
    opts.cfg,
    ctxFor(base, ROLES.implementer, { taskId, owner, assertWritable: p => graph.assertWritable(taskId, owner, p) }),
    evFor(opts.events, 'implementer'),
  );
  const t0 = performance.now();
  // 任务卡里已经指明了测试命令和写域，不需要模型先 ls -R 探索。
  // 实测（20 §10.5）：8 个任务每个都花 3 轮在"ls -R + 读测试 + 读源码"上，
  // 其中 ls -R 完全冗余；且改完常用 test 工具跑一遍、又用 shell 再跑一遍同一测试。
  // 这一个 prompt 改动把 N=8 的成本比从 1.53× 降到 0.87×。
  const implRes = await implSession.run(
    [
      `任务：${card.goal}`,
      '',
      `验收命令（这是唯一判据，通过即完成）：`,
      ...card.acceptance.map(a => `  ${a.cmd}`),
      '',
      `写域（只能改这些路径）：${card.writeScope.join(', ')}`,
      '',
      '提示：验收命令已经指明了测试文件，不需要先用 ls/find 探索仓库结构。',
      '改完后用 test 工具跑一次验收命令即可；**不要再用 shell 重复跑同一个测试**。',
    ].join('\n'),
    opts.maxTurnsPerRole ?? 40,
  );
  const impl: RoleRun = {
    role: 'implementer', ok: implRes.ok, summary: implRes.summary,
    turns: implRes.turns, usage: implRes.usage, wallMs: Math.round(performance.now() - t0),
  };

  // 自测门禁：Implementer 自己的验收必须先过，否则不值得花 Verifier 的钱
  graph.advance(taskId, 'self-test', implRes.ok);
  if (!implRes.ok) return { impl };

  // 独立验证（04 §7 G4）：**直接跑验收命令**，不让模型自由发挥。
  //
  // 初版让 verifier 也当一个 agent（给它 test/shell 工具让它自己决定跑什么），
  // 结果它要么空转 12 轮打满、要么把"我看了代码觉得对"当成结论——
  // 那正好是 04 §2 说的"作者给自己签字"的翻版，只不过换了个角色。
  //
  // 验证的本质是**确定性地复跑验收命令并解析用例计数**，不是再问一次模型。
  const t1 = performance.now();
  const { runGate, captureBaseline, listGuardedFiles } = await import('./verify.ts');
  const baseline = captureBaseline(opts.root, listGuardedFiles(opts.root));
  const rep = runGate(
    opts.root,
    card.acceptance.map(a => ({ cmd: a.cmd, expect_exit: a.expect_exit })),
    baseline,
    { sandbox: process.env.MODOU_NO_SANDBOX !== '1', flakyPolicy: 'auto' },
  );
  const reason = rep.ok
    ? rep.gates.map(g => g.reason).join('；')
    : rep.gates.filter(g => !g.ok).map(g => g.reason).join('；');
  const verify: RoleRun = {
    role: 'verifier', ok: rep.ok, summary: reason,
    turns: 0, usage: { ...ZERO }, wallMs: Math.round(performance.now() - t1),
    verify: { ok: rep.ok, reason, baselineSource: rep.baselineSource },
  };
  opts.events?.onVerifyStart?.();
  opts.events?.onVerifyResult?.({ ok: verify.ok, reason });

  graph.advance(taskId, 'verify', verify.ok);
  // 组织臂只做 G3–G4。G5 review、G6 integrate 没有对应角色，
  // 必须显式标记"跳过"才能让任务变 done 并释放租约。
  // 不补这一步的后果：任务永远停在 verifying，租约永不释放，
  // 下一个同写域任务永远 LEASE_CONFLICT（实测：4 张同写域卡只有第 1 张能跑）。
  if (verify.ok) {
    graph.advance(taskId, 'review', true);
    graph.advance(taskId, 'integrate', true);
  }
  return { impl, verify };
}

/**
 * 合并成本检查：批内并行跑完后，把**所有**并行任务的验收命令一起跑一遍。
 * 这是并行的真实代价——两个 Implementer 各自通过了自己的验收，
 * 不代表它们没把对方的文件改坏。
 */
async function mergeCheck(opts: OrgRunOptions, batch: TaskCard[]): Promise<{ ok: boolean; failed: string[] }> {
  const { runGate, captureBaseline, listGuardedFiles } = await import('./verify.ts');
  const allCmds = batch.flatMap(c => c.acceptance.map(a => ({ cmd: a.cmd, expect_exit: a.expect_exit })));
  const baseline = captureBaseline(opts.root, listGuardedFiles(opts.root));
  const rep = runGate(opts.root, allCmds, baseline, {
    sandbox: process.env.MODOU_NO_SANDBOX !== '1', flakyPolicy: 'auto',
  });
  return { ok: rep.ok, failed: rep.gates.filter(g => !g.ok).map(g => g.cmd) };
}

/**
 * 组织臂入口。
 * 若任务不满足 04 §1.1 的组队阈值，直接返回 usedOrg=false —— 由调用方走单 agent，
 * 而不是在这里偷偷组队。阈值是设计约束，不是建议。
 */
export async function runOrg(opts: OrgRunOptions): Promise<OrgResult> {
  const t0 = performance.now();
  const cards = opts.tasks ?? [];

  // 阈值判定：拿不到任务卡时按"未知规模"处理，保守走组织（宁可多花也不漏验证）
  const files = cards.reduce((n, c) => n + c.writeScope.length, 0);
  const verdict = cards.length
    ? shouldUseOrg({ files: Math.max(files, cards.length), lines: 0, touchesPublicApi: false, risk: 'low' })
    : { org: true, reason: '无任务卡，按保守策略组队' };

  if (cards.length && !verdict.org) {
    return {
      ok: false, usedOrg: false, reason: verdict.reason, tasks: [], runs: [],
      totalUsage: { ...ZERO }, wallMs: Math.round(performance.now() - t0),
      degraded: '未达组队阈值，应走单 agent',
    };
  }

  // 建 DAG：acceptance 必填、无环（org.ts 会在构建期抛）
  let graph: TaskGraph;
  try {
    graph = TaskGraph.from(cards);
  } catch (e) {
    const err = e as OrgError;
    return {
      ok: false, usedOrg: true, reason: `${err.code}: ${err.message}`, tasks: [], runs: [],
      totalUsage: { ...ZERO }, wallMs: Math.round(performance.now() - t0),
    };
  }

  const runs: RoleRun[] = [];
  let total: Usage = { ...ZERO };
  let allOk = true;
  let degraded: string | undefined;
  let merge: OrgResult['merge'];
  let maxObserved = 0;
  const maxParallel = Math.max(1, opts.maxParallel ?? 1);   // 见 19 §6：默认串行

  /** 把 ready 任务按写域互斥贪心分组。 */
  const buildBatch = (ready: TaskCard[]): TaskCard[] => {
    const batch: TaskCard[] = [];
    for (const t of ready) {
      if (batch.length >= maxParallel) break;
      const clash = batch.some(b => scopeOverlap(t.writeScope, b.writeScope) !== null);
      if (!clash) batch.push(t);
    }
    return batch;
  };

  // 按就绪顺序推进（当前 DAG 深度优先；真正的并行留给"多 Implementer"之后的事）
  while (true) {
    const ready = graph.ready();
    if (!ready.length) break;
    const batch = buildBatch(ready);
    if (!batch.length) break;   // 全冲突且无可推进，避免死循环
    maxObserved = Math.max(maxObserved, batch.length);

    // 批内并行：每个任务各自 claim 租约（claim 会再校验一次冲突，双保险）
    const settled = await Promise.allSettled(batch.map(c => runTask(opts, graph, c.id)));
    for (const [i, res] of settled.entries()) {
      const card = batch[i];
      if (res.status === 'rejected') {
        const err = res.reason as OrgError;
        runs.push({
          role: 'implementer', ok: false, summary: `${err.code ?? 'ERR'}: ${err.message}`,
          turns: 0, usage: { ...ZERO }, wallMs: 0,
        });
        allOk = false;
        graph.markFailed(card.id);
        continue;
      }
      runs.push(res.value.impl);
      total = add(total, res.value.impl.usage);
      if (res.value.verify) { runs.push(res.value.verify); total = add(total, res.value.verify.usage); }
      const taskOk = res.value.verify ? res.value.verify.ok : res.value.impl.ok;
      if (!taskOk) allOk = false;
    }

    // 合并成本门禁（仅当批内有 >1 个任务时才有意义）
    if (batch.length > 1) {
      const t = performance.now();
      const merged = await mergeCheck(opts, batch);
      merge = { ...merged, ms: Math.round(performance.now() - t) };
      if (!merged.ok) allOk = false;
    }

    // 成本熔断（04 §12）
    if (opts.baselineTokens && opts.costCeilingRatio) {
      const ratio = total.input / Math.max(1, opts.baselineTokens);
      if (ratio > opts.costCeilingRatio) {
        degraded = `组织成本已 ${ratio.toFixed(2)}× 单 agent，超 ${opts.costCeilingRatio}× 上限，熔断`;
        allOk = false;
        break;
      }
    }
  }

  return {
    ok: allOk, usedOrg: true, reason: verdict.reason,
    tasks: graph.all(), runs, totalUsage: total,
    wallMs: Math.round(performance.now() - t0), degraded, merge,
    observedParallelism: maxObserved,
  };
}
/**
 * 让一个里程碑的 intent 由单 agent 执行（12 §5.1 + §5.2 的接线）。
 *
 * 这是阶段 1 A/B 配对的前提：没有它，B 臂（kernel+longrun）只有验收没有执行，
 * 配对不成立（实测：LongRun 里 0 处 streamMessage 调用）。
 *
 * 刻意不做的事：
 *   - 不让组织层参与（里程碑是串行的，并行是 M3 的事，混进来两组变量一起动）
 *   - 不在执行器里跑验收（验收由 LongRun.step 统一走 runGate，那是唯一"通过"来源）
 */
export interface ExecutorOptions {
  /**
   * 落库（53 章问题二）。不给则 tool_calls / turns / coverage_gaps 全丢，
   * `modou stats` 对长任务失明——实测：120528 token 的 run 一条数据都没落库。
   */
  store?: import('./store.ts').Store;
  /**
   * 已装载的 skill 段（58 章）。不给则长任务里的 agent 拿不到任何方法论——
   * 实测 58 章之前 `run long` 与组织臂的 Session 都硬传 `''`。
   */
  skillSection?: string;
  /**
   * 证据包标签（53 章问题一）。给了就为每个里程碑写
   * `.modou/runs/<label>-<stepId>.json`，26 章"第三档"才有证据可查。
   *
   * 用 label 而不是随机 id：同一个 run 的多个里程碑要能按名字找到，
   * 也是重跑时覆盖同一份文件的依据。
   */
  evidenceLabel?: string;
  /**
   * Session 工厂（58 章加）。默认 new Session(...)。
   *
   * 为什么需要：`skillSection` 是否正确传下去是**装配问题**，
   * 源码文本断言（"代码里出现了 opts.skillSection"）抓不住它——
   * 实测把传参改成空串，那种断言照样绿。
   * 有了注入点，测试可以断言"执行器真的把 skillSection 给了 Session"。
   *
   * 与 runOrg.sessionFactory 同一个设计：生产用一个、测试换一个，
   * 两个真实调用点（这就是原则 6 说的"抽象要有两个使用者"）。
   */
  sessionFactory?: (cfg: ModelConfig, ctx: ToolContext, events: SessionEvents) => Pick<Session, 'run'>;
}

export function makeMilestoneExecutor(
  cfg: ModelConfig,
  ctx: ToolContext,
  events?: SessionEvents,
  opts: ExecutorOptions = {},
): MilestoneExecutor {
  return async ({ stepId, intent, accept, goal }) => {
    const prompt = [
      `# 当前里程碑：${stepId}`,
      ``,
      `## 总目标`,
      goal,
      ``,
      `## 这一步要做什么`,
      intent,
      ``,
      `## 完成标准（由外部验收器执行，你不需要自己跑）`,
      ...accept.map(c => `- \`${c}\``),
      ``,
      `只做这一步需要做的事。不要顺手改无关代码，不要提前做后面里程碑的工作。`,
      `改完调用 finish，summary 说清改了什么。`,
    ].join('\n');

    const session = opts.sessionFactory
      ? opts.sessionFactory(cfg, ctx, events ?? {})
      : new Session(cfg, ctx, events ?? {}, undefined, undefined, opts.skillSection ?? '', opts.store);
    try {
      const r = await session.run(prompt);
      if (opts.evidenceLabel) writeRunEvidence(ctx.root, cfg.model, `${opts.evidenceLabel}-${stepId}`, prompt, r);
      return { ok: r.ok, summary: r.summary, tokens: r.usage.input + r.usage.output };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  };
}

/**
 * 写一份里程碑证据包（53 章问题一）。
 *
 * **失败不能拖垮执行**：证据包是可回溯性增强，不是验收的一部分；
 * 但必须说出来，否则"为什么这次没有证据"事后无从查。
 */
function writeRunEvidence(root: string, model: string, runId: string, task: string, r: RunResult): void {
  try {
    const pack = { ...buildEvidence(root, model, task, r), run_id: runId };
    writeEvidence(root, pack);
  } catch (e) {
    process.stderr.write(`证据包写入失败（不影响里程碑）：${(e as Error).message}\n`);
  }
}
