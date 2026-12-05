// 工具层（02 §6 / 03 §6.1）。对模型暴露 8 个检索工具 + 编辑/执行/任务类。
// ACI 规则：schema additionalProperties:false；输出硬顶；错误三分（USER/ENV/FATAL）且含下一步。
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { ToolDef, TaskItem } from './types.ts';
import type { GraphService } from './graph.ts';
import { classifyCommand, classifyPath, type ApprovalGate } from './approval.ts';
import { parseTestCounts as parseTestCountsCore } from './verify.ts';

/** 薄封装：让 summarizeTestOutput 与 verify 用同一套解析（单一实现，避免两份正则漂移）。 */
function parseTestCountsLazy(raw: string): { pass: number; fail: number; skip: number } | null {
  return parseTestCountsCore(raw);
}

export class ToolError extends Error {
  kind: 'USER' | 'ENV' | 'FATAL';
  constructor(message: string, kind: 'USER' | 'ENV' | 'FATAL') { super(message); this.kind = kind; }
}

export interface ToolContext {
  root: string;
  graph?: GraphService;
  readOnly: boolean;
  tasks: TaskItem[];
  onTasks: (t: TaskItem[]) => void;
  onFileChanged?: (path: string) => void;
  allowShell: boolean;
  sandbox: boolean;
  /** R2/R5：本次会话的去重账本与反模式计数（见 dedup.ts）。缺省时不做治理。 */
  ledger?: Ledger;
  /**
   * 本次会话必须跨压缩保住的事实（12 §5.4）：约束/接口/坑。
   * 目标由 Session 自己从用户输入取，不在这里重复。
   * 缺省时注入块只含目标与任务清单。
   */
  facts?: Array<{ id: string; kind: 'goal' | 'constraint' | 'interface' | 'pitfall'; text: string }>;
  /** 本会话是否已经成功用过图工具（R2 判定"复核"的前提）。 */
  graphUsed?: boolean;
  /**
   * 组织层的写入守卫（04 §5/§12）。有它时每次写文件都必须先过租约与写域检查；
   * 没有它（单 agent 模式）则放行——组织是可选能力，不是默认前提。
   */
  orgGuard?: { taskId: string; owner: string; assertWritable(path: string): void };
  /**
   * 授权门（12 §5.8）。给了就按能力判定；没给（单 agent 交互）则只靠沙箱。
   * 长任务必须给——否则 R17（shell 绕过）敞着。
   */
  approval?: ApprovalGate;
  /**
   * 本次会话声明采用过的 skill（56 章）。由 skill_use 工具写入，
   * 供证据包落盘——"skill 是否触发"必须可复核，不能靠猜。
   */
  skillsUsed?: string[];
  /**
   * 已激活 skill 的预授权工具名（57 章）。由 CLI 从 planLoad 的 bodies 里汇总。
   * 语义是**放宽**（官方 spec: pre-approved to run），不是收窄。
   * 缺省 = 没有任何预授权，行为与 56 章之前一致。
   */
  preApproved?: Set<string>;
  /**
   * skill 目录的合法根（60 章）。shell 越界检查会豁免这些路径。
   *
   * 为什么必须单独一个字段而不是直接放行包根：官方 spec 要求 skill 的
   * `location` 给绝对路径，而 skill 在**包内**、工作目录是**用户仓库**，
   * 两者天然不同。不放行，模型按 location 读正文会被 49 章的越界检查拦住。
   * 放行整个包根又等于重新打开 49 章堵的洞。所以只放行 skill 目录。
   */
  skillsRoots?: string[];
}

/**
 * 内容寻址账本的最小接口。实现见 dedup.ts。
 * 注意 dedupe 收的是"这一次要发给模型的源码片段"（path → 带行号文本），
 * 返回同构结构，重复片段被换成引用占位。
 */
export interface Ledger {
  dedupe(source: Record<string, string>): Record<string, string>;
  /** 反模式计数（R2：图查完又去 grep 复核）。 */
  antiPattern(kind: string): void;
  /** coverage_gap 事件落库（03 §8.3）。缺省则只提示、不记录。 */
  coverageGap?(gap: { tool?: string; unresolved: number; dynamicHops: number }): void;
}

const SCHEMA = (props: Record<string, unknown>, required: string[]): Record<string, unknown> => ({
  type: 'object', properties: props, required, additionalProperties: false,
});

