// 会话：turn loop（02 §5）。状态机 IDLE→PLANNING→EXECUTING→VERIFYING→DONE/FAILED。
import { streamMessage, withRetry, type ModelConfig, type StreamEvent, type Usage, emptyUsage } from './model.ts';
import { dispatch, ToolError, toolsFor, type ToolContext } from './tools.ts';
import type { Message, TaskItem } from './types.ts';
import { ContentLedger } from './dedup.ts';
import { buildInjectionBlock } from './context.ts';
import type { Store } from './store.ts';

export interface SessionEvents {
  onText?: (t: string) => void;
  onThinking?: (t: string) => void;
  onToolStart?: (id: string, name: string, input: Record<string, unknown>) => void;
  onToolResult?: (id: string, name: string, output: string, ms: number) => void;
  onTasks?: (t: TaskItem[]) => void;
  onTurnStart?: (n: number) => void;
  onUsage?: (u: Usage) => void;
  onStatus?: (s: string) => void;
  /** 独立验证开始/结束（G4），让 UI 能显示"正在独立复核" */
  onVerifyStart?: () => void;
  onVerifyResult?: (r: { ok: boolean; reason: string }) => void;
}

/** 独立验证配置。不给就不验证（单 agent 轻量路径）。 */
export interface VerifyConfig {
  commands: Array<{ cmd: string; expect_exit: number }>;
  sandbox?: boolean;
}

export interface RunResult {
  ok: boolean;
  summary: string;
  turns: number;
  usage: Usage;
  wallMs: number;
  tasks: TaskItem[];
  toolCalls: Array<{ name: string; input: unknown; output: string; ms: number }>;
  /**
   * 本次会话声明采用过的 skill（56 章）。
   *
   * 为什么必须有这个字段：skill 是否被触发，此前完全不可观测——
   * 实测同一个修 bug 任务，有/无 skill 两臂的 tool_calls 一模一样，
   * 无法判断 skill 是否起作用。没有这个字段，"skill 能用"只能靠猜。
   */
  skillsUsed?: string[];
  /**
   * 独立验证结果（04 §7 G4）。只有配置了 verify 才有值。
   * 关键语义：agent 说"我做完了"（ok=true）与"独立验证通过"（verify.ok=true）是**两件事**，
   * 前者是自述，后者是证据。调用方决定以哪个为准。
   */
  verify?: {
    ok: boolean;
    reason: string;
    baselineSource: 'git' | 'worktree';
    /**
     * 绿构不构成"改对了"的证据。'blind' 表示这个门禁对本次改动是瞎的——
     * 此时 ok=true 只能说"测试通过了"，不能说"问题解决了"。
     */
    discrimination: { verdict: 'discriminating' | 'blind' | 'unknown'; reason: string };
  };
}

export function systemPrompt(hasGraph: boolean, skillSection = '', injectionBlock = ''): string {
  return `你是墨斗 Modou，一个命令行的编程 agent。

运行环境：Node ${process.versions.node}（原生 TS 类型剥离）、工作目录是仓库根、shell 命令默认在断网沙箱内执行。

检索：
${hasGraph
  ? `- 图谱已就绪，检索优先用 modou_query（定位）/ modou_node（定义）/ modou_callers（反查）/ modou_explore（概览）/ modou_impact（影响面）。
- modou_search 是文本兜底，禁止用它复核图查询结果（R2）。`
  : `- 本仓库未建图谱，用 file_read 读文件、file_search 做正则检索。`}

改动：
- 改动前先读到原文；file_edit 的 old_string 必须唯一命中。报错就重新取原文，不要猜。
- 只改必须改的行。不做顺手重构、不做"未来可能需要"的抽象、不写的没人调用的新函数。
- 每一行改动都要能解释为什么改。

验证：
- 跑测试优先用 test 工具：它自己推断运行器，并只返回"通过/失败计数 + 失败用例名 + 首行断言"，
  比用 shell 跑测试省一个数量级 token（实测 8046 → 175 字符）。
- 用退出码和用例结果判断，不要用"看起来对"判断。
- 只有 test 工具不适用（非标准运行器、需要构建步骤）时才退回 shell，并自己把输出压窄（如 | tail -20）。
- 若测试运行器本身跑不起来，先如实说明，再决定是用等价命令验证还是停下来问。

协作：
- 多步任务先用 task 列出清单，每完成一项立刻更新状态（右侧面板实时显示）。
- 不确定就问用户，不要默认用户想要什么。

完成后调用 finish，summary 用一两句说清改了什么、怎么验证的。${skillSection}${injectionBlock}`;
}

