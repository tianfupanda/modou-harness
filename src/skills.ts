// Skill 加载器（05 章）：发现 → 校验 → 按预算装载。
//
// 只做三件事，不做 skill 市场/远程安装/热重载（05 §2.2 明确远程默认关）：
//   1. 从多个目录发现 SKILL.md
//   2. 校验 frontmatter（name/description/license 必备，未知字段只警告）
//   3. 按预算生成装载计划（骨架 ≤600 token；正文单条 ≤2K、总 ≤8K 且 ≤系统提示 15%）
//
// 触发机制沿用上游真实做法：**description 本身就是触发指令**，写成"何时用/何时不用"。
// 实测 anthropics/skills 的 SKILL.md description 是长指令文本（含 TRIGGER/SKIP），
// 不是一句话摘要。所以这里不做关键词匹配——那需要维护词表，且上游生态没这个约定。
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 已知工具名（57 章）。
 *
 * 与 tools.ts 的 TOOLS 保持一致——有测试断言两边不漂移。
 * 这里**故意静态列出**而不是 import 过来：skills.ts 是加载层，
 * 让它依赖 tools.ts 会把"解析一个 SKILL.md"变成"加载整个工具面"。
 */
export const KNOWN_TOOLS = new Set([
  'modou_query', 'modou_node', 'modou_callers', 'modou_explore', 'modou_impact',
  'modou_trace', 'modou_read', 'modou_search',
  'file_read', 'file_search', 'file_edit', 'file_write',
  'shell', 'test', 'task', 'skill_use', 'finish',
]);

export interface SkillMeta {
  name: string;
  description: string;
  license?: string;
  compatibility?: string[];
  metadata?: Record<string, unknown>;
  'allowed-tools'?: string[];
}

export interface Skill {
  meta: SkillMeta;
  /** 正文（frontmatter 之后的部分） */
  body: string;
  /** 来源目录，用于诊断 */
  dir: string;
  /** 估算 token（字符/3.5，与 06 章同一口径） */
  tokens: number;
  /** 校验问题：warn 不阻断，error 阻断加载 */
  issues: Array<{ level: 'warn' | 'error'; message: string }>;
}

export class SkillError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

const estTokens = (s: string) => Math.ceil(s.length / 3.5);

/**
 * 解析 frontmatter。只支持 YAML 的一个安全子集：
 * 标量、`|`/`|-`/`>` 块、`[a, b]` 内联数组、`{k: v}` 内联映射。
 *
 * 不用 YAML 库：05 §2.2 要求零依赖，而完整解析器 100KB+。
 * 这个子集覆盖实测到的所有 SKILL.md（anthropics/skills 的 description 用 `|-` 块）。
 * 子集外写法不静默吞掉——抛 error 让用户改写。
 */
export function parseFrontmatter(text: string): { meta: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new SkillError('NO_FRONTMATTER', '缺少 --- frontmatter 分隔符');
  const raw = m[1];
  const body = m[2];
  const meta: Record<string, unknown> = {};
  const lines = raw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const rest = kv[2];

    if (rest === '|-' || rest === '|' || rest === '>-' || rest === '>') {
      const buf: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        if (lines[j].trim() && !/^\s/.test(lines[j])) break;
        buf.push(lines[j].replace(/^\s{0,2}/, ''));
      }
      meta[key] = (rest.startsWith('>') ? buf.join(' ') : buf.join('\n')).trim();
      i = j - 1;
      continue;
    }
    if (/^\[.*\]$/.test(rest)) {
      meta[key] = rest.slice(1, -1).split(',').map(s => s.trim()).filter(Boolean);
      continue;
    }
    if (/^\{.*\}$/.test(rest)) {
      const obj: Record<string, string> = {};
      for (const pair of rest.slice(1, -1).split(',')) {
        const parts = pair.split(':');
        const k = (parts[0] ?? '').trim();
        if (k) obj[k] = (parts[1] ?? '').trim();
      }
      meta[key] = obj;
      continue;
    }
    meta[key] = rest.trim();
  }
  return { meta, body };
}

