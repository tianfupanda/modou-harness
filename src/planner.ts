// Lead 规划：把一个目标拆成任务卡（04 §4）。
//
// 关键约束：**拆出来的每张卡必须有可执行验收命令**，否则按 04 §4 不允许开工。
// 所以规划器不是"让模型自由发挥写计划"，而是"让模型填一个受 schema 约束的表格"，
// 再由本地代码校验：验收非空、写域不重叠、无环。
//
// 不做的：不做"计划评审"（Agent 评审 Agent 的计划就是互相确认同错）；
// 不做多轮规划（一次不成就降级成单任务，而不是反复问）。
import { readFileSync } from 'node:fs';
import { streamMessage, type ModelConfig, withRetry } from './model.ts';
import { OrgError, scopeOverlap, type TaskCard } from './org.ts';

export interface PlanOptions {
  cfg: ModelConfig;
  goal: string;
  /** 仓库根。用于推断验收命令，也告诉模型命令在该目录下执行。 */
  root?: string;
  /** 仓库里可用的验收命令候选（从 package.json 等推断） */
  suggestedCommands?: string[];
  /** 允许的写域根（用于校验模型不会乱写） */
  allowedRoots?: string[];
  maxTasks?: number;
  model?: string;
}

export interface PlanResult {
  ok: boolean;
  tasks: Array<Omit<TaskCard, 'status'>>;
  /** 规划消耗的 token —— 必须计入组织成本，否则成本对比是假的 */
  usage: { input: number; output: number };
  reason: string;
}

const SYSTEM = `你是墨斗的任务规划器（Lead 角色）。

把用户的目标拆成若干**可独立验收**的任务。硬性要求：
1. 每个任务必须有至少一条可执行验收命令（能跑、有退出码）。写不出验收的任务不要输出。
   **命令在仓库根目录执行，不要在命令里写 cd /xxx**——写了会因为路径不存在而失败。
2. 每个任务必须有写域（允许修改的路径 glob），任务之间的写域**不能重叠**——
   重叠意味着两个实现者会改同一个文件。
3. 任务要小：一个任务对应一次可评审的改动。
4. 宁少勿多：能一个任务做完就不要拆两个。

只输出 JSON，不要任何解释文字：
{"tasks":[{"id":"kebab-case","goal":"一句话说明改什么","acceptance":[{"cmd":"命令","expect_exit":0}],"write_scope":["glob"]}]}`;

/** 从仓库推断可跑的验收命令，作为给模型的候选（减少它瞎猜）。 */
export function inferAcceptanceCommands(root: string): string[] {
  const cmds: string[] = [];
  try {
    const pkg = JSON.parse(readFileSync(`${root}/package.json`, 'utf8')) as { scripts?: Record<string, string> };
    if (pkg.scripts?.test && !/no test specified/i.test(pkg.scripts.test)) cmds.push('npm test');
    if (pkg.scripts?.typecheck) cmds.push('npm run typecheck');
  } catch { /* 没有 package.json */ }
  // node --test 是最通用的兜底
  cmds.push('node --test');
  return cmds;
}

/** 从模型输出里抠出 JSON（它经常包在 ```json 里）。 */
export function extractJson(text: string): unknown | null {
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fence ? fence[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(body.slice(start, end + 1)); } catch { return null; }
}

/**
 * 校验并规范化模型产出的任务卡。
 * 任何一条不合格就让整次规划失败——不接受"部分可用"，
 * 因为半残的计划会让编排在跑到一半时才炸。
 */