/**
 * 生成 skill 段。放在系统提示**末尾**：skill 是按会话装的，
 * 放前面会破坏稳定前缀、打掉 prompt cache（06 §3.6）。
 */
export interface SkillSectionOptions {
  /**
   * 强指示（`--skill-strict`）：要求模型匹配时必须先声明。
   *
   * 默认弱（建议式）。**这个默认值是实测出来的，不是拍脑袋**（59 章）：
   *   弱 20% 触发 vs 强 100% 触发（n=10/组，+80pp）；
   *   但强指示的 token 中位 2889→5054（+75%），而任务成功率两档都是 6/6。
   * 触发率提升没有转化为成功率提升 —— 简单任务本来就能做对。
   * 所以默认保持省 token 的弱指示，需要高遵循度的场景显式开 --skill-strict。
   */
  strict?: boolean;
}

export function buildSkillSection(
  skeleton: string, bodies: Map<string, string>, opts: SkillSectionOptions = {},
): string {
  if (!skeleton && bodies.size === 0) return '';
  const parts: string[] = ['', '', '# 可用方法论（skill）', ''];
  if (skeleton) {
    parts.push(opts.strict
      ? '以下 skill 有专门的方法论。**只要当前任务匹配某个 skill 的 description，'
        + '你必须先调用 skill_use 声明采用它，再开始干活。**不匹配则不要调用。'
      : '以下 skill 有专门的方法论。判断当前任务是否匹配它的 description；匹配就按它做。');
    parts.push('');
    // 外层容器按 spec：<available_skills>...</available_skills>
    parts.push('<available_skills>');
    parts.push(skeleton);
    parts.push('</available_skills>');
  }
  for (const [name, body] of bodies) {
    parts.push('', `## skill: ${name}`, '', body.trim());
  }
  return parts.join('\n');
}

/**
 * 要不要为这次截断发起续写（64 章）。
 *
 * 三个条件缺一不可，每一条都是实测出来的（不是想当然）：
 *
 *   1. `stopReason === 'max_tokens'` —— 别的停止原因不需要续
 *   2. **没有 tool_use** —— tool_use 的 input 是 JSON，被截断后是残的，
 *      拼接多轮会得到 `paths[1] must be string, received undefined`。
 *      **注意判据不能写成"全是 text"**：这个模型每次回复都带 `thinking` 块，
 *      那样写会让续写永远不触发（实测踩过）。
 *   3. **有真正的文本** —— 模型会先吐 thinking。max_tokens 很小时
 *      （实测 300）预算全被 thinking 吃掉，text 是空串，续写只是白烧 token。
 */
export function shouldContinue(
  stopReason: string,
  content: Array<Record<string, unknown>>,
  continues: number,
  maxContinues: number,
): boolean {
  if (stopReason !== 'max_tokens') return false;
  if (continues >= maxContinues) return false;
  if (content.some((b: any) => b.type === 'tool_use')) return false;
  return content.some((b: any) => b.type === 'text' && String(b.text ?? '').trim().length > 0);
}

