// 长任务执行（12 §5）：里程碑驱动 + 幂等重放 + 止损。
// 这一层刻意不碰模型：里程碑的推进只看验收命令的退出码，重放只看 hash。
// 模型负责"怎么改"，这里负责"改到哪了、能不能重来、什么时候该停"。
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunDir, type JournalEvent, type RunState } from './journal.ts';
import { classifyCommand, type ApprovalGate } from './approval.ts';

export interface StepResult {
  stepId: string;
  inputHash: string;
  envHash: string;
  outputHash: string;
  sideEffects: string[];
  spec: (root: string) => Promise<{ ok: boolean; error?: string; outputHash?: string }>;
}

export interface StopPolicy {
  /** 同类失败连续 N 次即停（12 §5.6，DSH 默认 3） */
  sameFailureStreak: number;
  /** 不同类失败总次数上限 */
  totalFailures: number;
}

export const DEFAULT_STOP: StopPolicy = { sameFailureStreak: 3, totalFailures: 5 };

export interface LongRunOptions {
  root: string;
  runId: string;
  goal: string;
  /** 里程碑契约（12 §5.1）：intent 是「做什么」，accept 是「怎么验」 */
  milestones: Array<{
    id: string;
    intent?: string;
    accept: string[];
    status?: 'pending' | 'done' | 'failed';
    budget?: { tokens: number; minutes: number };
  }>;
  budget: { tokens: number; minutes: number };
  stop?: StopPolicy;
  /**
   * 授权门（12 §5.8）。长任务必须给——否则 R17（shell 绕过）在这条路径上敞着。
   * 不给时按"默认拒绝出网"处理：验收命令里出现 R2 能力即失败。
   */
  approval?: ApprovalGate;
  /**
   * 里程碑执行器（12 §5.1 的 intent 由它消费）。
   *
   * **不给时退化为纯验收**：只跑 accept 命令判退出码。这是 36 章之前的行为，
   * 也是没有模型配置时的合法用法（比如人工改完代码后只想想验一下）。
   *
   * 给了之后，step() 会先让执行器做 `intent` 描述的事，再跑验收。
   * 这条接线是阶段 1 A/B 配对的前提——否则 B 臂（kernel+longrun）
   * 根本没有"跑任务"这一步，配对无从谈起。
   */
  executor?: MilestoneExecutor;
  /**
   * 允许覆盖同名 run（53 章问题三）。默认 false：静默覆盖会把上一次的
   * 失败轨迹从 state.json 里抹掉，而那正是最值钱的诊断信息。
   */
  allowReuse?: boolean;
}

/**
 * 里程碑执行器：把一个 intent 变成代码改动。
 *
 * 返回 `{ ok: false }` 时不跑验收——执行都失败了，验收没有意义，
 * 而且要立刻计入止损（同类失败连续 3 次即停）。
 */
export type MilestoneExecutor = (args: {
  /** 里程碑 id（用于日志与止损） */
  stepId: string;
  /** 12 §5.1 的 intent：这一步要做什么 */
  intent: string;
  /** 该里程碑的验收命令，给执行器作参考（它知道"做到什么算完"） */
  accept: string[];
  /** run 级目标，执行器可以据此理解上下文 */
  goal: string;
}) => Promise<{ ok: boolean; summary?: string; error?: string; tokens?: number }>;

export class StopError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export function sha(s: string): string { return createHash('sha256').update(s).digest('hex').slice(0, 16); }

/**
 * 失败分类：hash(归一化后的错误文本)。
 *
 * **不能把 stepId 混进来**：最初实现是 hash(phase=stepId, stderr)，结果每个 step 的
 * 相同错误都成了不同的类，"连续 3 次"永远不会触发——止损形同虚设。
 * 分类要回答的是"这是什么错"，不是"错在哪一步"；"在哪一步"由事件日志本身记录。
 *
 * 归一化必须去掉数字/路径/时间，否则同类错误的文本每次都不一样。
 */
export function failureClass(_phase: string, stderr: string): string {
  const normalized = stderr
    .slice(0, 200)
    .replace(/\d+/g, 'N')
    .replace(/\/[\w./-]+/g, 'P')
    .replace(/\s+/g, ' ')
    .trim();
  return sha(normalized || 'empty');
}