const GRAPH_TOOLS: ToolDef[] = [
  { name: 'modou_query', description: '按符号名/片段检索，返回 file:line + 签名（不含源码）。定位首选。', input_schema: SCHEMA({ symbol: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, ['symbol']) },
  { name: 'modou_node', description: '取单个符号的定义片段（与 Read 同格式）+ 调用者计数。', input_schema: SCHEMA({ symbol: { type: 'string', description: '符号名或 id，或 file:line' } }, ['symbol']) },
  { name: 'modou_callers', description: '反查调用者。改签名/删符号前必用。', input_schema: SCHEMA({ symbol: { type: 'string' }, depth: { type: 'integer', minimum: 1, maximum: 3 } }, ['symbol']) },
  { name: 'modou_explore', description: '概览某主题的结构（文件分组 + 符号 + 行号），不给源码。定位用 query/node。', input_schema: SCHEMA({ query: { type: 'string' } }, ['query']) },
  { name: 'modou_impact', description: '反向依赖、受影响文件、候选测试。改前评估与测试选择。', input_schema: SCHEMA({ symbol: { type: 'string' }, depth: { type: 'integer', minimum: 1, maximum: 5 } }, ['symbol']) },
  { name: 'modou_trace', description: 'X 如何到达 Y：只给路径与边类型。', input_schema: SCHEMA({ from: { type: 'string' }, to: { type: 'string' } }, ['from', 'to']) },
  { name: 'modou_read', description: '读取文件行区间，与 Read 完全同格式（n\\tline）。', input_schema: SCHEMA({ file: { type: 'string' }, start: { type: 'integer' }, end: { type: 'integer' } }, ['file']) },
  { name: 'modou_search', description: '正则文本兜底（git grep）。禁止用于复核图查询结果。', input_schema: SCHEMA({ pattern: { type: 'string' }, glob: { type: 'string' } }, ['pattern']) },
];

export const TOOLS: ToolDef[] = [
  ...GRAPH_TOOLS,
  { name: 'file_edit', description: '精确替换：old_string 必须在文件中唯一命中，否则报错。不猜。', input_schema: SCHEMA({ path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, ['path', 'old_string', 'new_string']) },
  { name: 'file_write', description: '新建或整写文件。', input_schema: SCHEMA({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']) },
  { name: 'shell', description: '执行非测试类命令（默认沙箱、断网、白名单）。输出截断尾部 4000 字符。**跑测试请用 test 工具**。', input_schema: SCHEMA({ command: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1000, maximum: 600000 } }, ['command']) },
  { name: 'test', description: '跑测试：自动推断运行器，只返回通过/失败计数 + 失败用例名 + 首行断言（实测比 shell 省一个数量级 token）。有失败用例时传 path 只跑那个文件，更快且避开全量配置问题。', input_schema: SCHEMA({ path: { type: 'string', description: '测试文件/目录/glob，可选；不传则按 package.json 与测试目录约定' }, timeout_ms: { type: 'integer', minimum: 1000, maximum: 600000 } }, []) },
  { name: 'task', description: '维护任务清单（右栏显示）。每次传完整列表。状态：pending/in_progress/completed。', input_schema: SCHEMA({
    tasks: { type: 'array', items: { type: 'object', properties: { subject: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] }, activeForm: { type: 'string' } }, required: ['subject', 'status'], additionalProperties: false } },
  }, ['tasks']) },
  // skill 使用声明（56 章）。存在的唯一理由：**让"是否触发"可观测**。
  //
  // 没有它的时候，skill 是否起作用完全无从判断：实测同一个修 bug 任务，
  // 有 skill 和无 skill 两条臂都做对了，证据包里 tool_calls 一模一样——
  // 无法回答"skill 到底有没有被用上"。这与 26 章第三档的要求冲突：
  // 说"能用"必须有可复核证据。
  //
  // 这个工具不改文件、不执行命令，只是让模型显式声明它采用了哪个方法论。
  // 宁可不声明，也不假装——description 里写清了。
  { name: 'skill_use', description: '当你决定采用某个 skill 的方法论时调用，声明用了哪个。不改任何东西，只为留痕（事后可复核 traction）。任务不匹配任何 skill 时不要调用。', input_schema: SCHEMA({ name: { type: 'string' }, why: { type: 'string', description: '这一步为什么匹配该 skill 的 description' } }, ['name']) },
  { name: 'finish', description: '完成任务时调用，交付最终答复与自测证据。', input_schema: SCHEMA({ summary: { type: 'string' }, test_command: { type: 'string' }, test_exit: { type: 'integer' } }, ['summary']) },
];

/**
 * 工具面按真实能力裁剪：没有图谱就绝不暴露图工具。
 * 依据：M1 实测中无索引时暴露 8 个图工具，模型每次调用都拿到 FATAL，
 * 花了 3 个额外轮次才自己推断"modou 工具坏了"——说谎的工具面比缺失的工具面更贵。
 */
/**
 * 生效中被激活 skill 的预授权工具名（57 章）。
 *
 * 语义严格按官方 spec（spec/skill-authoring.md）：
 *   `allowed-tools` = "A list of tools that are **pre-approved to run**"
 * 也就是**放宽**，不是**收窄**。两条硬规则：
 *
 *   1. **只能放宽，不能收窄。** 某个 skill 声明只预授权 file_read，
 *      不代表它能让 agent 失去 shell——那会让"装一个 skill"变成提权/降权操作。
 *   2. **只有被激活（正文装载）的 skill 才算数。** 否则任何放进目录的
 *      SKILL.md 都能悄悄改工具面，而用户根本没让它生效。
 *
 * 副作用范围：只有两个消费点——shell 白名单豁免（与 `--approve` 同语义）、
 * 受保护路径写（与 `--approve path` 同语义）。**不会**让 skill 拿到
 * 被 planOnly / 无图 裁掉的工具。
 */
export function preApprovedTools(activeToolSets: Array<string[] | undefined>): Set<string> {
  const out = new Set<string>();
  for (const s of activeToolSets) for (const t of s ?? []) out.add(t);
  return out;
}

export function toolsFor(ctx: Pick<ToolContext, 'graph' | 'readOnly'>): ToolDef[] {
  if (ctx.graph) return TOOLS;
  // 无图：去掉全部 modou_* 图工具，换成 file_read / file_search。
  // 名字必须唯一——M1 实测里重复的工具名会让网关直接 400 "Tool names must be unique"。
  const nonGraph = TOOLS.filter(t => !t.name.startsWith('modou_'));
  return [
    { name: 'file_read', description: '读取文件行区间，输出 n\\tline 格式。', input_schema: SCHEMA({ path: { type: 'string' }, start: { type: 'integer' }, end: { type: 'integer' } }, ['path']) },
    { name: 'file_search', description: '正则文本检索（git grep，非 git 目录自动回退到 grep -r）。', input_schema: SCHEMA({ pattern: { type: 'string' }, glob: { type: 'string' } }, ['pattern']) },
    ...nonGraph,
  ];
}

// 只读的常用探查命令一并放行：白名单的作用是挡住脚本执行与任意二进制，
// 不是让模型连 ls 都得申请授权（M1 实测：被挡住的 ls 直接浪费一轮并诱发绕路）。
const SHELL_ALLOW = new Set([
  'git', 'npm', 'npx', 'node', 'python3', 'python', 'pytest', 'cargo', 'go', 'make', 'tsc', 'vitest', 'jest', 'pnpm', 'yarn',
  'ls', 'cat', 'head', 'tail', 'wc', 'find', 'grep', 'rg', 'sed', 'awk', 'sort', 'uniq', 'diff', 'file', 'du', 'df',
  'pwd', 'echo', 'test', 'which', 'env', 'date',
]);

/** 沙箱：bwrap --unshare-net（12 §5.8 R0/R1 默认断网）。不可用时降级并明确告警。 */
function shellArgs(command: string, ctx: ToolContext): { cmd: string; args: string[]; warn?: string; env?: Record<string, string> } {
  const useBwrap = ctx.sandbox && (process.env.MODOU_NO_SANDBOX !== '1');
  // 必须用 -c 而不是 -lc：登录 shell 会加载 /etc/profile 重置 PATH，
  // 把 nvm 装的 node 从 PATH 里挤掉（实测 bash -lc 下 `node` 直接 127）。
  // 用户命令需要的是继承来的、确定性的 PATH，这正是 -c 的行为。
  //
  // `set -o pipefail` 是验证门禁正确性的一部分：没有它，`npm test | tail`
  // 的退出码是 tail 的 0，模型会据此把失败判成通过（M1 实测里模型自己发现了，但
  // 不能指望每次都发现）。门禁只认退出码，就必须让退出码说真话。
  const wrapped = `set -o pipefail\n${command}`;
  if (!useBwrap) return { cmd: 'bash', args: ['-c', wrapped], warn: '沙箱已关闭（MODOU_NO_SANDBOX=1），命令可直接出网。' };
  return {
    cmd: 'bwrap',
    // `--tmpfs /tmp` 是必须的：--ro-bind / / 之后 /tmp 是只读的，任何用 mkdtemp
    // 的测试套件都会 EROFS（实测真实仓库 ACEHarness 的 vitest 用例全部因此悬空，
    // agent 为此白烧 40 轮去诊断环境）。给它一个私有可写 tmpfs，用完即弃。
    // 两个约束必须同时满足：
    //   ① 测试要能 mkdtemp —— `--ro-bind / /` 下 /tmp 只读，会 EROFS
    //   ② /tmp 下的其他目录仍要可见 —— 真实项目常把 node_modules 软链到 /tmp/xxx
    //
    // 初版用 `--tmpfs /tmp` 满足①，却把②彻底破坏了：整个 /tmp 被换成空 tmpfs，
    // 软链目标消失，测试跑不起来，agent 白烧 40 轮去 bootstrap 替代运行器，
    // 最后被误读成"模型不行"。实际是沙箱的 bug。
    //
    // 正确做法：**不动 /tmp**，另给一个私有可写 tmpfs 挂到 /run，并用 TMPDIR 指过去。
    // mkdtemp 跟着 TMPDIR 走，依赖路径保持可见，两个约束同时成立。
    args: ['--unshare-net', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
      '--tmpfs', '/run', '--bind', ctx.root, ctx.root, '--chdir', ctx.root, '--die-with-parent', 'bash', '-c', wrapped],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(MODOU_|ANTHROPIC_|AWS_|GITHUB_|GH_)/.test(k))) as Record<string, string>,
      TMPDIR: '/run',   // mkdtemp 落到私有 tmpfs，而不是只读的 /tmp
    },
  };
}