/**
 * 原地打转检测（66 章）。**当前没有接入主循环，因为它判别力不足。**
 *
 * 保留这个函数是因为它的**失败本身是有价值的证据**：见 docs/66。
 * 任何人想再试这条路，先看文档里的混淆数据。
 *
 * 实测数据：37 次运行的证据包里，**所有打满 40 轮的都失败**，
 * 而成功的运行最大只用 28 轮。也就是说轮次不是不够用，是跑偏后耗光的。
 *
 * 跑偏的可观测信号：**反复读同一批文件、零写入**。
 * 失败样本里的重复读次数：16、14、12、10、10、7、7……
 * 成功样本里通常 0–2。
 *
 * 判据（基于实测分布，不是拍脑袋）：
 *   · 最近 WINDOW 次工具调用里，file_read/modou_read 的**去重后文件数 ≤ 2**，
 *   · 且**没有任何 file_write/file_edit**，
 *   · 且窗口已满。
 * 满足即判定打转——继续跑只会烧 token。
 */
export const SPIN_WINDOW = 12;

export function isSpinning(
  calls: Array<{ name: string; input?: unknown }>,
  window = SPIN_WINDOW,
): boolean {
  if (calls.length < window) return false;
  const recent = calls.slice(-window);

  // 任何写入都说明有进展——打转的本质是"只观测不产出"
  if (recent.some(c => c.name === 'file_write' || c.name === 'file_edit')) return false;
  // 同样，跑过验收/改了任务清单/交付过，说明在推进
  if (recent.some(c => c.name === 'test' || c.name === 'task' || c.name === 'finish')) return false;

  // 窗口里"探查类"调用（读文件 + shell 探测）的占比
  //
  // **必须把 shell 算进来**（66 章实测修正）：
  // 真实失败轨迹的最后 12 次是 **12 个 shell**（`grep src/tools.ts`、
  // `cat .modou/runs/xxx.json`、`node src/cli.ts --help`）——零读取零写入。
  // 只看 file_read 的版本完全抓不住这种形态，实测漏报。
  const INSPECT = new Set(['file_read', 'modou_read', 'modou_search', 'modou_explore',
    'modou_query', 'modou_node', 'modou_callers', 'modou_impact', 'modou_trace', 'shell']);
  const inspect = recent.filter(c => INSPECT.has(c.name)).length;
  if (inspect < window * 0.75) return false;   // 有实质进展（test/task/finish/skill_use）

  // **判据是"零产出"，不是"目标少"**（66 章二次修正）。
  //
  // 实测教训：第一版要求"只碰 ≤2 个文件"，但真实失败轨迹每次探查**不同**的
  // 文件/命令（目标数 10–12），判据不成立 → 漏报。
  //
  // 真正可靠的是：连续 window 次调用里**一个字节都没写**。
  // 健康运行里 test/task/finish 会打断这个序列；打转时它们完全不出现。
  // 再叠加"探查占比 ≥75%"排除"只是在跑一堆命令"的合法情况。
  return true;
}

export class Session {
  private messages: Message[] = [];
  private toolLog: RunResult['toolCalls'] = [];
  private usage: Usage = emptyUsage();
  private turns = 0;
  private finished: { summary: string } | null = null;
  private cfg: ModelConfig;
  private ctx: ToolContext;
  private ev: SessionEvents;
  private model?: string;
  private verifyCfg?: VerifyConfig;
  private skillSection = '';
  private store?: Store;
  private sessionId = `s-${Date.now().toString(36)}`;
  private turnNo = 0;
  /** 本次 run 的用户目标原文，用于注入块（12 §5.4）。 */
  private currentGoal = '';

  constructor(cfg: ModelConfig, ctx: ToolContext, ev: SessionEvents, model?: string,
              verifyCfg?: VerifyConfig, skillSection = '', store?: Store) {
    this.cfg = cfg;
    this.ctx = ctx;
    this.ev = ev;
    this.model = model;
    this.verifyCfg = verifyCfg;
    this.skillSection = skillSection;
    // 账本由 session 拥有：它是"一次会话内同一内容只发一次"的载体（03 §7）。
    // 调用方不必记得接它——忘记接就等于静默关掉了治理。
    if (!this.ctx.ledger) {
      const l = new ContentLedger();
      // 有 store 时把 coverage_gap 落库（03 §8.3），否则只留内存快照。
      if (store) {
        const s = store;
        (l as any).coverageGap = (gap: { tool?: string; unresolved: number; dynamicHops: number }) => {
          s.recordCoverageGap({ tool: gap.tool ?? 'unknown', unresolved: gap.unresolved, dynamicHops: gap.dynamicHops, at: Date.now() });
        };
      }
      this.ctx.ledger = l;
    }
    this.store = store;
  }

