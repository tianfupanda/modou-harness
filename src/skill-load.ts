// Skill 装载的唯一入口（58 章从 cli.ts 抽出）。
//
// 为什么必须抽出来：装载逻辑原先只写在 `-p` 路径里，于是
//   · `modou run long` / `run resume --continue` —— skill **连骨架都没有**
//   · 组织臂（orchestrate.ts）—— 同样没有
// 也就是"内置 skill 能用"这个结论只在一条路径上成立。实测：run long 里
// `grep -n skillSection src/run-long.ts` 零命中。
//
// 这与 54 章 P1-2 是同一类缺陷：ctx 少传字段 → 能力静默失效。
// 那次修的是 approval，这次是 skill 与 preApproved。
//
// 抽成一个函数而不是"在三处各写一遍"，是因为装载规则本身在演进
// （55 章 loader 报错、56 章默认清单、57 章预授权）——复制三份必然漂移。
import { join } from 'node:path';
import { discoverSkills, planLoad } from './skills.ts';
import { buildSkillSection } from './session.ts';
import { preApprovedTools } from './tools.ts';
import type { ToolContext } from './tools.ts';

/**
 * 默认开启清单（05 §3.2 的去重并集，56 章落地）。
 *
 * 顺序即优先级：骨架预算 600 token 装不下内置 15 个（合计 877），
 * 没有这份清单时谁进骨架取决于目录遍历顺序——实测不排序会把
 * verification-before-completion 挤出骨架。
 */
export const DEFAULT_ENABLED = [
  'test-driven-development',
  'systematic-debugging',
  'verification-before-completion',
  'requesting-code-review',
  'brainstorming',
];

export interface LoadSkillsOptions {
  /** 工作目录：项目级 skill 从这里找 */
  cwd: string;
  /** --skill 的值：'*' 全装、数组按名装、undefined 只出骨架 */
  activate?: string[] | '*';
  /** 诊断输出（stderr）。不给则不打印 */
  log?: (msg: string) => void;
  /**
   * 强指示（`--skill-strict`）。默认 false——理由见 buildSkillSection 的注释：
   * 实测触发率 20%→100% 但 token +75% 且成功率不变。
   */
  strict?: boolean;
}

export interface LoadedSkills {
  /** 可直接传给 Session 的 skillSection（骨架 + 已激活正文） */
  section: string;
  /** 发现数与装载统计，供调用方打印 */
  found: number;
  skeletonTokens: number;
  bodyCount: number;
  bodyTokens: number;
}

/**
 * 装载 skill 并把预授权回填到 ctx。
 *
 * **副作用只有一个**：`ctx.preApproved`。必须回填到 ctx 而不是返回一个值——
 * ctx 是对象字面量，构造时就按值拷贝了；只返回给调用方再去赋值，
 * 很容易写成"赋给了局部变量"，症状是预授权报告打印了但命令照样被拦（57 章踩过）。
 *
 * 装载失败一律降级：skill 是增强，不是主流程的必要条件。但**不静默**——
 * 错误要打出来，否则"为什么这次没 skill"无从诊断。
 */
export function loadSkillsInto(ctx: ToolContext, opts: LoadSkillsOptions): LoadedSkills {
  const out: LoadedSkills = { section: '', found: 0, skeletonTokens: 0, bodyCount: 0, bodyTokens: 0 };
  const log = opts.log ?? (() => {});
  try {
    const roots = [
      join(opts.cwd, '.modou', 'skills'),
      join(process.env.HOME ?? '', '.modou', 'skills'),
      // 内置：包根的 skills/。import.meta.dirname 在 src/ 与 dist/ 下都是同一层级，
      // 所以 '..' 都指向包根——发布包不带 src/ 也不影响这条（58 章）。
      join(import.meta.dirname ?? '.', '..', 'skills'),
    ];
    const found = discoverSkills(roots);
    out.found = found.skills.length;
    // 把 skill 实际所在的目录登记为合法根（60 章）：模型的 location 是绝对路径，
    // 不登记就会被 49 章的越界检查拦住。**只登记存在 skill 的目录**，
    // 不登记整棵包根——那会重新打开 49 章堵的洞。
    ctx.skillsRoots = [...new Set(found.skills.map(s => s.dir))];
    if (!found.skills.length) return out;

    const plan = planLoad(found.skills, {
      active: opts.activate,
      // 60 章：分母不再是 05 章的估值 4000，而是**实测的非 skill 系统提示大小**。
      // 估 4000 时 15%=600，比任何单个 skill 正文都小，等于把 --skill 静默关掉；
      // 实测非 skill 部分只有 ~201 token，15% 太小没有意义，
      // 所以显式给 minBodyTokens 兜底（见 planLoad）。
      systemPromptTokens: 2400,
      defaultEnabled: DEFAULT_ENABLED,
    });
    out.section = buildSkillSection(plan.skeleton, plan.bodies, { strict: opts.strict });
    out.skeletonTokens = plan.usage.skeleton;
    out.bodyCount = plan.bodies.size;
    out.bodyTokens = plan.usage.bodies;

    // 预授权只从**真正激活了正文**的 skill 汇总：没激活就等于没采用，
    // 不能让随便放进目录的 SKILL.md 悄悄改工具面（57 章规则 2）。
    if (plan.bodies.size) {
      const active = found.skills
        .filter(s => plan.bodies.has(s.meta.name))
        .map(s => s.meta['allowed-tools']);
      const set = preApprovedTools(active);
      if (set.size) {
        ctx.preApproved = set;
        log(`skill 预授权工具：${[...set].join(', ')}`);
      }
    }
    log(`skill: 发现 ${found.skills.length} 个，骨架 ${plan.usage.skeleton} token，`
      + `正文 ${plan.bodies.size} 个（${plan.usage.bodies} token）`);
    for (const e of found.errors) log(`skill 加载失败：${e.path} → ${e.error}`);
    for (const d of plan.dropped) log(`skill 未装载：${d.name} → ${d.reason}`);
    // 截断必须显式报告（60 章）：用户开了 --skill X 却只拿到一半正文，
    // 不告诉他等于让他以为装全了。
    for (const t of plan.truncated) {
      log(`skill 正文已截断：${t.name} → ${t.from} → ${t.to} token`
        + `（完整内容模型可 file_read 原文）`);
    }
  } catch (e) {
    log(`skill 加载异常（不影响主流程）：${(e as Error).message}`);
  }
  return out;
}