/** 收集环境指纹：lockfile、工具版本、git HEAD、工作区状态。任一变化都不能跳过重放。 */
export function envHash(root: string): string {
  const parts: string[] = [];
  for (const f of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'go.sum']) {
    try { parts.push(f + ':' + sha(readFileSync(join(root, f), 'utf8'))); } catch { /* 没有就算了 */ }
  }
  parts.push('node:' + process.version);
  // stderr 吞掉：新仓库没有 HEAD 是**预期情况**（下面就有 catch 分支处理），
  // 不该让 git 的"致命错误"打到用户终端（59 章）。
  const quiet = { cwd: root, encoding: 'utf8' as const, stdio: ['ignore', 'pipe', 'pipe'] as ('ignore' | 'pipe')[] };
  try { parts.push('head:' + execFileSync('git', ['rev-parse', 'HEAD'], quiet).trim()); } catch { parts.push('head:none'); }
  try {
    const st = execFileSync('git', ['status', '--porcelain'], quiet);
    parts.push('dirty:' + sha(st));
  } catch { parts.push('dirty:unknown'); }
  return sha(parts.join('|'));
}

/** 跑一条验收命令，返回退出码与输出。只认退出码，不认自述。 */
export function runAccept(root: string, cmd: string, timeoutMs = 600_000): { code: number; out: string } {
  try {
    const out = execFileSync('bash', ['-c', `set -o pipefail\n${cmd}`], { cwd: root, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 << 20 });
    return { code: 0, out };
  } catch (e: any) {
    return { code: e.status ?? 1, out: String(e.stdout ?? '') + String(e.stderr ?? '') };
  }
}

/**
 * 长任务 run 的最小闭环：
 *   start()   → 建盘上状态
 *   resume()  → 校验 + 重放已完成步骤 + 继续
 *
 * 幂等的关键：跳过必须**双 hash 同时命中**（input + env）。
 * 只看"改动文件集合"会在最需要它的场景误判（12 §5.3）。
 */
export class LongRun {
  private rd: RunDir;
  private root: string;
  private stopPolicy: StopPolicy;
  /** 本次进程内已执行过的步骤：stepId → {inputHash, envHash} */
  private done = new Map<string, { inputHash: string; envHash: string }>();

  private approval?: ApprovalGate;

  /** run id：检查点的 ref 命名空间要用（refs/modou/<runId>/<seq>）。 */
  private runId: string;

  private executor?: MilestoneExecutor;

  private constructor(root: string, runId: string, rd: RunDir, stop: StopPolicy,
                      approval?: ApprovalGate, executor?: MilestoneExecutor) {
    this.root = root;
    this.runId = runId;
    this.rd = rd;
    this.stopPolicy = stop;
    this.approval = approval;
    this.executor = executor;
  }

  static start(opts: LongRunOptions): LongRun {
    const rd = RunDir.create(opts.root, opts.runId, opts.goal, opts.milestones as any, opts.budget,
      { allowReuse: opts.allowReuse });
    rd.acquireLock();
    const lr = new LongRun(opts.root, opts.runId, rd, opts.stop ?? DEFAULT_STOP, opts.approval, opts.executor);
    lr.rd.append({ step_id: 'start', kind: 'intent', note: opts.goal });
    return lr;
  }

  /**
   * 从一个已存在的 run 恢复。
   * 拒绝条件（12 §5.9）：状态缺失、seq 不连续、ref 不一致——一律不猜。
   */
  static resume(root: string, runId: string, opts: Partial<LongRunOptions> = {}): { run: LongRun; state: RunState; replayed: number } {
    const rd = RunDir.at(root, runId);
    if (!rd.exists()) throw new StopError('NO_STATE', `run ${runId} 不存在（state.json 缺失）`);
    rd.truncateTornTail();        // kill -9 后的半行先截掉
    rd.assertSeqContiguous();     // 不连续就不续跑
    rd.acquireLock();             // 拿不到锁说明另一进程在跑
    const state = rd.readState();
    const lr = new LongRun(root, runId, rd, opts.stop ?? DEFAULT_STOP, opts.approval, opts.executor);

    // 重放已完成步骤：从事件日志重建 done 表。
    //
    // **必须排除失败记录**：失败的结果事件也带 input_hash/env_hash
    // （见 step() 里 `failure_class: fc` 那条 append），只按"有 hash"判会把
    // 失败的步骤当成已完成。实测后果：一个 failed 的里程碑在 resume 后
    // 被 cached 跳过并返回 ok=true——失败被伪装成成功。
    let replayed = 0;
    for (const ev of rd.readEvents()) {
      if (ev.kind === 'result' && ev.input_hash && ev.env_hash && !ev.failure_class) {
        lr.done.set(ev.step_id, { inputHash: ev.input_hash, envHash: ev.env_hash });
        replayed++;
      }
    }
    // epoch 单调递增：旧 epoch 的写入由调用方按 epoch 拒绝
    const next: RunState = { ...state, epoch: state.epoch + 1, updatedAt: new Date().toISOString() };
    rd.writeStateAtomic(next);
    rd.append({ step_id: 'resume', kind: 'epoch', note: `epoch ${state.epoch} → ${next.epoch}` });
    return { run: lr, state: next, replayed };
  }