  getTasks(): TaskItem[] { return this.ctx.tasks; }

  /** 残余上下文治理与反模式的实测记账（03 §7 度量项）。 */
  ledgerStats() {
    const l = this.ctx.ledger as ContentLedger | undefined;
    return l?.snapshot?.() ?? { savedChars: 0, sentFragments: 0, repeats: 0, antiPatterns: {}, coverageGaps: {} };
  }
  getUsage(): Usage { return this.usage; }

  /**
   * 每轮重建的注入块（12 §5.4）。
   *
   * 为什么每轮重建而不是算一次：目标是"压缩器删什么都无所谓"，
   * 而 state 可能在轮次之间变化（里程碑状态、facts 补充）。
   * 重建的成本是几百字符的字符串拼接，可以忽略。
   *
   * 普通交互式会话没有 RunState —— 那就从 ctx 派生一个最小 state：
   * 用户这次输入就是 goal，task 清单转成里程碑。没有就返回空串，不硬造内容。
   */
  /**
   * 输出耗尽后的可操作诊断（64 章）。
   *
   * 只报"达到 max_tokens 上限"没有用——用户不知道该调大还是该拆任务。
   * Aider 也是这么做的（show_exhausted_error 里分别判断
   * "possibly exceeded output limit" 与 "possibly exhausted context window"）。
   */
  private exhaustedMessage(): string {
    const outTok = this.usage.output;
    const limit = this.cfg.maxTokens;
    const attempts = 1 + 3;   // 首轮 + 最多 3 次续写
    return [
      `输出耗尽：单次上限 ${limit} token，已生成 ${outTok} token（含 ${attempts} 次续写尝试）`,
      `下一步（按代价排序）：`,
      `  1. 把任务拆成更小的里程碑——单步产出应小于 ${limit} token，`
        + `例如"先只写 HTML 骨架，再单独写 CSS"`,
      `  2. 调大上限：MODOU_MAX_TOKENS=${Math.min(limit * 4, 65536)}（注意有些模型有硬上限）`,
      `  3. 若模型不支持 assistant prefill，续写只能"重说一遍"而非"接着写"，`
        + `效果有限——此时优先用方案 1`,
    ].join('\n');
  }

  /**
   * 原地打转时的诊断（66 章）。
   *
   * 实测数据支撑：37 次运行里打满 40 轮的**全部失败**，成功的最多 28 轮。
   * 失败样本的重复读次数是 10–16，成功样本通常 0–2。
   * 所以"还在读同样的文件、一个字节都没写"是最可靠的跑偏信号。
   */
  /**
   * 模型没调 finish 就结束时的诊断（66 章）。
   *
   * 这个分支以前判 ok=true，等于把"放弃"报成"完成"——用户以为做完了。
   */
  private noFinishMessage(): string {
    const writes = this.toolLog.filter(c => c.name === 'file_write' || c.name === 'file_edit').length;
    const tests = this.toolLog.filter(c => c.name === 'test').length;
    const files = [...new Set(this.toolLog
      .filter(c => c.name === 'file_read' || c.name === 'modou_read')
      .map(c => String((c.input as any)?.file ?? (c.input as any)?.path ?? ''))
      .filter(Boolean))];
    return [
      '模型没有交付就结束了（未调用 finish），任务未完成',
      `  读了 ${files.length} 个文件${files.length ? '：' + files.slice(0, 3).join(', ') : ''}`,
      `  写了 ${writes} 次文件，跑了 ${tests} 次测试`,
      writes === 0
        ? '  **一次都没写文件**——它大概率卡在"要不要动手"上，不是做完了'
        : '  有写入但没交付——可能被某个验收挡住了',
      '下一步（按代价排序）：',
      writes === 0
        ? '  1. 把任务收敛到一个具体文件 + 一个具体改动，例如"把 site/index.html 的 h1 改成 X"'
        : '  1. 先看验收为什么挡住——跑 `node --test <验收命令>` 看具体红在哪',
      '  2. 若测试本身是红的（继承自上一个任务），先说清"忽略既有失败，只做 X"',
    ].join('\n');
  }