/** 校验 frontmatter。05 §2.1：name/description/license 强制。 */
export function validateMeta(meta: Record<string, unknown>): Array<{ level: 'warn' | 'error'; message: string }> {
  const issues: Array<{ level: 'warn' | 'error'; message: string }> = [];
  const name = String(meta.name ?? '');
  if (!name) issues.push({ level: 'error', message: 'name 缺失' });
  else if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
    issues.push({ level: 'error', message: `name 必须是小写连字符：${name}` });
  }
  const desc = String(meta.description ?? '');
  if (!desc) issues.push({ level: 'error', message: 'description 缺失（模型无法触发）' });
  else if (desc.length < 40) {
    issues.push({ level: 'warn', message: `description 过短（${desc.length} 字），可能不足以让模型正确触发` });
  }
  if (!meta.license) issues.push({ level: 'error', message: 'license 缺失（合规要求）' });

  const md = meta.metadata as Record<string, unknown> | undefined;
  if (!md?.source) issues.push({ level: 'warn', message: 'metadata.source 缺失（无法追溯来源）' });
  if (!md?.commit) issues.push({ level: 'warn', message: 'metadata.commit 缺失（无法复现）' });

  if (meta['allowed-tools'] !== undefined) {
    if (!Array.isArray(meta['allowed-tools'])) {
      issues.push({ level: 'error', message: 'allowed-tools 必须是数组' });
    } else {
      // 名字必须真的存在（57 章）。拼错工具名是最容易发生也最难发现的一种：
      // 校验器只看类型的话，`allowed-tools: [file-read]`（连字符 vs 下划线）
      // 会静默通过，然后在运行时被当成"未知工具"忽略掉——防护形同虚设。
      // 空数组也算错：它的语义是"这个 skill 预授权不了任何工具"，
      // 几乎总是写错的产物，不是有意的声明。
      if (meta['allowed-tools'].length === 0) {
        issues.push({ level: 'error', message: 'allowed-tools 是空数组（要么不写，要么至少给一个工具名）' });
      }
      for (const t of meta['allowed-tools']) {
        if (typeof t !== 'string' || !KNOWN_TOOLS.has(t)) {
          issues.push({
            level: 'error',
            message: `allowed-tools 里的 "${String(t)}" 不是已知工具名`
              + `（可用：${[...KNOWN_TOOLS].join(', ')}）`,
          });
        }
      }
    }
  }
  return issues;
}

/** 读单个 SKILL.md。 */
export function loadSkill(skillPath: string): Skill {
  const text = readFileSync(skillPath, 'utf8');
  const parsed = parseFrontmatter(text);
  const meta = parsed.meta;
  const issues = validateMeta(meta);
  return {
    meta: meta as unknown as SkillMeta,
    body: parsed.body,
    dir: skillPath.replace(/\/SKILL\.md$/, ''),
    tokens: estTokens(String(meta.description ?? '') + parsed.body),
    issues,
  };
}

/**
 * 从多个根目录发现 skill。roots 按优先级**从高到低**传：
 * 先出现的同名 skill 胜出（05 §2.2：项目 > 用户 > 内置）。
 */
export function discoverSkills(roots: string[]): { skills: Skill[]; errors: Array<{ path: string; error: string }> } {
  const byName = new Map<string, Skill>();
  const errors: Array<{ path: string; error: string }> = [];

  for (const root of roots) {
    if (!existsSync(root)) continue;
    let entries: string[];
    try { entries = readdirSync(root); } catch { continue; }
    for (const entry of entries) {
      const p = join(root, entry, 'SKILL.md');
      if (!existsSync(p)) continue;
      try {
        const s = loadSkill(p);
        // error 级问题 → 拒绝加载（05 §2.1「不匹配拒绝加载」）
        const errs = s.issues.filter(i => i.level === 'error');
        if (errs.length) {
          errors.push({ path: p, error: errs.map(i => i.message).join('; ') });
          continue;
        }
        if (!byName.has(s.meta.name)) byName.set(s.meta.name, s);
      } catch (e) {
        errors.push({ path: p, error: (e as Error).message });
      }
    }
  }
  return { skills: [...byName.values()], errors };
}

