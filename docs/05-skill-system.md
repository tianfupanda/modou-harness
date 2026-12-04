# 05 Skill 体系：默认接入最优方法论，而不是重写一遍角色 prompt

> 图：`diagrams/05-skill-resolution.dot`
> 依据：`research/01-skills-ecosystem.md`（2026-11-28 抓取，41 仓库 star/license/最近提交，含复现口径）

## 1. 结论先行

1. **角色 prompt 是红海，不自建。** `wshobson/agents` 一个仓库就有 91 plugins / 199 agents / 185 SKILL.md / 103 commands（43,001★，MIT，2026-11-24）；`VoltAgent/awesome-claude-code-subagents` 有 176 个 subagent md（26,816★）。自研角色 prompt 边际收益极低。
2. **差异化在"方法论层"与"门禁"，不在角色层。** `obra/superpowers`（328,706★，MIT）里 TDD、系统化调试、完成前验证、请求代码评审这四个 skill 是纯 Markdown、零运行时依赖，直接内置。
3. **规范层零成本兼容。** SKILL.md frontmatter 只有 6 个规范字段（name/description/license/compatibility/metadata/allowed-tools）；AGENTS.md 无必填字段、就近覆盖。保持兼容即可复用整个生态。
4. **可执行的必须做成 code tool，不做成 skill。** semgrep（LGPL-2.1）、trufflehog（AGPL-3.0）、playwright-mcp、serena 等只能子进程/用户自装/可选插件；AGPL/LGPL 不能静态链接进发布物。
5. **spec 流程四选一，不叠加。** superpowers / spec-kit / OpenSpec / BMAD 都会打断彼此；本方案选 **spec-kit 模板（MIT）** 做`spec→plan→tasks`，选 **superpowers** 做执行纪律。

6. **Q5 已拍板（2026-11-28）：内置 skill 默认开启**（去重后 11 个纯 Markdown、零依赖方法论，第三方 vendor 的 pin commit + sha256）；远程 registry 仍默认关闭，开启需签名与显式配置。
   > ✅ **实现状态（56 章落地，2026-12-04）：已 vendor 15 个，默认开启 5 个。**
   > 上游 obra/superpowers（MIT，pin commit `22f0b46`）。与本节原计划的差异：
   > 实际是 15 个不是 12/11；默认只开 5 个不是 11 个（骨架预算 600 装不下 877）。
   > **触发率实测 1/3（n=3）**，详见 [56 章](56-vendor-skills.md)。
   > 真实状态以 [26 §2.4](26-implementation-status.md) 为准。

## 2. 什么是 skill（本方案定义）

~~~text
skill = 触发条件 + 方法论正文（Markdown）+ 可选脚本 + 可选资源 + 允许工具白名单 + 预算
~~~

- **渐进披露**：系统提示只放 `name + description + when_to_use`（约 20–50 token/skill）；命中后加载正文（单 skill ≤ 2K token，超出截断）；脚本按需执行。
- **skill 不是代码**：不允许 skill 直接改仓库（通过工具改），不允许 skill 自带模型调用（统一走 provider 层计费）。
- **可审计**：每次 skill 触发记录 `skill_id/version/hash/turn`，便于 A/B 与回归。

### 2.1 SKILL.md 兼容格式

~~~markdown
---
name: test-driven-development
description: 在写实现前先写失败测试，红-绿-重构；适用于新增行为、修 bug
license: MIT
compatibility: [modou>=0.1, claude-code, codex]
metadata: { source: obra/superpowers, commit: <sha>, stars: 328706 }
allowed-tools: [file_read, file_edit, shell, test]
---

（正文：步骤、反模式、验收标准、示例）
~~~