  private roundLimitMessage(): string {
    const recent = this.toolLog.slice(-SPIN_WINDOW);
    const files = [...new Set(recent
      .filter(c => c.name === 'file_read' || c.name === 'modou_read')
      .map(c => String((c.input as any)?.file ?? (c.input as any)?.path ?? ''))
      .filter(Boolean))];
    const writes = this.toolLog.filter(c => c.name === 'file_write' || c.name === 'file_edit').length;
    return [
      '轮次已耗尽（40 轮是硬上限）',
      `  近 ${recent.length} 次调用里反复读 ${files.length} 个文件：${files.slice(0, 3).join(', ')}`,
      `  整个会话只写过 ${writes} 次文件`,
      '实测：37 次历史运行里，打满 40 轮的**全部失败**，成功的最多用 28 轮。',
      '所以不是"轮次不够"，是任务目标不够收敛。下一步（按代价排序）：',
      '  1. 把任务说得更具体——明确"改哪个文件、改到什么程度"，'
        + '不要只说"重新设计"这类开放目标',
      '  2. 明确告诉它不要读什么——例如"不要读 src/ 源码，只改 site/"',
      '  3. 拆成更小的里程碑，每步只碰一个文件',
    ].join('\n');
  }

  private buildInjection(): string {
    // 实验开关（42 §4.1）：关掉注入块，用于区分「注入块」与「runGate」各自的贡献。
    // 只在显式设置时生效，不影响默认行为。
    if (process.env.MODOU_EXPERIMENT_NO_INJECTION === '1') return '';
    // TaskItem 的状态是 pending/in_progress/completed；RunState 用 pending/done/failed。
    // 没有 failed 这一档——任务清单不记录失败，失败由止损逻辑处理。
    const milestones = this.ctx.tasks.map(t => ({
      id: t.id,
      accept: [] as string[],
      status: (t.status === 'completed' ? 'done' : 'pending') as 'pending' | 'done' | 'failed',
    }));
    const hasGoal = this.currentGoal || milestones.some(m => m.status !== 'done');
    if (!hasGoal) return '';
    const state = {
      runId: 'session',
      goal: this.currentGoal,
      milestones,
      epoch: 1,
      currentRef: null,
      budget: { tokens: 0, minutes: 0 },
      updatedAt: new Date().toISOString(),
      facts: this.ctx.facts,
    };
    try {
      // 注入块放在 system 末尾（与 skill 同理：放前面会破坏稳定前缀、打掉 cache）
      return '\n\n' + buildInjectionBlock(state).text;
    } catch {
      // 注入块构造失败不能拖垮主循环——它只是增强，不是必要条件。
      // 但也不能静默：说清楚，否则"为什么这次没注入"无从诊断。
      process.stderr.write('[context] 注入块构造失败，本轮不带注入（目标/约束可能被压缩掉）\n');
      return '';
    }
  }