export function truncate(output: string, cap = 8000): string {
  if (output.length <= cap) return output;
  return `[truncated: showing tail ${cap} of ${output.length} chars]\n` + output.slice(-cap);
}

/**
 * 把测试运行器的原始输出压成紧凑报告。
 * 依据：A/B 实测里 shell 跑测试一次返回 8046 字符（原始 node --test 输出），
 * 而图工具单次只有 136–305 字符——真正的 token 大头是测试输出，不是检索。
 * 只保留：退出码、通过/失败计数、每个失败用例的名字与首行断言。
 */
/**
 * 推断这个仓库该怎么跑测试：先看 package.json 的 test 脚本，再看测试目录约定。
 * 不做"试探性试跑"——M1 实测里模型为了找对的运行器白烧了 3 轮。
 */
export async function testCommand(root: string, path?: string): Promise<string> {
  const q = (s: string) => (/[\s;|&$`]/.test(s) ? `'${s.replace(/'/g, `'\\''`)}'` : s);
  // 注意：`node --test test/` 在 Node 24 会把 test/ 当模块解析并报 MODULE_NOT_FOUND，
  // 必须给 glob。这是实测踩到的坑（跑一次 150 字符的假失败，白烧一轮）。
  const { existsSync: ex } = await import('node:fs');
  // 有 path 时也必须走**仓库实际的运行器**，不能一律用 node --test。
  // 实测踩到：仓库用 vitest，test 工具却拿 node --test 跑同一个文件，
  // 报"未能解析用例计数"，agent 只能退回 shell 自己拼命令，白烧轮次。
  const vitestEntry = join(root, 'node_modules', 'vitest', 'vitest.mjs');
  const hasVitest = ex(vitestEntry);
  if (path) {
    return hasVitest ? `node node_modules/vitest/vitest.mjs run ${q(path)}` : `node --test ${q(path)}`;
  }
  try {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
    const script = pkg.scripts?.test;
    if (script && !/no test specified/i.test(script)) {
      // `npm test` 依赖 node_modules/.bin 里有可执行链接。实测真实仓库里 .bin 可能是空的
      // （依赖装得不完整 / 用 pack 装的），此时 npm test 直接 exit 127 "vitest: not found"，
      // 而 node_modules/vitest/vitest.mjs 是可用的。先探一下再决定，别让模型去踩这个坑。
      for (const bin of ['vitest', 'jest']) {
        if (script.includes(bin) && !ex(join(root, 'node_modules', '.bin', bin))) {
          const entry = join(root, 'node_modules', bin, `${bin}.mjs`);
          if (ex(entry)) return `node node_modules/${bin}/${bin}.mjs run`;
        }
      }
      return 'npm test --silent';
    }
  } catch { /* 没有 package.json */ }
  const { existsSync } = await import('node:fs');
  for (const d of ['test', 'tests', '__tests__', 'spec']) {
    if (existsSync(join(root, d))) return `node --test '${d}/**/*.test.{ts,js,mts,mjs,tsx,jsx}' '${d}/**/*.spec.{ts,js,mts,mjs,tsx,jsx}'`;
  }
  return 'node --test';
}