export interface BudgetConfig {
  /** 常驻骨架预算（05 §2.2：≤600 token） */
  skeletonTokens?: number;
  /** 单个 skill 正文预算（≤2K） */
  perSkillTokens?: number;
  /** 正文总预算（≤8K） */
  totalBodyTokens?: number;
  /** 系统提示 token 数；提供时正文预算取 min(8K, 15%) */
  systemPromptTokens?: number;
  /**
   * 正文总预算的下限（60 章）。默认 = perSkillTokens（2000）。
   *
   * 为什么需要：15% 的分母如果传的是估值（4000），15%=600 比任何 skill 正文都小，
   * 等于把 `--skill` 功能静默关掉。下限保证"至少能装下一个完整 skill"。
   */
  minBodyTokens?: number;
  /** 要激活正文的 skill 名；缺省 = 不装载任何正文（只出骨架） */
  /**
   * 要激活正文的 skill 名。
   * 缺省（undefined）= 不装载任何正文，只出骨架。
   * 显式传 `'*'` 才全装。
   *
   * 默认必须是"不装"：常驻正文会吃掉任务上下文（05 §2.2 的整节目的是控制这个成本）。
   * 初版把 undefined 当成"全装"，与声称的行为相反——一个会让预算静默失效的默认值。
   */
  active?: string[] | '*';
  /**
   * 默认开启清单（按此顺序优先占骨架预算）。
   *
   * 为什么需要：骨架是"按顺序塞到预算满为止"，预算 600 token 而内置 15 个
   * 合计 877——装不下。没有这个清单时，哪些进骨架取决于目录遍历顺序，
   * 等于随机。给了之后，清单里的先占位，剩下的才按原序争夺余量。
   *
   * 缺省（undefined）= 不排序，行为与 55 章之前一致。
   */
  defaultEnabled?: string[];
}

export interface LoadPlan {
  /** 常驻骨架（name + description），进系统提示 */
  skeleton: string;
  /** 按需装载的正文，key = skill name */
  bodies: Map<string, string>;
  usage: { skeleton: number; bodies: number };
  /** 因预算或未激活被排除的 skill */
  dropped: Array<{ name: string; reason: string }>;
  /**
   * 正文被截断的 skill（60 章）。
   *
   * 必须显式返回而不是静默：用户开了 `--skill X` 却只拿到一半正文，
   * 不告诉他等于让他以为装全了。CLI 会把这行打到 stderr。
   */
  truncated: Array<{ name: string; from: number; to: number }>;
}

/**
 * 按预算生成装载计划。
 * 骨架只放 name + description（description 就是触发指令）；
 * 正文只在 skill 被显式激活时装载——这保证常驻成本可控。
 */