  get runDir(): RunDir { return this.rd; }

  /**
   * 续跑剩余里程碑（跨进程断点续跑的实际执行部分）。
   *
   * 与 `resume()` 的分工：`resume()` 只做校验+重放，不花 token（诊断用）；
   * `continueRemaining()` 才是真正"接着干活"。
   *
   * 四条设计规则（见 docs/45）：
   *   1. 里程碑从 state.json 读，不从调用方传——续跑的定义就是"另一个进程从磁盘接着跑"
   *   2. 只跑 status === 'pending' 的。done 跳过，failed 也不再跑（失败即停的语义）
   *   3. 失败即停，不跳过。里程碑之间有真实依赖，跳过会产出级联失败且掩盖真问题
   *   4. 每步之前重新读 state —— 万一进程在两步之间又崩了，下次 resume 能看到最新状态
   */
  async continueRemaining(executor?: MilestoneExecutor): Promise<{
    ran: string[]; skipped: string[]; corrected: string[]; failed: string | null;
    budget?: { tokens: number; minutes: number; budgetTokens: number; budgetMinutes: number };
  }> {
    const ran: string[] = [];
    const skipped: string[] = [];
    // corrected：事件日志说完成过、但 state.json 的 status 落后，本次只修状态不重跑
    const corrected: string[] = [];
    if (executor) this.executor = executor;

    // 每轮重新读 state：上一步可能刚改过 status
    for (;;) {
      const state = this.rd.readState();
      const pending = state.milestones.filter(m => m.status === 'pending');
      // 每轮**重算** skipped，不要累加 —— 累加会产生重复（实测 ["m1","m2","m1","m2","m3",...]）
      skipped.length = 0;
      for (const m of state.milestones) if (m.status !== 'pending') skipped.push(m.id);
      if (!pending.length) return { ran, skipped, corrected, failed: null };

      const next = pending[0];
      // 预算硬顶（12 §5.7）：任一档触发即停，不继续烧
      const over = this.budgetExhausted();
      if (over) {
        const u = this.budgetUsage();
        const detail = over === 'tokens'
          ? `token 已用 ${u.tokens}/${u.budgetTokens}`
          : `墙钟已用 ${u.minutes}/${u.budgetMinutes} 分钟`;
        this.rd.append({ step_id: 'budget', kind: 'stop', note: `预算耗尽（${over}）：${detail}` });
        return { ran, skipped, corrected, failed: `__BUDGET_${over.toUpperCase()}__`, budget: u };
      }
      // 有 failed 的里程碑时不继续：后续里程碑依赖前序状态（规则 3）
      if (state.milestones.some(m => m.status === 'failed')) {
        return { ran, skipped, corrected, failed: state.milestones.find(m => m.status === 'failed')!.id };
      }
      if (!next.intent) {
        // 没有 intent 就无法执行（与 step() 的规则一致，不猜）
        this.markMilestone(next.id, 'failed');
        return { ran, skipped, corrected, failed: next.id };
      }

      const r = await this.step(next.id, `${next.id}:${next.intent}`, next.accept);
      // 缓存命中的情况：事件日志说它完成过，但 state.json 的 status 落后了
      // （markMilestone 写回失败会被 catch 掉，见 §8.4）。这时**不能算作"又跑了一次"**，
      // 但必须把状态修正过来，否则每次续跑都会重复走这个分支。
      if (r.cached) {
        corrected.push(next.id);
        this.markMilestone(next.id, 'done');
        continue;
      }
      ran.push(next.id);
      if (!r.ok) return { ran, skipped, corrected, failed: next.id };
      this.markMilestone(next.id, 'done');
    }
  }

  /** 已执行完成的步骤数（含从日志重放出来的）。 */
  get completedSteps(): number { return this.done.size; }