/**
 * R4：只有"图可能不完整"时才把覆盖率信号附给模型。
 * 阈值取 unresolved ≥ 20 或 dynamicHops ≥ 10 —— 低于这个量级通常是正常的第三方 import，
 * 提示它们是噪声；高于这个量级说明这块代码的调用链在图上断了，模型该降级去 read/search。
 */
export function withCoverage(
  env: { text: string; coverage: { resolved: number; unresolved: number; dynamicHops: number; trimmedFiles: number }; freshness: string; tool?: string },
  onGap?: (gap: { tool?: string; unresolved: number; dynamicHops: number }) => void,
): string {
  const { unresolved, dynamicHops, trimmedFiles } = env.coverage;
  const notes: string[] = [];
  // coverage_gap：03 §8.3 要求把"图不够用"的事实落库，作为 pack 迭代输入。
  // 只在真的越线时上报，否则事件流会被正常噪声淹没。
  if ((unresolved >= 20 || dynamicHops >= 10) && onGap) onGap({ tool: env.tool, unresolved, dynamicHops });
  if (unresolved >= 20) notes.push(`未解析引用 ${unresolved} 条（可能含第三方依赖）`);
  if (dynamicHops >= 10) notes.push(`动态分派/未解析调用 ${dynamicHops} 处——trace 可能在此断链`);
  if (trimmedFiles) notes.push('输出已按预算截断，完整内容需缩小查询范围');
  if (env.freshness === 'stale') notes.push('索引已过期，文件可能已改动——改用 modou_read 取原文');
  if (!notes.length) return env.text;
  return env.text + `\n[coverage] ${notes.join('；')}。下一步：先 modou_read 确认原文，不要凭图猜。`;
}

/**
 * 图工具的统一出口：先过内容寻址账本（03 §7），再挂 coverage（R4）。
 * 顺序很重要：去重必须发生在最终文本成型之前，否则占位就省不下 token。
 */
function emit(ctx: ToolContext, env: { text: string; source: Record<string, string>; coverage: any; freshness: string }, label: string): string {
  ctx.graphUsed = true;
  // 必须 bind：把方法摘下来单传会丢 this，coverageGap 里访问 this.stats 直接抛
  // （实测：TypeError: Cannot read properties of undefined (reading 'coverageGaps')）。
  const gapSink = ctx.ledger?.coverageGap?.bind(ctx.ledger);
  if (!ctx.ledger) return withCoverage(env, gapSink);
  const before = env.source;
  const after = ctx.ledger.dedupe(before);
  const replaced = Object.entries(after).filter(([p, t]) => t !== before[p]);
  if (!replaced.length) return withCoverage(env, gapSink);
  // 把原文按"首次出现顺序"从文本里替换成占位——不动结构行，只替源码块
  let text = env.text;
  for (const [p, placeholder] of replaced) {
    const original = before[p];
    if (original && text.includes(original)) text = text.replace(original, placeholder);
  }
  return withCoverage({ ...env, text: text + `\n[dedup] ${label}: ${replaced.length} 个片段复用引用占位（同一内容本会话已发过）` }, gapSink);
}

/**
 * 展开花括号 glob：`a/{b,c}.ts` → ['a/b.ts', 'a/c.ts']。
 * 只做单层展开（够用且可预测）；不做方括号/转义等完整 glob 语义。
 */
export function expandBraces(glob: string): string[] {
  const m = /\{([^{}]+)\}/.exec(glob);
  if (!m) return glob ? [glob] : [];
  return m[1].split(',').flatMap(part => expandBraces(glob.slice(0, m.index) + part + glob.slice(m.index + m[0].length)));
}

/**
 * 把 glob 收敛成 git/grep 都能吃的 pathspec。
 * `**` 开头的模式 git grep 会当成字面路径，报"没有那个文件或目录"——
 * 实测模型很爱写 `**\/*.{test,spec}.{ts,tsx}`，直接吞掉整条检索。
 * 去掉前导 `**\/` 即可：git grep 的 pathspec 本身就是递归匹配。
 */