字段规则：
- `name` 全局唯一，小写连字符；
- `description` 必须写"何时用/何时不用"，否则模型无法正确触发；
- `allowed-tools` 是**预授权**（官方 spec 原文 pre-approved to run），不是限制；skill 既不能提权也不能降权（只放宽、不收窄）。见 [57 章](57-allowed-tools.md)；
- `license` 与 `metadata.source/commit` 强制，用于合规与复现；
- 未知字段保留（向前兼容），但校验器只警告不阻断。

## 2.2 常驻预算：为什么只常驻 8–10 个

Agent Skills 的官方口径是"description 预算约为上下文的 1%"。常驻 listing 越多，任务上下文被挤占越多。因此分三层：

| 层 | 内容 | 预算 |
|---|---|---|
| 常驻骨架 | 8–10 个核心 skill 的 name + description + when_to_use | ≤ 600 token |
| 按角色装载 | 角色包命中的 skill 正文 | 单 skill ≤ 2K token、总 ≤ 8K token 且 ≤ 系统提示 15%，取更严者 |
| 按需远程 | registry 拉取（默认关，需签名与显式开启） | 不计入常驻 |

默认包目标：**< 1 MB 纯文本、零子进程、零网络**。超出常驻预算的 skill 不进骨架，只能被角色包或显式指令激活。

## 3. 内置 skill 清单（vendor 进仓，pin commit）

> 📊 **完整调研在** [research/01-skills-ecosystem.md](../research/01-skills-ecosystem.md)
> （426 行：41 个仓库 star 表、**13 角色 → 最优资产矩阵**、接入清单、风险清单；
> 原始数据 `research/stars-skills-scout.json` 可直接重跑复核）。
> 2026-12-04 复核实 star 数与真值差 <1.5%，数据仍可用。
>
> ✅ **已 vendor 15 个**（56 章）。下表是原文的计划，实际清单见 56 章 §3。
> **计划与实际的差异见 §3.4。**

内置池共 **12 个**：默认开启 **11 个**（= §3.2 六角色绑定去重后的并集），另有 1 个 `frontend-design` 仅在检测到前端信号时激活。anthropics/skills 两个条目（license=None）**不 vendor**，按结构自研等价（Q5）。

### 3.1 核心池（M0 进仓；9 行 + §3.2 的 3 个角色专用 = 12 个，默认开启 11 个）

| skill | 来源 | star | license | 为什么必选 | 体积 |
|---|---|---:|---|---|---|
| test-driven-development | obra/superpowers | 328,706 | MIT | 先红后绿，直接压制"写完再说" | ~6KB |
| systematic-debugging | obra/superpowers | 328,706 | MIT | 复现→最小化→假设→验证，代替瞎改 | ~8KB |
| verification-before-completion | obra/superpowers | 328,706 | MIT | 交付前必须跑验收，门禁 G3/G4 的话术层 | ~5KB |
| requesting-code-review | obra/superpowers | 328,706 | MIT | 评审请求的结构化模板 | ~4KB |
| spec-driven-development | github/spec-kit（模板改写） | 152,524 | MIT | spec→plan→tasks→implement 四段式 | ~40KB 模板 |
| minimal-diff | 自写（≤80 行） | — | MIT | "只改必须改"的可操作规则 + 反例 | ~3KB |
| evidence-report | 自写（≤120 行） | — | MIT | 把"我改好了"变成命令+输出+退出码 | ~4KB |
| frontend-design（自研等价，按前端信号激活） | 参考 anthropics/skills | 201,726 | 上游 license=None → **不 vendor** | 前端质量下限 | ~10KB |
| webapp-testing（自研等价） | 参考 anthropics/skills | 201,726 | 同上 | 浏览器/E2E 验证方法 | ~12KB |

> 合规动作：`anthropics/skills` 根目录无 LICENSE（GitHub 检测 None）→ **该仓库任何条目都不 vendor**，只参考结构自研等价 skill（Q5）。其它第三方 vendor 必须 pin commit + sha256，并在 `THIRD_PARTY_NOTICES.md` 记录来源；许可未确认的一律不进仓（research/01 §D1）。