  /**
   * 执行一个里程碑的验收。
   * 幂等：若该 step 的 input/env 双 hash 与日志一致，直接跳过并返回 cached。
   */
  async step(stepId: string, input: string, accept: string[]): Promise<{ ok: boolean; cached: boolean; code?: number; error?: string }> {
    const inputHash = sha(input);
    const eHash = envHash(this.root);

    // 双 hash 命中才跳过
    const prev = this.done.get(stepId);
    if (prev && prev.inputHash === inputHash && prev.envHash === eHash) {
      this.rd.append({ step_id: stepId, kind: 'result', input_hash: inputHash, env_hash: eHash, note: 'cached (双 hash 命中)' });
      return { ok: true, cached: true };
    }
    if (prev) {
      // 只有一半命中：必须重跑，并记录原因
      this.rd.append({ step_id: stepId, kind: 'intent', input_hash: inputHash, env_hash: eHash,
        note: `invalidated_by: ${prev.inputHash !== inputHash ? 'input' : 'env'}` });
    } else {
      this.rd.append({ step_id: stepId, kind: 'intent', input_hash: inputHash, env_hash: eHash });
    }

    // 执行器（12 §5.1）：让 intent 变成代码改动，然后才谈验收。
    // 放在缓存判断之后、授权门之前——缓存的步骤不该重复花 token 重跑一遍。
    if (this.executor) {
      const m = this.rd.readState().milestones.find(x => x.id === stepId);
      if (!m?.intent) {
        // 没有 intent 就不能执行。这时**不猜**：直接失败并说清，
        // 而不是"跳过执行直接验收"——那会让调用方以为 agent 跑过了。
        const msg = `里程碑 ${stepId} 没有 intent，执行器无从下手（12 §5.1 要求每个里程碑写清这一步做什么）`;
        const fc = failureClass(stepId, 'NO_INTENT');
        this.rd.append({ step_id: stepId, kind: 'result', failure_class: fc, note: msg });
        this.checkStop(fc);
        return { ok: false, cached: false, code: 1, error: msg };
      }
      this.rd.append({ step_id: stepId, kind: 'intent', note: `executor: ${m.intent.slice(0, 80)}` });
      const ex = await this.executor({
        stepId, intent: m.intent, accept, goal: this.rd.readState().goal,
      });
      this.rd.append({
        step_id: stepId, kind: 'usage',
        note: `executor ok=${ex.ok} tokens=${ex.tokens ?? 0}${ex.error ? ' err=' + ex.error.slice(0, 80) : ''}`,
      });
      if (!ex.ok) {
        // 执行失败就**不跑验收**：代码都没改对，验收结果是噪声，
        // 而且会把"执行失败"伪装成"测试失败"，归因会错。
        const fc = failureClass(stepId, ex.error ?? 'EXECUTOR_FAILED');
        this.rd.append({ step_id: stepId, kind: 'result', failure_class: fc, note: `执行失败：${ex.error ?? ''}` });
        this.checkStop(fc);
        return { ok: false, cached: false, code: 1, error: `执行失败：${ex.error ?? ''}` };
      }
    }

    // 授权门（12 §5.8）：验收命令也会出网（如 `npm test` 里装依赖、脚本里 curl）。
    // 必须在执行前判——否则 R17 在长任务路径上敞着。
    for (const cmd of accept) {
      const v = classifyCommand(cmd);
      if (v.level === 'R3') {
        const fc = failureClass(stepId, `R3:${cmd}`);
        this.rd.append({ step_id: stepId, kind: 'result', failure_class: fc, note: `R3 拒绝：${cmd}` });
        return { ok: false, cached: false, code: 1, error: `R3 拒绝：${v.reason}` };
      }
      if (v.level === 'R2') {
        const host = (v.need as any)?.host ?? '<unspecified>';
        // 没给 approval 时默认拒绝出网（宁可不跑，不可静默放开）
        const allowed = this.approval ? this.approval.consume(host) : false;
        if (!allowed) {
          const fc = failureClass(stepId, `R2:${host}`);
          this.rd.append({ step_id: stepId, kind: 'result', failure_class: fc, note: `R2 需授权：${cmd}（${host}）` });
          return { ok: false, cached: false, code: 1, error: `R2 需授权：${v.reason}（目标 ${host}）` };
        }
      }
    }

    // 实验开关（42 §4.1）：关掉外部判定，只留注入块，用于区分两个机制各自的贡献。
    //
    // **这不是给生产用的。** 关掉之后，空测试集、--passWithNoTests 这些假绿
    // 会重新出现（12 §5.5 花整节篇幅要防的东西）。所以它必须：
    //   1. 只在显式设置环境变量时生效
    //   2. 在事件日志里留下醒目记录，事后能看出来这次跑的不是正常路径
    const NO_GATE = process.env.MODOU_EXPERIMENT_NO_GATE === '1';
    if (NO_GATE) {
      this.rd.append({ step_id: stepId, kind: 'intent', note: '⚠ 实验模式：跳过 runGate（假绿防护失效，不可用于生产）' });
      process.stderr.write('[longrun] ⚠ MODOU_EXPERIMENT_NO_GATE=1：本次不跑 runGate，验收防护失效\n');
    }

    // 验收走 verify.runGate 而不是裸 runAccept：长任务的验收不能比 M3 的验证器更弱。
    // 之前只认退出码，于是"空测试集"和"--passWithNoTests"都能让里程碑过关——
    // 那正好是 12 §5.5 花了整节篇幅要防的假绿。
    const { runGate, captureBaseline, listGuardedFiles } = await import('./verify.ts');
    const baseline = captureBaseline(this.root, listGuardedFiles(this.root));
    const rep = NO_GATE
      // 实验路径：只认退出码（比 runGate 弱得多，见上方警告）
      ? { ok: accept.every(cmd => runAccept(this.root, cmd).code === 0), gates: [] as any[] }
      : runGate(this.root, accept.map(cmd => ({ cmd, expect_exit: 0 })), baseline, {
          sandbox: process.env.MODOU_NO_SANDBOX !== '1', flakyPolicy: 'auto',
        });
    if (!rep.ok) {
      const failed = rep.gates.find(g => !g.ok)!;
      const fc = failureClass(stepId, failed.stdoutTail);
      this.rd.append({ step_id: stepId, kind: 'result', input_hash: inputHash, env_hash: eHash,
        failure_class: fc, note: `exit=${failed.exitCode} cmd=${failed.cmd} reason=${failed.reason}` });
      this.checkStop(fc);
      // 只有"验收不通过"才把里程碑标 failed。授权门拒绝/执行器异常不是
      // 里程碑本身的失败——它们可以在修好环境后重试，标 failed 会让它永久不可续跑。
      this.markMilestone(stepId, 'failed');
      // 验收格式限制要**说清怎么改**（53 章问题四）：只说"无法解析用例计数"，
      // 用户不知道是自己的 accept 命令不是测试，会以为是 harness 坏了。
      const hint = failed.reason.startsWith('无法解析用例计数')
        ? '\n提示：run long 的 accept 必须是能产出用例计数的测试命令（node --test / npm test）。'
          + '`test -f x` 这类存在性检查请改写成一个真的测试文件——'
          + '否则"空测试集算通过"的假绿会回来（12 §5.5）。'
        : '';
      return { ok: false, cached: false, code: failed.exitCode, error: `${failed.reason}${hint}\n${failed.stdoutTail.slice(-600)}` };
    }

    // 检查点（12 §5.2）：每步成功后在影子 ref 上留一份代码快照。
    // 放在这里而不是开头：只对"验收通过"的状态建快照，回滚时才有意义。
    // **快照失败不能拖垮主流程**——它是可回溯性增强，不是验收的一部分；
    // 但必须记进事件，否则"为什么这一步没快照"事后无从查。
    let snapshotNote = '';
    try {
      const { snapshot, canSnapshot } = await import('./checkpoint.ts');
      if (canSnapshot(this.root)) {
        const seq = this.rd.readEvents().filter(e => e.kind === 'result').length;
        const snap = snapshot(this.root, this.runId, seq);
        snapshotNote = snap.reused ? ` | snapshot 复用 ${snap.commit?.slice(0, 8)}` : ` | snapshot ${snap.commit?.slice(0, 8)}`;
        if (snap.skipped.length) snapshotNote += `（跳过 ${snap.skipped.length} 个敏感/超大文件）`;
      }
    } catch (e) {
      snapshotNote = ` | snapshot 失败：${(e as Error).message.slice(0, 80)}`;
    }

    this.rd.append({
      step_id: stepId, kind: 'result', input_hash: inputHash, env_hash: eHash, side_effects: [],
      note: snapshotNote.trim() || undefined,
    });
    this.done.set(stepId, { inputHash, envHash: eHash });
    // 把状态写回 state.json —— 跨进程续跑的唯一真相。
    // 之前这里只 append 事件、从不更新 status，于是 state.json 里所有里程碑
    // 永远是 pending，resume 无从知道哪些已完成（43/44 章的实验也因此
    // 从未真正测到"续跑"这件事）。
    this.markMilestone(stepId, 'done');
    return { ok: true, cached: false, code: 0 };
  }