  /** 单次用户输入 → 完整 agent 循环直到 finish 或无 tool_use。 */
  async run(userInput: string, maxTurns = 40, signal?: AbortSignal): Promise<RunResult> {
    const t0 = performance.now();
    // **必须重置 finished**：它是实例状态，一次 run 里调了 finish 就置位，
    // 第二次 run 会立刻返回上一轮的结果。多轮会话（同一进程连续推进多个步骤）
    // 因此完全失效——实测表现为"第二步什么都没干就说完成了"。
    this.finished = null;
    this.currentGoal = userInput;
    this.messages.push({ role: 'user', content: userInput });
    this.ev.onStatus?.('PLANNING');

    while (this.turns < maxTurns) {
      if (signal?.aborted) return this.result(false, '用户中断', t0);
      this.turns++;
      this.turnNo = this.turns;
      this.ev.onTurnStart?.(this.turns);
      this.ev.onStatus?.('EXECUTING');

      // 每轮重建注入块（12 §5.4）：目标/约束/接口/坑不进会被压缩的历史，
      // 而是从 state 派生一段 ≤300 token 的文本注入到 system 末尾。
      // 这样压缩器删什么都无所谓——它删不到 system prompt。
      const sys = systemPrompt(!!this.ctx.graph, this.skillSection, this.buildInjection());
      const callOnce = (msgs: Message[]) => withRetry(() => streamMessage(
        this.cfg,
        { system: sys, messages: msgs, tools: toolsFor(this.ctx), model: this.model },
        (e: StreamEvent) => {
          if (e.type === 'text') this.ev.onText?.(e.text);
          else if (e.type === 'thinking') this.ev.onThinking?.(e.text);
        },
        signal,
      ));

      let res = await callOnce(this.messages);

      // ── 输出被截断时自动续写（64 章，做法取自 Aider 的 FinishReasonLength）──
      //
      // 现象：写大文件（整个官网 HTML 之类）时单次 max_tokens 装不下，
      // 我们原来**直接判失败**（"达到 max_tokens 上限"），任务白跑。
      //
      // Aider 的做法（一手源码 aider/coders/base_coder.py:1492）：
      //   撞上限 → 把已生成内容回贴为 assistant 消息 → 再请求一次接着写；
      //   模型不支持 prefill 时退化为"报 exhausted 并给诊断"。
      //
      // **本机实测网关不支持 prefill**（HTTP 400：
      //   "Model 'deepseek-...' has no declared support for assistant prefill"），
      // 所以这里走第二个分支：把已生成内容作为**完整的 assistant 消息**放进历史，
      // 再追加一条 user 消息要求继续。这与 prefill 不同（模型可能重写而不是续写），
      // 但它不依赖特殊能力，任何模型都能用。
      // 若后续换到支持 prefill 的模型，可以只保留 prefill 分支（更省 token）。
      let continues = 0;
      const MAX_CONTINUES = 3;
      // **只对纯文本续写**（64 章实测边界）。
      //
      // 原因：tool_use 的 input 是 JSON。被 max_tokens 切断后 JSON 是残的，
      // 拼接多轮的结果 `paths[1] must be string, received undefined` ——
      // 工具调用直接炸。文本没有这个问题，拼起来就是完整内容。
      //
      // 所以：有 tool_use 的截断不续写，直接走诊断（让用户拆任务）。
      // 这与 Aider 一致——Aider 的续写也只针对 write 出来的文件内容（文本），
      // 编辑用的是另一套 search/replace 格式。
      while (shouldContinue(res.stopReason, res.content, continues, MAX_CONTINUES)) {
        continues++;
        const partial = res.content
          .filter((b: any) => b.type === 'text')
          .map((b: any) => String(b.text ?? ''))
          .join('');
        this.ev.onStatus?.('EXECUTING');
        this.ev.onText?.(`\n\n[输出达上限，续写第 ${continues}/${MAX_CONTINUES} 次…]\n`);
        const contMsgs: Message[] = [
          ...this.messages,
          // 已生成的部分作为 assistant 发言（不标 prefix：本机网关不支持）
          { role: 'assistant', content: [{ type: 'text', text: partial }] },
          { role: 'user', content: [{
            type: 'text',
            text: '你的上一条输出因长度限制被截断。请**从中断处继续**，不要重复已经写过的内容，'
              + '不要重新开头，直接接着写剩下的部分。',
          }] },
        ];
        const more = await callOnce(contMsgs);
        this.usage.input += more.usage.input;
        this.usage.output += more.usage.output;
        this.usage.cacheRead += more.usage.cacheRead;
        this.usage.cacheCreate += more.usage.cacheCreate;
        this.ev.onUsage?.(this.usage);
        // 合并：内容拼接，stopReason 取最后一次
        res = {
          ...more,
          content: [...res.content, ...more.content],
        };
      }

      this.usage.input += res.usage.input;
      this.usage.output += res.usage.output;
      this.usage.cacheRead += res.usage.cacheRead;
      this.usage.cacheCreate += res.usage.cacheCreate;
      this.ev.onUsage?.(this.usage);
      this.store?.recordTurn({
        sessionId: this.sessionId, turn: this.turnNo, model: this.model,
        inputTokens: this.usage.input, outputTokens: this.usage.output,
      });

      this.messages.push({ role: 'assistant', content: res.content });
      const uses = res.content.filter((b: any) => b.type === 'tool_use');

      if (!uses.length) {
        if (res.stopReason === 'max_tokens') return this.result(false, this.exhaustedMessage(), t0);
        // **"没调工具"不等于"做完了"**（66 章实测）。
        //
        // 真实案例：让它重设计官网，它读了 26 次文件、跑了 5 次测试（都红），
        // 然后直接吐一段话结束，没调 finish。原来判 ok=true ——
        // 用户看到"完成"，实际一个字都没改。
        //
        // 判据改成：本会话调过 finish 才算成功。finish 是模型显式声明
        // "我交付了"的唯一信号；没有它就是没交付。
        // TS 在这里把 this.finished 窄化成 never（赋值点在后面的循环里），
        // 只能显式断言。运行期它就是 216 行声明的那个联合类型。
        const delivered = this.finished as { summary: string } | null;
        if (delivered) return this.result(true, delivered.summary, t0);
        return this.result(false, this.noFinishMessage(), t0);
      }

      const results: Array<Record<string, unknown>> = [];
      for (const use of uses as any[]) {
        const input = (use.input ?? {}) as Record<string, unknown>;
        this.ev.onToolStart?.(use.id, use.name, input);
        const start = performance.now();
        let output: string;
        try {
          output = await dispatch(use.name, input, this.ctx);
        } catch (e) {
          output = e instanceof ToolError
            ? `ERROR(${e.kind}): ${e.message}`
            : `ERROR(FATAL): ${(e as Error).message}`;
        }
        const ms = Math.round(performance.now() - start);
        this.toolLog.push({ name: use.name, input, output, ms });
        this.store?.recordToolCall({
          sessionId: this.sessionId, turn: this.turnNo, name: use.name,
          ok: !output.startsWith('ERROR'), ms, outChars: output.length, at: Date.now(),
        });
        this.ev.onToolResult?.(use.id, use.name, output, ms);
        results.push({ type: 'tool_result', tool_use_id: use.id, content: output });
        // skill 触发落库（58 章）。与 recordToolCall 分开：那条记的是"调了什么工具"，
        // 这条记的是"采用了什么方法论"，stats 要按 skill 名聚合。
        // 同一 skill 在一轮里只记一次（ctx.skillsUsed 去重，见 dispatch 的 skill_use 分支）。
        if (use.name === 'skill_use') {
          this.store?.recordSkillUse(this.sessionId, String(input.name ?? 'unknown'));
        }
        if (use.name === 'finish') this.finished = { summary: String(input.summary ?? '') };
      }
      this.messages.push({ role: 'user', content: results });

      if (this.finished) {
        // G4：agent 自述完成 ≠ 独立验证通过。验证必须在 finish 之后跑，
        // 否则等于让写者给自己的结果签字（02 §1.6）。
        const verify = await this.runVerify();
        this.ev.onStatus?.(verify && !verify.ok ? 'FAILED' : 'DONE');
        const r = this.result(true, this.finished.summary, t0);
        if (verify) r.verify = verify;
        // ok 反映"交付是否可信"：有验证就看验证，没验证才退回自述。
        r.ok = verify ? verify.ok : true;
        return r;
      }
      if (res.stopReason === 'max_tokens') return this.result(false, this.exhaustedMessage(), t0);

      // **刻意不做"原地打转自动止损"**（66 章，撤回）。
      //
      // 试过一版：判据="最近 12 次调用零写入且探查占比 ≥75%"。
      // 拿 14 条历史轨迹验证：失败(≥25 轮) 抓住 1/6，同时成功运行误报 1/8。
      //
      // 看数据就明白为什么不行——成功与失败在这两个指标上大量重叠：
      //   成功  写=0 探查比=1.00  ← 纯调查任务，本来就不写文件
      //   失败  写=11 探查比=0.74 ← 在真的写，只是没写完/被验收挡住
      // 没有阈值能同时不误伤前一种、又抓住后一种。
      //
      // 硬上会引入 1/8 的正常任务被误杀——那比"多烧 token"更糟。
      // 改用在轮次耗尽时给可操作诊断（见下方 spinningMessage），
      // 至少让用户知道下一步该改什么。
    }
    this.ev.onStatus?.('FAILED');
    return this.result(false, `超过最大轮次 ${maxTurns}（已调用 ${this.toolLog.length} 次工具）。`
      + this.roundLimitMessage(), t0);
  }