### 3.2 角色绑定（**计划，未实现**）

> ⚠ **这一节是设计目标，一行代码都没落地**（60 章核实，2026-12-04）。
>
> 具体差在三处：
>
> 1. **角色只实现了 3 个**：`orchestrate.ts` 的 `ROLES` 只有 lead / implementer / verifier。
>    Architect / Reviewer / Integrator 未实现（26 §2.2 已标注）。
> 2. **`ROLES` 根本没有 skill 维度**。现在区分角色靠的是**工具面 + 写权限**
>    （Lead 只能查图、Verifier 只能跑测试），不是靠给每个角色装不同的 skill。
> 3. **下表列的 9 个 skill 里 8 个没写**：`spec-driven-development`、`minimal-diff`、
>    `evidence-report`、`frontend-design`、`webapp-testing`、`review-rubric`、
>    `regression-checklist`、`typescript-idioms` 全部未实现
>    （实测 `grep "name: <x>" skills/*/SKILL.md` 零命中）。
>
> **实际 vendor 的是 obra/superpowers 的 15 个**（56 章），那是**按方法论分类的一整包**，
> 不是按角色挑的。两者不是同一套东西——见 §3.4。

| 角色 | 计划中的 skills | 触发时机 | 状态 |
|---|---|---|---|
| Lead | spec-driven-development、minimal-diff、evidence-report | 拆任务、定验收、汇总证据 | ❌ 三个 skill 都没有 |
| Architect | spec-driven-development、systematic-debugging（定位现状时） | 设计前分析、接口契约 | ❌ 角色本身未实现 |
| Implementer | test-driven-development、minimal-diff、typescript-idioms（语言包） | 写代码全程 | 🔶 只有 TDD（且是全局装载，不按角色） |
| Verifier | verification-before-completion、evidence-report、webapp-testing（前端） | G4 独立验证 | 🔶 只有前者 |
| Reviewer | requesting-code-review、review-rubric（自写） | G5 评审 | ❌ 角色本身未实现 |
| Integrator | minimal-diff、regression-checklist（自写） | 合并与回归 | ❌ 角色本身未实现 |

### 3.4 实际落地的 vs 本节计划（两者的关系）

**这是两个不同的东西，不要混读：**

| | 来源 | 内容 | 状态 |
|---|---|---|---|
| **本节 §3.1–3.3 的计划** | 按角色设计 + 部分自研 | 六角色各自的 skill 组合 | ❌ 基本未实现 |
| **实际 vendor 的 15 个** | obra/superpowers（MIT，pin `22f0b46`） | 按方法论分类的一整包 | ✅ 已进仓，5 个默认开启 |

为什么当时选了后者：15 个是**现成、合规、零依赖**的（56 章）；
按 §3.2 自研那 8 个需要先设计内容，而那属于写 8 篇方法论文档的工作量。

**这意味着**：README 和 26 章说的"内置 15 个"与本节承诺的"六角色 11 个"
**是两套东西**，没有实现上的对应关系。角色维度的 skill 绑定仍是一个未开始的功能。

### 3.3 可选（按仓库技术栈动态加载）

- 前端增强：Playwright MCP（可选，Apache-2.0）；`frontend-design`/`webapp-testing` 已在 §3.1 内置池，按仓库信号激活。
- 文档：`docx/pdf/pptx/xlsx`（anthropics/skills，逐目录核对）。
- 数据：`postgres-mcp`（MIT，只读连接）、迁移检查 skill（自写）。
- 安全：`semgrep`（LGPL，外部进程）、`trufflehog`（AGPL，外部进程）——只作为可选 sidecar，不内置规则库。
- 检索：`context7`（MIT，需网络）默认关闭，避免把仓库内容发到第三方。

## 4. 明确拒绝（附理由）