export function toGrepPathspec(glob: string): string[] {
  return expandBraces(glob)
    .map(g => g.replace(/^\*\*\//, '').replace(/^\//, ''))
    .filter(Boolean);
}

/** 组织层写入守卫：越界即拒，错误类型映射成模型可修正的 USER 错误。 */
function guardWrite(ctx: ToolContext, path: string): void {
  if (!ctx.orgGuard) return;
  try {
    ctx.orgGuard.assertWritable(path);
  } catch (e) {
    // OrgError 的 code 直接给模型看，让它知道该走 handoff 而不是硬写。
    throw new ToolError(`写域拒绝（${(e as any).code ?? 'ORG'}）：${(e as Error).message}`, 'USER');
  }
}

/** 受保护路径（CI 配置/密钥/git 配置）：R2，需要显式授权。 */
function guardPath(ctx: ToolContext, path: string): void {
  const v = classifyPath(path);
  if (v.level !== 'R2') return;
  // 已激活 skill 的 `allowed-tools: [file_edit]` 等价于对该工具的一次预授权（57 章）。
  // 官方 spec 的语义就是"pre-approved to run"，与 --approve 同源。
  //
  // 注意这里是**写路径**的预授权，与 shell 白名单豁免是两件事：
  // 声明了 file_edit 不等于可以跑任意命令，反之亦然。
  const tool = ctx.readOnly ? '' : 'file_edit';
  if (tool && ctx.preApproved?.has(tool)) return;
  if (!ctx.approval) {
    throw new ToolError(`受保护路径：${v.reason}。需要 --approve 才能改。`, 'USER');
  }
  if (!ctx.approval.consume('path')) {
    throw new ToolError(`受保护路径：${v.reason}。用 --approve path 签发一次性许可后重试。`, 'USER');
  }
}

/** 判断一次 shell 调用是不是"在跑测试"，且输出确实带测试报告结构。 */
export function looksLikeTestRun(command: string, output: string): boolean {
  const wantsTest = /\b(npm (run )?test|node --test|vitest|jest|pytest|go test|cargo test)\b/.test(command);
  if (!wantsTest) return false;
  // 必须真的解析到计数器，否则保持原文（压窄会掩盖"运行器根本没跑起来"）
  return /^ℹ (pass|fail|tests) \d+/m.test(output) || /\d+ (passing|failing)/.test(output);
}

export function summarizeTestOutput(raw: string): string {
  const lines = raw.split('\n');
  // 计数解析复用 verify.ts 的 parseTestCounts：运行器格式只应该有一个实现。
  // 之前这里是第二份手写正则，只认 node --test，vitest 的输出直接被判成"未解析"——
  // agent 于是退回 shell 自己拼命令，白烧轮次。
  const counts = (parseTestCountsLazy(raw) ?? { pass: NaN, fail: NaN, skip: NaN });
  const failures: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*✖\s+\S/.test(l) && !/failing tests/.test(l)) {
      const name = l.replace(/^\s*✖\s+/, '').replace(/\s*\([\d.]+ms\)\s*$/, '').trim();
      // 往后找这条用例的第一行断言差异
      let detail = '';
      for (let j = i + 1; j < Math.min(i + 12, lines.length); j++) {
        const d = lines[j].trim();
        if (/^(AssertionError|Error|TypeError|Expected|actual:|expected:|-?\d+ !==)/.test(d) || /!==/.test(d)) { detail = d; break; }
      }
      failures.push(detail ? `${name} → ${detail}` : name);
    }
  }
  // node --test 会把同一失败用例打印两次（明细区 + 汇总区），去重后只留信息量更大的那条
  const byName = new Map<string, string>();
  for (const f of failures) {
    const name = f.split(' → ')[0];
    if (!byName.has(name) || f.length > byName.get(name)!.length) byName.set(name, f);
  }
  failures.length = 0;
  failures.push(...byName.values());
  const summary = [
    `pass=${Number.isNaN(counts.pass) ? '?' : counts.pass} fail=${Number.isNaN(counts.fail) ? '?' : counts.fail}` +
      (Number.isNaN(counts.skip) ? '' : ` skip=${counts.skip}`),
  ];
  if (failures.length) summary.push('失败用例：\n' + [...new Set(failures)].slice(0, 10).map(f => '  ✖ ' + f.slice(0, 180)).join('\n'));
  else if (lines.some(l => /✖/.test(l))) summary.push('输出含 ✖ 但未解析到用例名（非标准 reporter）');
  if (Number.isNaN(counts.pass) && Number.isNaN(counts.fail)) {
    // 解析不到计数器时不能假装成功——原文尾部仍要给出去
    summary.push('未能解析用例计数（非 node --test / vitest / jest 格式）。原文尾部：');
    summary.push(raw.slice(-1200));
  }
  return summary.join('\n');
}

// harness 自己的状态目录，对 agent 不可读不可写。
// 依据：M1 实测里模型 ls 到 .modou/runs/ 里上一轮的证据包，把它当成仓库内容读进来，
// 差点据此误判"已经修好了"——污染源必须挡在读路径上，不能只靠 .gitignore。
const HARNESS_DIRS = ['.modou', '.codegraph', '.git'];

/**
 * 扫一条 shell 命令里指向工作目录之外的**绝对路径**（49 章）。
 *
 * 为什么需要它：`cd` 检查拦不住绝对路径参数。实测 agent 用
 * `ls /abs/repo`、`head /abs/repo/README.md`、`git -C /abs/repo log`
 * 读遍了隔离副本之外的整个原始仓库，于是读到了副本外的既有失败。
 *
 * 判据刻意保守——**只认以 / 开头且不在 root 内的路径**：
 *   - 相对路径本来就限定在 cwd 里，不用查
 *   - `/dev/null`、`/tmp`（沙箱临时目录）这类常见系统路径要放行
 * 误报比漏报更难排查（agent 会以为工具坏了），所以白名单宁可宽一点。
 */
// 注意：**不能**把整个 /tmp 加白名单——工作副本本身就在 /tmp/<xxx> 下，
// 放行 /tmp 等于让 agent 读得到别人的临时副本（实测确实能读到 /tmp/other-repo）。
// 只放行设备文件与系统目录，临时目录靠"root 内"这条规则天然覆盖。
const SAFE_ABS = ['/dev/null', '/dev/stdin', '/dev/stdout', '/dev/stderr', '/dev/tty',
  '/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/hosts', '/proc/self', '/sys/devices'];