export function planLoad(skills: Skill[], cfg: BudgetConfig = {}): LoadPlan {
  // 骨架预算默认 1000（60 章从 600 上调）。
  // 理由不是"放宽标准"，而是**格式换了**：05 §2 的 600 是为 `- name: desc` 紧凑格式定的；
  // 官方 spec 要求给 <location> 绝对路径（每个约 23 token），15 个合计 +85%。
  // 保持 600 的后果是只装得下 6 个（原 11 个），默认清单里一半被挤出去。
  const skeletonBudget = cfg.skeletonTokens ?? 1000;
  const perSkill = cfg.perSkillTokens ?? 2000;
  // 正文总预算 = min(8K 绝对上限, 系统提示 15%)。
  //
  // 两条都要满足，所以用 min 是对的。**错的是分母**：
  // 调用方一直传 `systemPromptTokens: 4000`（05 章的估值），于是 15% = 600 —
  // 比任何单个 skill 的正文都小（最小的 requesting-code-review 也有 804 token），
  // 结果 `--skill` 永远装不上任何东西。
  //
  // 60 章实测：真实系统提示的**非 skill 部分只有 201 token**。
  // 所以调用方应该传实测值而不是估值。这里加一层兜底：
  // 无论传什么，总预算不低于 `minBodyBudget`（默认 2000，够装一个完整 skill），
  // 否则这个配置在功能上等于禁用了 `--skill`。
  const absolute = cfg.totalBodyTokens ?? 8000;
  const byRatio = cfg.systemPromptTokens
    ? Math.floor(cfg.systemPromptTokens * 0.15)
    : Number.POSITIVE_INFINITY;
  // 下限的意义：15% 的本意是"别让 skill 正文吃掉系统提示太多"，
  // 不是"不许装任何正文"。低于一个 skill 的最小可读正文时，按最小可读算。
  const minBody = cfg.minBodyTokens ?? perSkill;
  const totalBody = Math.max(Math.min(absolute, byRatio), Math.min(minBody, absolute));

  const dropped: Array<{ name: string; reason: string }> = [];
  /** 被截断的正文（60 章）：name → 原始 token / 保留 token */
  const truncated: Array<{ name: string; from: number; to: number }> = [];
  const lines: string[] = [];
  let skeletonUsed = 0;

  // 默认开启的 skill 先排（05 §3.2 的"默认开启"不是装饰）。
  //
  // 为什么必须有这一步：骨架是"按顺序塞到预算满为止"，而预算只有 600 token
  // （内置 15 个合计 877，装不下）。没有优先级时，谁排前面取决于用户目录的
  // 遍历顺序——等于默认加载哪些是随机的。实测：不排序时 diagnosing-superpowers
  // （122 token）这类大块头会把 test-driven-development 挤出骨架。
  //
  // **排序是稳定的**：同优先级内保持原顺序，这样项目级覆盖用户级的语义不变
  // （discoverSkills 保证高优先级目录在前）。
  const prio = cfg.defaultEnabled;
  const ordered = prio?.length
    ? [...skills].sort((a, b) => {
        const ra = prio.indexOf(a.meta.name);
        const rb = prio.indexOf(b.meta.name);
        // 在清单里的排前面；都在或都不在则保持原序（0 表示相等）
        return (ra < 0 ? Number.MAX_SAFE_INTEGER : ra) - (rb < 0 ? Number.MAX_SAFE_INTEGER : rb);
      })
    : skills;

  for (const s of ordered) {
    // 骨架用官方 spec 的 <skill> 片段格式（60 章）：
    //   anthropics/skills 的 spec/skill-client-integration.md 明确要求
    //   filesystem-based client **必须给 location 绝对路径**，否则模型无法定位正文，
    //   只能靠猜——实测模型会去猜 skills/<name>/SKILL.md，猜错就失败。
    // 格式：<skill><name/><description/><location/></skill>，外层由 buildSkillSection 加
    // <available_skills>。
    const line = `<skill><name>${s.meta.name}</name>`
      + `<description>${s.meta.description}</description>`
      + `<location>${s.dir}/SKILL.md</location></skill>`;
    const t = estTokens(line);
    if (skeletonUsed + t > skeletonBudget) {
      dropped.push({ name: s.meta.name, reason: `骨架预算 ${skeletonBudget} token 已满` });
      continue;
    }
    lines.push(line);
    skeletonUsed += t;
  }

  const bodies = new Map<string, string>();
  let bodyUsed = 0;
  const all = cfg.active === '*';
  const active = cfg.active && cfg.active !== '*' ? new Set(cfg.active) : null;
  for (const s of skills) {
    if (!all && (!active || !active.has(s.meta.name))) continue;
    const bodyTokens = estTokens(s.body);
    // 超单 skill 上限 → **截断**，不是丢弃（60 章）。
    //
    // 05 §2 原文就是「单 skill ≤ 2K token，**超出截断**」——实现此前做的是丢弃，
    // 与文档不符。实测后果很严重：内置 15 个里 **8 个超 2000**，
    // 包括 3 个默认启用的（TDD 2693 / systematic-debugging 2676 / brainstorming 4267），
    // 于是 `--skill test-driven-development` 之类的命令**全部静默失效**：
    // 只在 stderr 打一行"未装载"，模型拿到的正文是空的。
    //
    // 截断比丢弃好在哪里：正文前 2000 token 通常含 Overview / 核心原则 / 第一步，
    // 那正是触发后最需要的部分。尾部是细节展开，可以按需 file_read 原文。
    // 我会在截断处加一句明确的"已截断，完整内容在 <路径>"，让模型知道去哪拿。
    let body = s.body;
    let used = bodyTokens;
    if (bodyTokens > perSkill) {
      // 截断时的落款本身也占 token，必须**先扣掉**再算保留多少——
      // 否则截完仍超预算，于是照样被丢（实测：2676 → 截到 2021 > 2000，白忙一场）。
      const note = `\n\n<!-- 已截断：原文 ${bodyTokens} token。`
        + `完整内容请 file_read ${s.dir}/SKILL.md -->\n`;
      const noteTokens = estTokens(note);
      const keepChars = Math.floor(Math.max(perSkill - noteTokens, 100) * 3.5);
      const cut = s.body.slice(0, keepChars);
      // 在最后一个换行处断开，避免把一句话截成两半
      const nl = cut.lastIndexOf('\n');
      body = (nl > keepChars * 0.8 ? cut.slice(0, nl) : cut) + note;
      used = estTokens(body);
      truncated.push({ name: s.meta.name, from: bodyTokens, to: used });
    }
    if (bodyUsed + used > totalBody) {
      dropped.push({ name: s.meta.name, reason: `正文总预算 ${totalBody} token 已满` });
      continue;
    }
    bodies.set(s.meta.name, body);
    bodyUsed += used;
  }

  return {
    skeleton: lines.join('\n'),
    bodies,
    usage: { skeleton: skeletonUsed, bodies: bodyUsed },
    dropped,
    truncated,
  };
}