  /**
   * 独立验证（04 §7 G4）。只看退出码、用例计数、篡改与 flaky，不看 agent 自述。
   * 无配置时返回 undefined —— 单 agent 轻量路径不强制验证，但也就不提供"可信"结论。
   */
  private async runVerify(): Promise<RunResult['verify'] | undefined> {
    if (!this.verifyCfg?.commands.length) return undefined;
    this.ev.onVerifyStart?.();
    this.ev.onStatus?.('VERIFYING');
    try {
      const { runGate, captureBaseline, listGuardedFiles, materializeHead } = await import('./verify.ts');
      const guarded = listGuardedFiles(this.ctx.root);
      const baseline = captureBaseline(this.ctx.root, guarded);
      // 判别力对照：把 git HEAD（agent 动手前的状态）检出到临时目录。
      // 拿不到就传 undefined —— runGate 会返回 'unknown'，不假装知道。
      const pristine = materializeHead(this.ctx.root);
      let rep;
      try {
        rep = runGate(this.ctx.root, this.verifyCfg.commands, baseline, {
          sandbox: this.verifyCfg.sandbox, pristineRoot: pristine ?? undefined,
          // 修复后的代码就在 ctx.root，用它采覆盖率回答"该补哪条断言"
          coverageRoot: this.ctx.root,
        });
      } finally {
        if (pristine) (await import('./verify.ts')).discardPristine(pristine);
      }
      const failed = rep.gates.filter(g => !g.ok);
      const reason = rep.ok
        ? rep.gates.map(g => `${g.cmd}: ${g.reason}`).join('；')
        : failed.map(g => `${g.cmd}: ${g.reason}`).join('；');
      // 判别力必须进结果：否则调用方只看到 ok=true，无从知道"绿是不是证据"
      const out = { ok: rep.ok, reason, baselineSource: rep.baselineSource, discrimination: rep.discrimination };
      this.ev.onVerifyResult?.({ ok: out.ok, reason: out.reason });
      return out;
    } catch (e) {
      // 验证器自己崩了不能当成"通过"——那是把故障当绿灯。
      const out = {
        ok: false, reason: `验证器异常：${(e as Error).message}`, baselineSource: 'worktree' as const,
        discrimination: { verdict: 'unknown' as const, reason: '验证器异常，无法判定判别力' },
      };
      this.ev.onVerifyResult?.({ ok: false, reason: out.reason });
      return out;
    }
  }

  private result(ok: boolean, summary: string, t0: number): RunResult {
    return {
      ok, summary, turns: this.turns, usage: this.usage,
      wallMs: Math.round(performance.now() - t0),
      // 真相源是 ctx.tasks：task 工具写的是它。读 this.tasks 会永远拿到空数组
      // （实测证据包里 tasks=0/0，而右栏明明显示 3/3）。
      tasks: this.ctx.tasks, toolCalls: this.toolLog,
      skillsUsed: this.ctx.skillsUsed,
    };
  }
}