/**
 * 扫描 shell 命令里越出工作目录的绝对路径。
 *
 * @param extraRoots 额外的合法根（60 章）。存在的理由：skill 的 `location` 是
 *   **包内绝对路径**（官方 spec 要求给绝对路径），而工作目录是用户仓库——
 *   两者天然不同。不加豁免的话，模型按 spec 给的 location 去读正文，
 *   会撞上 49 章的越界拦截："被沙箱越界"。
 *
 *   **只放行 skill 目录本身**，不是整个包根——否则 agent 又能读遍仓库
 *   （那正是 49 章要防的）。
 */
export function outsidePaths(command: string, root: string, extraRoots: string[] = []): string[] {
  const out: string[] = [];
  // 逐个找 `/`，向右吃路径字符，再检查边界。
  // 不用一个大正则：`$` 在 matchAll 里的语义、以及「后面必须是什么」的先行断言
  // 都容易写错（实测写过两版，一版漏报一版误报）。
  // `-` 也是路径字符（other-repo 这种目录名很常见）——但**结尾是 -** 仍视为拼接（见下）
  const isPathChar = (c: string) => /[\w./@+-]/.test(c);
  const isBoundary = (c: string | undefined) => c === undefined || /[\s'"`);|&>,]/.test(c);
  for (let i = 0; i < command.length; i++) {
    if (command[i] !== '/') continue;
    // 前面必须是边界（不然是 URL 里的 // 或字符串拼接）
    const prev = command[i - 1];
    if (prev !== undefined && !/[\s'"`=(]/.test(prev)) continue;
    let j = i;
    while (j < command.length && isPathChar(command[j])) j++;
    const p = command.slice(i, j);
    i = j - 1;
    if (!p || p === '/' || p.endsWith('-') || p.endsWith('.')) continue;
    if (!isBoundary(command[j])) continue;      // 后面紧跟字母数字 = 拼接，不是路径
    if (SAFE_ABS.some(s => p === s || p.startsWith(s + '/'))) continue;
    const rel = relative(root, p);
    if (!rel.startsWith('..') && !rel.split(sep).includes('..')) continue;
    // 在某个豁免根内则放行（skill 目录）
    if (extraRoots.some(r => { const rr = relative(r, p); return rr === '' || (!rr.startsWith('..') && !rr.split(sep).includes('..')); })) continue;
    out.push(p);
  }
  return [...new Set(out)];
}

export function assertInside(root: string, p: string): string {
  const abs = resolve(root, p);
  const rel = relative(root, abs);
  if (rel.startsWith('..') || rel.split(sep).includes('..')) throw new ToolError(`路径越界：${p} 不在仓库内。`, 'USER');
  const first = rel.split(sep)[0];
  if (HARNESS_DIRS.includes(first)) {
    throw new ToolError(`${first}/ 是 harness 的内部状态目录，不可访问。仓库源码在 ${root} 的其他路径下。`, 'USER');
  }
  return abs;
}

/**
 * 跑一条 shell 命令，返回**未压缩**的原始输出。
 *
 * 为什么单独抽出来：`shell` 的出口处会把测试输出压成紧凑报告（省 token），
 * 但 `test` 工具需要**原始输出**才能解析用例计数——对已压缩的文本再解析
 * 只会得到 "pass=? fail=?"。实测 agent 因此白烧一轮。
 *
 * 沙箱、白名单、出网授权门都在 shellArgs 里，这里只是不做压缩那一步。
 */
function runRawShell(
  command: string,
  ctx: ToolContext,
  timeoutMs?: number,
): Promise<{ code: number; out: string }> {
  const { cmd, args, warn, env } = shellArgs(command, ctx);
  const timeout = Math.min(timeoutMs ?? 120_000, 600_000);
  return new Promise((res) => {
    execFile(cmd, args, { cwd: ctx.root, timeout, maxBuffer: 8 << 20, encoding: 'utf8', ...(env ? { env } : {}) },
      (err, stdout, stderr) => {
        const code = err && typeof (err as any).code === 'number' ? (err as any).code : err ? 1 : 0;
        res({ code, out: `${warn ? warn + '\n' : ''}exit=${code}\n${stdout}${stderr ? '\n[stderr]\n' + stderr : ''}` });
      });
  });
}

export async function dispatch(name: string, input: Record<string, any>, ctx: ToolContext): Promise<string> {
  switch (name) {
    // R4：coverage 只在高风险时附在输出尾部（unresolved 多 = 图可能是瞎的，必须告诉模型去降级）。
    // 健康查询不追加——自检信息的成本也要算 token。实测 data-table.tsx 一类文件
    // unresolved 常达 100+（大量第三方 import 未索引），这时静默返回"没找到"就是撒谎。
    case 'modou_query': return emit(ctx, ctx.graph!.query(input.symbol, input.limit ?? 20), input.symbol);
    case 'modou_node': return emit(ctx, ctx.graph!.node(input.symbol), input.symbol);
    case 'modou_callers': return emit(ctx, ctx.graph!.callers(input.symbol, input.depth ?? 1), input.symbol);
    case 'modou_explore': return emit(ctx, await ctx.graph!.explore(input.query), input.query);
    case 'modou_impact': return emit(ctx, ctx.graph!.impact(input.symbol, input.depth ?? 3), input.symbol);
    case 'modou_trace': return emit(ctx, ctx.graph!.trace(input.from, input.to), `${input.from}→${input.to}`);
    case 'modou_read': return emit(ctx, ctx.graph!.read(input.file, input.start, input.end), input.file);
    case 'modou_search': {
      // R2：只有"图查过之后又用文本检索"才算复核式反模式。之前实现是每次 search 都计数，
      // 把"图没覆盖、正当降级去搜"也冤枉成违规——那会让这个指标失去意义。
      if (ctx.graphUsed) ctx.ledger?.antiPattern('grep_after_graph');
      return emit(ctx, ctx.graph!.search(input.pattern, input.glob), input.pattern);
    }
    // 无图降级路径：file_read / file_search 是 modou_read / modou_search 的同义实现，
    // 保证无索引时模型仍有一条真实的检索路径，而不是拿到 8 个必然失败的工具。
    case 'file_read': {
      const abs = assertInside(ctx.root, input.path);
      const text = await readFile(abs, 'utf8').catch(() => { throw new ToolError(`文件不存在：${input.path}`, 'USER'); });
      const lines = text.split('\n');
      const s = input.start ?? 1, e = Math.min(input.end ?? lines.length, lines.length);
      return truncate(lines.slice(s - 1, e).map((l, i) => `${s + i}\t${l}`).join('\n'), 8000);
    }
    case 'file_search': {
      // bash 会对 `**/*.{test,spec}.{ts,tsx}` 做花括号展开，但 git grep 不认——
      // 模型很容易写出这种 glob，拿到的却是 "没有那个文件或目录"。在这里预展开，
      // 让 glob 的语义和用户/模型的心智模型一致。
      const glob = toGrepPathspec(String(input.glob ?? ''));
      // git grep 只认 git 仓库；非 git 目录（临时 fixture/剪贴目录）回退到 grep -r，
      // 否则模型拿到的是一条永远失败的"唯一检索手段"。
      const run = (cmd: string, args: string[]) =>
        execFileSync(cmd, args, { cwd: ctx.root, encoding: 'utf8', maxBuffer: 4 << 20 });
      const pat = String(input.pattern);
      try {
        const args = ['grep', '-n', '--no-color', '-I', '-E', pat];
        if (glob.length) args.push('--', ...glob);
        else args.push('--', '.');
        return truncate(run('git', args), 4000);
      } catch (e: any) {
        const gitOut = String(e.stdout ?? '');
        if (gitOut) return truncate(gitOut, 4000);
        // git 不可用 → 回退
        try {
          const args = ['-rn', '--color=never', '-I', '-E', '--exclude-dir=node_modules', '--exclude-dir=.git', pat, ...(glob.length ? glob : ['.'])];
          return truncate(run('grep', args), 4000);
        } catch (e2: any) {
          const out = String(e2.stdout ?? '');
          return out ? truncate(out, 4000) : `无命中：${pat}`;
        }
      }
    }

    case 'file_edit': {
      if (ctx.readOnly) throw new ToolError('只读模式（--plan-only）不允许改文件。', 'USER');
      guardWrite(ctx, input.path);
      guardPath(ctx, input.path);
      const abs = assertInside(ctx.root, input.path);
      const src = await readFile(abs, 'utf8').catch(() => { throw new ToolError(`文件不存在：${input.path}。先用 modou_query/modou_read 确认路径。`, 'USER'); });
      const count = src.split(input.old_string).length - 1;
      if (count === 0) throw new ToolError(`old_string 在 ${input.path} 中未命中。请用 modou_read 取原文（含缩进）后再试。`, 'USER');
      if (count > 1) throw new ToolError(`old_string 在 ${input.path} 中命中 ${count} 次，必须唯一。请扩大上下文使其唯一。`, 'USER');
      const next = src.replace(input.old_string, input.new_string);
      await writeFile(abs, next);
      ctx.onFileChanged?.(input.path);
      const added = input.new_string.split('\n').length, removed = input.old_string.split('\n').length;
      return `OK: ${input.path}  +${added} −${removed}`;
    }
    case 'file_write': {
      if (ctx.readOnly) throw new ToolError('只读模式（--plan-only）不允许写文件。', 'USER');
      guardWrite(ctx, input.path);
      guardPath(ctx, input.path);
      const abs = assertInside(ctx.root, input.path);
      await mkdir(dirname(abs), { recursive: true });
      const exists = await stat(abs).then(() => true).catch(() => false);
      await writeFile(abs, input.content);
      ctx.onFileChanged?.(input.path);
      return `OK: ${exists ? '覆盖' : '新建'} ${input.path}（${input.content.split('\n').length} 行）`;
    }
    case 'shell': {
      const bin = input.command.trim().split(/\s+/)[0];
      // 已激活 skill 的预授权也算（57 章）。语义与 --allow-shell **完全等价**：
      // 白名单挡的是"脚本执行与任意二进制"，而 `allowed-tools: [shell]`
      // 在官方 spec 里的意思就是"这一项预授权放行"。不做更细的按二进制名授权——
      // 那需要一套 allowed-tools 里没有表达能力的语法，属于自造方言。
      // **只放宽，不收窄**——见 preApprovedTools 的说明。
      // **cd 检查必须在白名单之前**（66 章）。
      //
      // 实测事故：模型想 `cd /abs/path && <写文件>`，被白名单当"未知命令"拒掉，
      // 而那条约它最有用的提示（"不需要 cd，工作目录已经是仓库根"）根本没机会出现。
      // 结果它反复换着法子探测目录，34 轮零写入、烧掉 47 万 token。
      //
      // 顺序错了 → 提示永远不到模型眼前 → 它只能自己瞎猜。
      if (/^cd\s/.test(String(input.command))) {
        throw new ToolError(`不需要 cd：每条命令已经在仓库根 ${ctx.root} 执行。去掉 "cd ... &&" 再试。`, 'USER');
      }
      const preApprovedShell = ctx.preApproved?.has('shell');
      if (!ctx.allowShell && !SHELL_ALLOW.has(bin) && !preApprovedShell) {
        throw new ToolError(`命令 "${bin}" 不在白名单（${[...SHELL_ALLOW].join(', ')}）。需要时用 --allow-shell 启动。`, 'USER');
      }
      // 授权门：按能力判定出网（不按二进制名）。默认拒绝。
      // 12 §5.8 / 09 §R17：沙箱断网只是"网络不通"，不是"显式拒绝"——
      // 沙箱一降级（bwrap 不可用）这条防线就没了，所以必须有能力级判定。
      // 解析 git remote 的真实 host，让 capability 能精确匹配到具体主机，
      // 而不是逼用户签 `--approve net:*`（那样等于全局放开出网）。
      const remoteUrl = (() => {
        if (!/\bgit\s+(push|pull|fetch)\b/.test(String(input.command))) return undefined;
        try {
          // stderr 吞掉：没有 origin 是常见情况（本地仓库），
          // 不该让"错误：没有此远程 'origin'"出现在用户终端（59 章）。
          return execFileSync('git', ['remote', 'get-url', 'origin'],
            { cwd: ctx.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        } catch { return undefined; }
      })();
      const verdict = classifyCommand(String(input.command), remoteUrl);
      if (verdict.level === 'R3') {
        throw new ToolError(`R3 拒绝：${verdict.reason}。这类操作永不自动执行，请人工完成。`, 'USER');
      }
      if (verdict.level === 'R2') {
        const host = (verdict.need as any)?.host ?? '<unspecified>';
        // **默认拒绝，不是默认放行**（59 章）。
        //
        // 旧写法是 `if (verdict.level === 'R2' && ctx.approval)`：没有 approval 时
        // 整段短路，命令直接执行——也就是"忘传 approval 字段"这个疏忽等于
        // 悄悄关掉出网管控。实测该缺陷存在于 run resume --continue 和组织臂
        // 两条路径上（它们的 ctx 都没接 approval）。
        //
        // 这与同文件 guardPath 的策略原本就是矛盾的：那里没 approval 是**拒绝**。
        // 现在两边一致：缺 approval = 拒绝，并告诉用户怎么签发。
        if (!ctx.approval) {
          throw new ToolError(
            `R2 需授权：${verdict.reason}（目标 ${host}），但本次运行没有启用授权门。`
            + `用 --approve net:${host === '<unspecified>' ? '*' : host} 重试。`,
            'USER',
          );
        }
        if (!ctx.approval.consume(host)) {
          throw new ToolError(
            `R2 需授权：${verdict.reason}（目标 ${host}）。`
            + `用 --approve net:${host === '<unspecified>' ? '*' : host} 签发一次性许可后重试。`,
            'USER',
          );
        }
      }
      // 工作目录边界（49 章）：绝对路径参数能绕过 cd 检查——
      // 实测 agent 会用 `ls /abs/path`、`head /abs/path/README.md`、
      // `git -C /abs/path log` 读遍工作副本之外的整个仓库。
      // 后果：读到副本外的既有失败，去修无关模块，40 轮耗尽。
      const escaped = outsidePaths(String(input.command), ctx.root, ctx.skillsRoots ?? []);
      if (escaped.length) {
        throw new ToolError(
          `路径越界：${escaped[0]} 不在工作目录 ${ctx.root} 内。`
          + '所有命令只能操作当前仓库副本；要看别的路径请先说明理由。',
          'USER',
        );
      }
      const raw = await runRawShell(String(input.command), ctx, input.timeout_ms);
      // 工具面无法从结构上禁止（test 的运行器推断有副作用），所以在出口处兜底：
      // 识别出这是测试输出就压成紧凑报告。依据：A/B 实测里模型坚持用 shell 跑测试，
      // 单次 8045 字符，是两臂共同的最大 token 来源，也是配对方差的主因。
      if (looksLikeTestRun(input.command, raw.out)) {
        return `exit=${raw.code}\n${summarizeTestOutput(raw.out)}\n（提示：跑测试请直接用 test 工具）`;
      }
      return truncate(raw.out, 4000);
    }
    case 'test': {
      // 复用 shell 的沙箱与白名单，但输出换成紧凑报告。
      //
      // **不能走 dispatch('shell')**：shell 的出口处会把测试输出压成
      // `exit=0\npass=5 fail=0 skip=0`，而 summarizeTestOutput 再对那个
      // **已压缩**文本调 parseTestCounts —— 后者只认 node --test / vitest 的原始格式，
      // 于是解析失败，返回 "pass=? fail=?" 并附带"未能解析"。
      // 实测：agent 因此说"测试工具未能识别计数格式，回退看原始输出尾部"，
      // 白烧一轮。要解析就必须拿原始输出。
      const cmd = await testCommand(ctx.root, input.path);
      const raw = await runRawShell(cmd, ctx, input.timeout_ms);
      const exit = raw.code;
      return `exit=${exit}\n` + summarizeTestOutput(raw.out);
    }
    case 'task': {
      const items: TaskItem[] = input.tasks.map((t: any, i: number) => ({ id: String(i + 1), subject: t.subject, status: t.status, activeForm: t.activeForm }));
      ctx.tasks = items;
      ctx.onTasks(items);
      const done = items.filter(t => t.status === 'completed').length;
      return `OK: 任务清单 ${done}/${items.length} 完成`;
    }
    case 'skill_use': {
      // 只留痕，不做任何副作用。记进 ledger（内存）+ 工具日志（落库/证据包）。
      const used = ctx.skillsUsed ?? (ctx.skillsUsed = []);
      const nm = String(input.name);
      if (!used.includes(nm)) used.push(nm);
      return `OK: 已记录采用 skill "${nm}"`;
    }
    case 'finish':
      return `OK: ${input.summary}`;
    default:
      throw new ToolError(`未知工具 "${name}"。可用工具见系统提示。`, 'USER');
  }
}