| 资产 | star | 拒绝理由 |
|---|---:|---|
| BMAD-METHOD | 55,854 | 全流程角色框架，与我们的组织层重复；license 标注不一致（NOASSERTION/MIT badge） |
| OpenSpec | 75,939 | 与 spec-kit 功能重叠，叠加会互相打断；Node≥22.20 额外要求 |
| wshobson/agents 全量 | 43,001 | 199 agents 质量参差，整仓引入=上下文噪音；只挑方法论，不挑 persona |
| awesome-copilot / cursorrules 集合 | 41,646 / 41,200 | 规则集合非 skill 形态，且部分停更；只做参考 |
| serena | 31,778 | LSP 符号服务与自研图谱正面竞争，GPL-3.0+ 且需常驻；只在"精确重构"场景作为可选 sidecar |
| semgrep / trufflehog 内置 | 18,031 / 29,763 | LGPL/AGPL 传染性；只允许外部进程调用 |
| Graphiti / 记忆类框架 | — | 与 `.modou/modou.db` 的 evidence 表重复，且引入外部服务 |

## 5. Skill 运行时

~~~text
resolve(role, task, repo_signals) →
  1. 角色默认包（静态）
  2. 仓库信号匹配（package.json 有 react → 前端包；有 prisma → 数据包）
  3. 显式覆盖（modou.toml [skills] enable/disable）
  4. 预算裁剪（总 skill 正文 ≤ 8K token 且 ≤ 系统提示 15%，取更严者；超出按优先级截断并记录）
~~~

- **优先级**：项目 `.modou/skills/*.md` > 用户 `~/.modou/skills` > 内置 > 远程 registry。
- **项目内 skill 视为不可信输入**：默认只读、需 `modou skills trust` 显式信任；防止 prompt injection 通过仓库文件进入系统提示。
- **冲突检测**：同一 `name` 多来源 → 报错并列出来源，不静默覆盖。
- **版本锁定**：内置 skill 随 npm 包发版（semver + sha256）；远程 skill 必须带 `integrity`。
- **禁用**：`modou.toml [skills] disabled = [...]`；CI 环境默认禁用所有网络型 skill。

## 6. 分发与合规

- 内置包：`@modou/skills@0.1.0`，含 `skills/<name>/SKILL.md + scripts/ + LICENSE`；npm provenance（SLSA）。
- 第三方 vendor：保留原 LICENSE 与 NOTICE，`THIRD_PARTY_NOTICES.md` 记录 repo/commit/文件清单。
- 远程 registry：默认关闭；开启需 `registry.url + registry.pubkey`，校验签名后才加载。
- 遥测：skill 触发次数（本地聚合），默认不上传。

## 7. 质量评估（skill 也要 A/B）

| 指标 | 方法 | 通过线 |
|---|---|---|
| 触发准确率 | 20 个任务 × 是否该触发 | ≥ 90% |
| 遵循率 | rubric 检查产出是否按步骤 | ≥ 80% |
| token 成本 | 加载前后总 token 差 | 单 skill ≤ 2K token、总 ≤ 8K token 且 ≤ 系统提示 15%，取更严者 |
| 效果增益 | 有/无 skill 配对 A/B：连续指标 n≥57、比例指标（任务通过率）n≥200 只作方向筛；要宣称「提升 10pp」需 n≥356（evidence/11 §6） | 提升 ≥ 10 个百分点才保留，且未达 n≥356 只能写「方向性」 |
| 回归 | 固定任务集跑 3 次 | 通过率方差 ≤ 10% |

> 没有通过 A/B 的 skill 不进默认包；"看起来专业"不算证据。

## 8. 反模式

- 把 20 个 skill 全塞进系统提示（上下文爆炸、互相冲突）。
- 让 skill 承担"角色人格"（人格应由角色卡定义，skill 只给方法）。
- 把可执行检查写成 skill 文本（应做成 test/verify 工具，机器判定）。
- 从仓库里自动加载 skill 并给写权限（prompt injection 直通车）。
- 无 license 记录的 vendor（合规炸弹）。