  /**
   * 预算使用情况（12 §5.7）。
   *
   * 从事件日志累计：`usage` 事件的 tokens + 从 `start` 到现在的墙钟。
   * **不做 60/30/10 三分配额**——那需要完整的执行阶段划分，现在的 step()
   * 没有"修复/收尾"的概念，硬造配额只会得到假数字。
   */
  budgetUsage(): { tokens: number; minutes: number; budgetTokens: number; budgetMinutes: number } {
    const st = this.rd.readState();
    let tokens = 0;
    for (const ev of this.rd.readEvents()) {
      if (ev.kind === 'usage') {
        const m = /tokens=(\d+)/.exec(ev.note ?? '');
        if (m) tokens += Number(m[1]);
      }
    }
    const started = this.rd.readEvents().find(e => e.step_id === 'start')?.ts;
    const minutes = started ? (Date.now() - Date.parse(started)) / 60000 : 0;
    // **必须保留足够精度**：early 版本用 toFixed(1)，把 0.06 秒（0.001 分钟）舍成 0.0，
    // 于是 `0 >= 0.001` 为假 → 极短预算永远不会触发。实测发现的。
    return {
      tokens,
      minutes: +minutes.toFixed(4),
      budgetTokens: st.budget.tokens,
      budgetMinutes: st.budget.minutes,
    };
  }