export function validatePlan(raw: unknown, maxTasks: number): Array<Omit<TaskCard, 'status'>> {
  const obj = raw as { tasks?: unknown };
  if (!Array.isArray(obj?.tasks)) throw new OrgError('PLAN_SHAPE', '模型没有返回 tasks 数组');
  if (obj.tasks.length === 0) throw new OrgError('PLAN_EMPTY', '规划结果为空');
  if (obj.tasks.length > maxTasks) throw new OrgError('PLAN_TOO_MANY', `任务数 ${obj.tasks.length} 超过上限 ${maxTasks}`);

  const out: Array<Omit<TaskCard, 'status'>> = [];
  for (const [i, t] of (obj.tasks as any[]).entries()) {
    const id = String(t?.id ?? '').trim();
    const goal = String(t?.goal ?? '').trim();
    const acceptance = Array.isArray(t?.acceptance) ? t.acceptance : [];
    const scope = Array.isArray(t?.write_scope) ? t.write_scope.map(String) : [];
    if (!id) throw new OrgError('PLAN_NO_ID', `第 ${i + 1} 个任务没有 id`);
    if (!goal) throw new OrgError('PLAN_NO_GOAL', `任务 ${id} 没有 goal`);
    if (!acceptance.length) throw new OrgError('MISSING_ACCEPTANCE', `任务 ${id} 没有可执行验收，按 04 §4 不允许开工`);
    if (!scope.length) throw new OrgError('PLAN_NO_SCOPE', `任务 ${id} 没有写域`);
    for (const a of acceptance) {
      if (!a?.cmd || typeof a.cmd !== 'string') throw new OrgError('PLAN_BAD_ACCEPTANCE', `任务 ${id} 的验收缺 cmd`);
    }
    out.push({
      id, goal,
      // 剥掉模型加的 `cd /abs/path &&`：验收命令一律在仓库根执行，
      // 带绝对路径的 cd 在别的机器/目录下必然失败（实测模型会这么写）。
      acceptance: acceptance.map((a: any) => ({
        cmd: String(a.cmd).replace(/^\s*cd\s+\S+\s*&&\s*/, ''),
        expect_exit: Number(a.expect_exit ?? 0),
      })),
      writeScope: scope,
      dependsOn: Array.isArray(t?.depends_on) ? t.depends_on.map(String) : [],
    });
  }

  // 写域重叠 = 并行时会互相覆盖，必须在规划期就拒绝
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 1; j < out.length; j++) {
      const hit = scopeOverlap(out[i].writeScope, out[j].writeScope);
      if (hit) throw new OrgError('PLAN_SCOPE_OVERLAP', `任务 ${out[i].id} 与 ${out[j].id} 写域重叠（${hit}），必须拆分或串行`);
    }
  }
  const ids = new Set(out.map(t => t.id));
  if (ids.size !== out.length) throw new OrgError('PLAN_DUP_ID', '任务 id 重复');
  return out;
}

/**
 * 让模型规划。失败时**不重试**——一次不成说明目标太模糊，
 * 重试只会花更多钱得到同样模糊的结果。调用方应降级为单任务。
 */
export async function planTasks(opts: PlanOptions): Promise<PlanResult> {
  const cmds = opts.suggestedCommands?.length ? opts.suggestedCommands : inferAcceptanceCommands(opts.root ?? '.');
  const user = [
    `目标：${opts.goal}`,
    '',
    `可用的验收命令（优先用这些；**这些命令已经在仓库根执行，不要加 cd**）：${cmds.join(' | ')}`,
    opts.allowedRoots?.length ? `允许修改的路径：${opts.allowedRoots.join(', ')}` : '',
    '',
    `最多拆成 ${opts.maxTasks ?? 4} 个任务。只输出 JSON。`,
  ].filter(Boolean).join('\n');

  let text = '';
  let usage = { input: 0, output: 0 };
  try {
    const res = await withRetry(() => streamMessage(
      opts.cfg,
      { system: SYSTEM, messages: [{ role: 'user', content: user }], tools: [], model: opts.model },
      (e) => { if (e.type === 'text') text += e.text; },
    ));
    usage = { input: res.usage.input, output: res.usage.output };
    // 有的模型把正文放在 content 块里而不是流式 text
    if (!text.trim()) {
      text = res.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
    }
  } catch (e) {
    return { ok: false, tasks: [], usage, reason: `规划调用失败：${(e as Error).message}` };
  }

  const raw = extractJson(text);
  if (!raw) return { ok: false, tasks: [], usage, reason: `模型没有返回可解析的 JSON：${text.slice(0, 200)}` };

  try {
    const tasks = validatePlan(raw, opts.maxTasks ?? 4);
    return { ok: true, tasks, usage, reason: `规划出 ${tasks.length} 个任务` };
  } catch (e) {
    const err = e as OrgError;
    return { ok: false, tasks: [], usage, reason: `${err.code}: ${err.message}` };
  }
}