  /**
   * 预算是否已耗尽（12 §5.7：任一触发即停）。null 表示还有余量。
   * 0 表示"不限"——任务卡里常写 0，不该被当成"立刻耗尽"。
   */
  private budgetExhausted(): 'tokens' | 'minutes' | null {
    const u = this.budgetUsage();
    if (u.budgetTokens > 0 && u.tokens >= u.budgetTokens) return 'tokens';
    if (u.budgetMinutes > 0 && u.minutes >= u.budgetMinutes) return 'minutes';
    return null;
  }

  /** 更新某个里程碑的状态并原子写回 state.json。失败不抛：状态写不进去比崩溃更轻。 */
  private markMilestone(stepId: string, status: 'done' | 'failed'): void {
    try {
      const st = this.rd.readState();
      const m = st.milestones.find(x => x.id === stepId);
      if (!m || m.status === status) return;
      // failed 不复活（与 TaskGraph.refresh 同一条规则）：已经是 failed 的就保持
      if (m.status === 'failed' && status === 'done') return;
      m.status = status;
      this.rd.writeStateAtomic({ ...st, updatedAt: new Date().toISOString() });
    } catch { /* 状态回写失败不能拖垮执行；事件日志里已有记录 */ }
  }

  /**
   * 止损（12 §5.6）：同类连续 3 次，或总失败超 5 次，即停。
   * 停止时写 STATE 并抛 StopError，由 CLI 映射成退出码 3。
   */
  private checkStop(justFailedClass: string): void {
    const evs = this.rd.readEvents().filter(e => e.kind === 'result' && e.failure_class);
    let streak = 0;
    for (let i = evs.length - 1; i >= 0; i--) {
      if (evs[i].failure_class === justFailedClass) streak++;
      else break;
    }
    const total = evs.length;
    if (streak >= this.stopPolicy.sameFailureStreak) {
      this.writeStopNote(justFailedClass, `同一失败类连续 ${streak} 次`);
      throw new StopError('SAME_FAILURE_STREAK', `同类失败连续 ${streak} 次，止损。`);
    }
    if (total >= this.stopPolicy.totalFailures) {
      this.writeStopNote(justFailedClass, `失败总数达到 ${total}`);
      throw new StopError('TOO_MANY_FAILURES', `失败总数 ${total} 达到上限，止损。`);
    }
  }

  private writeStopNote(fc: string, why: string): void {
    this.rd.append({ step_id: 'stop', kind: 'stop', failure_class: fc, note: why });
    try {
      const md = `# 已止损\n\n原因：${why}\n失败类：${fc}\n时间：${new Date().toISOString()}\n`;
      writeFileSync(join(this.rd.dir, 'STATE.md'), md);
    } catch { /* 写不了就算了，事件日志里已有 */ }
  }

  finish(): void {
    this.rd.releaseLock();
  }
}