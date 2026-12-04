# 01 · Skill / Subagent / 工作流 / MCP 生态调研（研发角色视角）

> 交付人：skills-scout（研究子代理） · 首版 2026-11-28 21:30 CST · 目标读者：harness 架构组
> 抓取窗口：2026-11-28 20:52–21:29 CST（Asia/Shanghai）。所有 star 数均为该窗口内的瞬时值。

## 0. 方法与口径（可复现）

- star / license / archived：抓取 `https://github.com/<owner>/<repo>` HTML 内嵌 JSON（`react-app.embeddedData` → `payload.sidebarAbout.stargazerCount` / `.repo.license.spdxId` / `.repo.isArchived`），不走 REST API（共享 IP 限额 60/h）。
- 最近提交：抓取 `https://github.com/<owner>/<repo>/commits.atom`，取默认分支最新一条 `<updated>`（UTC）。注意它 ≠ GitHub REST 的 `pushed_at`（后者含非默认分支推送）。
- 目录/组件数量：`https://codeload.github.com/<owner>/<repo>/tar.gz/refs/heads/main` 流式 `tar tz` 统计（不落盘、不消耗 API）。
- 交叉校验：对 4 个关键仓库用 REST `/repos/{o}/{r}` 复核，star/forks/license/pushed_at 与 HTML 抓取一致（差异 ≤3 star，为实时增长），见下方标注 ★API。
- 原始缓存：`research/stars-skills-scout.json`（40 个独立仓库 + commit sha，同目录）；本文所有数字可直接重跑复核。
- **已知限制：去重按仓库名，未按 repository id。** GitHub 仓库改名后旧名仍可访问（301），
  若新旧两个名字都被抓进来，就会把同一个仓库记成两条。本次已核出这类重复并修正，见下方复核记录。

### 0.1 复核记录（2026-12-04）

用 GitHub REST API 对全部 41 条目重拉一遍，结论：

| 项 | 结果 |
|---|---|
| star 数漂移 | **0 个超过 5%**；最大 +1.56%（`davila7/claude-code-templates`），中位约 +0.5% |
| license 一致 | 41/41（含 `anthropics/skills` 的 `null` —— 根目录确无 LICENSE） |
| 已归档 | 0 个 |
| 无法核实 | 0 个 |
| **重复条目** | **1 条**（见下） |
| **改名仓库** | **2 个**（见下） |

**所以 41 条目对应 40 个独立仓库，不是 41 个。** 结论不受影响（重复项指向同一份资产，star 未虚增）。

| 条目 | 情况 |
|---|---|
| `openai/agents.md` | 与 `agentsmd/agents.md` **是同一仓库**（repository id `1040906383`，旧 URL 301 重定向）→ 去重后按 1 个计 |
| `sourcegraph/scip` | 已改名为 `scip-code/scip`（旧 URL 301）→ 本文仍用原名，但实际地址已变 |

复核脚本口径：`GET https://api.github.com/repos/{owner}/{repo}`，读 `stargazers_count` / `license.spdx_id` / `archived`。
未认证请求限 60 次/小时，41 个仓库需分批跑。
- 未核实项一律标注「未核实」，不做推断性填充。

## 1. 结论先行（5 条）

1. **角色 prompt 已是红海，不要自建。** `wshobson/agents` 一个仓库就有 91 个 plugin / 199 个 agent .md / 185 个 SKILL.md / 103 个 command（MIT，最近提交 2026-11-24）；`VoltAgent/awesome-claude-code-subagents` 176 个 subagent .md 分 10 类（MIT，2026-11-02）。自研角色 prompt 的边际收益极低，正确做法是「选 5–8 个 vendor 进仓 + 其余按需远程拉取」。
2. **真正的差异化在方法论层，不在角色层。** `obra/superpowers`（328,706★）、`github/spec-kit`（152,524★）、`Fission-AI/OpenSpec`（75,939★）、`BMAD-METHOD`（55,854★）四家都在做「流程编排 + 强制验证」。其中 superpowers 的 `test-driven-development / systematic-debugging / verification-before-completion / requesting-code-review` 四个 skill 是纯 Markdown、MIT、零运行时依赖，最适合内置；spec 流程类**四选一**即可，叠加会互相打断。
3. **官方 skill 库的含金量集中在文档与工程四件套。** `anthropics/skills`（201,726★）共 19 个 skill 目录，真正生产级的是 `docx/pdf/pptx/xlsx`（README 声明 Apache-2.0），对 harness 直接有用的是 `frontend-design / webapp-testing / mcp-builder / skill-creator`。**风险：仓库根目录没有 LICENSE 文件**（GitHub 检测为 None），只有 `THIRD_PARTY_NOTICES.md`，README 称「Many skills ... Apache 2.0」→ 合规上必须逐目录核对，不能整仓 vendor。
4. **可执行的必须做成 code tool，不能做成 skill。** semgrep（LGPL-2.1）、trufflehog（AGPL-3.0）、ast-grep（MIT）、tree-sitter（MIT）、playwright-mcp（Apache-2.0）、serena（LSP，NOASSERTION）——许可证与运行时形态决定了它们只能以「子进程 / 用户自装 / 可选插件」方式接入，AGPL/LGPL 绝不能静态链接进我们发布的二进制。
5. **规范层可以直接兼容三件套，成本极低。** SKILL.md frontmatter 的**规范字段只有 6 个**（`name / description / license / compatibility / metadata / allowed-tools`），AGENTS.md **没有任何必填字段**、就近覆盖，plugin 市场只需 `.claude-plugin/marketplace.json` 的 `name + owner + plugins[]`。我们自研市场机制时保持这三个形状兼容，即可零成本复用整个生态。

## 2. §A 证据表

### A1. star 证据表（抓取日 2026-11-28 CST，按 star 降序；★API = REST 复核过）

| # | repo | stars | 最近提交(UTC) | license | 形态 | 角色相关度 | 一句话价值（已核实） |
|---|------|-------|---------------|---------|------|-----------|----------------------|
| 1 | `obra/superpowers` | 328,706 | 2026-11-03 | MIT | prompt+plugin(npm) | 方法论/全部 | 15 个 skill：TDD、系统化调试、并行 subagent、代码评审收发、验证收尾 ★API |
| 2 | `anthropics/skills` | 201,726 | 2026-11-16 | None(README 称 Apache-2.0) | prompt+scripts | 文档/前端/测试 | 19 个 skill + `spec/`（Agent Skills 规范）★API |
| 3 | `anthropics/claude-code` | 157,358 | 2026-11-28 | None | 产品本体+docs | 机制参考 | plugin/skill/hook 机制的原始实现参考 ★API |
| 4 | `github/spec-kit` | 152,524 | 2026-11-25 | MIT | CLI(Python/uv)+模板 | PRD/架构/流程 | spec→plan→tasks→implement 的 SDD 流程与模板 ★API |
| 5 | `punkpeye/awesome-mcp-servers` | 98,596 | 2026-11-26 | MIT | 清单 | 索引 | MCP server 目录（只作索引，不接入） |
| 6 | `modelcontextprotocol/servers` | 92,312 | 2026-11-27 | NOASSERTION | MCP 参考实现(TS/Py) | 工具层 | 官方参考 server（filesystem/git/fetch 等），教学用 |
| 7 | `Fission-AI/OpenSpec` | 75,939 | 2026-11-28 | MIT | CLI(npm, Node≥22.20) | PRD/流程 | spec-driven 变更管理，`openspec init` 生成 skills |
| 8 | `upstash/context7` | 65,572 | 2026-11-28 | MIT | MCP+云服务 | 文档检索 | 库文档实时检索（需网络/API key） |
| 9 | `ChromeDevTools/chrome-devtools-mcp` | 59,674 | 2026-11-27 | Apache-2.0 | MCP(Node) | 前端调试 | Chrome 性能/DOM/网络面板自动化 |
| 10 | `hesreallyhim/awesome-claude-code` | 58,970 | 2026-11-28 | NOASSERTION | 清单 | 索引 | slash command / CLAUDE.md / 工作流清单 |
| 11 | `bmad-code-org/BMAD-METHOD` | 55,854 | 2026-11-12 | NOASSERTION(MIT badge) | skills+Python+uv | PM/架构/QA | 角色化敏捷流程（analyst/PM/architect/dev/QA），V6 稳定 v6.12、V7 alpha |
| 12 | `wshobson/agents` | 43,001 | 2026-11-24 | MIT | plugin marketplace | 全角色 | 91 plugins / 199 agents / 185 SKILL.md / 103 commands，含 evals/ 与生成器 ★API |
| 13 | `github/awesome-copilot` | 41,646 | 2026-11-24 | MIT | prompt/instructions 集合 | 全角色 | Copilot 的 chatmode/instructions/prompt 集合，跨工具可复用 |
| 14 | `PatrickJS/awesome-cursorrules` | 41,200 | 2026-05-30 | CC0-1.0 | rules 集合 | 全角色 | cursorrules 汇总（已停更 6 个月，非 skill 形态） |
| 15 | `microsoft/playwright-mcp` | 40,236 | 2026-11-18 | Apache-2.0 | MCP(Node+浏览器) | 测试QA/前端 | 浏览器自动化：快照/点击/断言，E2E 事实标准 |
| 16 | `github/github-mcp-server` | 34,810 | 2026-11-27 | MIT | MCP(Go) | 评审/DevOps | Issue/PR/Actions 读写（需 token） |
| 17 | `davila7/claude-code-templates` | 34,247 | 2026-11-28 | MIT | CLI+模板库 | 全角色 | 模板/agent/command 安装器与目录 |
| 18 | `oraios/serena` | 31,778 | 2026-11-27 | NOASSERTION | MCP(Python, LSP) | 重构/导航 | 基于 LSP 的符号级检索编辑（与自研代码图谱正面竞争） |
| 19 | `alirezarezvani/claude-skills` | 30,603 | 2026-11-27 | MIT | skills 集合 | 全角色 | 大批量 SKILL.md 集合（质量未逐项核实） |
| 20 | `trufflesecurity/trufflehog` | 29,763 | 2026-11-24 | AGPL-3.0 | CLI(Go) | 安全 | 密钥泄露扫描（AGPL：只能外部进程调用） |
| 21 | `tree-sitter/tree-sitter` | 27,610 | 2026-11-28 | MIT | 库(C/多语言绑定) | 代码图谱/解析 | 增量语法解析，代码图谱的底层事实标准 |
| 22 | `VoltAgent/awesome-claude-code-subagents` | 26,816 | 2026-11-02 | MIT | prompt-only | 全角色 | 176 个 subagent .md，10 大类，每类自带 `.claude-plugin/` |
| 23 | `agentsmd/agents.md` | 25,743 | 2026-09-10 | MIT | 规范站点 | 规范 | AGENTS.md 开放格式（60k+ 项目采用，LF 治理） |
| 24 | `SuperClaude-Org/SuperClaude_Framework` | 23,947 | 2026-11-27 | MIT | 框架(CLI+commands) | 全角色 | 命令/persona 框架，自建体系，与 skill 生态重叠 |
| 25 | `semgrep/semgrep` | 18,031 | 2026-11-20 | LGPL-2.1 | CLI(OCaml/二进制) | 安全/评审 | 轻量 SAST，语义规则（LGPL：动态链接/子进程） |
| 26 | `ast-grep/ast-grep` | 16,754 | 2026-11-28 | MIT | CLI(Rust)/库 | 重构/评审 | 结构化搜索与重写（AST pattern），比正则可靠 |
| 27 | `travisvn/awesome-claude-skills` | 15,960 | 2026-04-28 | None | 清单 | 索引 | skill 清单（无 license + 停更 7 个月） |
| 28 | `contains-studio/agents` | 12,430 | 2025-07-28 | None | prompt-only | PM/设计/工程 | 38 个部门化 agent（无 license + 停更 16 个月） |
| 29 | `awslabs/mcp` | 9,964 | 2026-11-27 | Apache-2.0 | MCP 集合(Python) | DevOps | AWS 官方 MCP 套件（需 AWS 凭证） |
| 30 | `modelcontextprotocol/modelcontextprotocol` | 9,786 | 2026-11-27 | NOASSERTION | 规范 | 协议 | MCP 协议规范与 schema |
| 31 | `modelcontextprotocol/registry` | 7,506 | 2026-11-28 | NOASSERTION | 服务(TS) | 分发 | MCP server 官方注册表 |
| 32 | `anthropics/claude-code-security-review` | 7,173 | 2026-02-11 | MIT | GitHub Action | 安全/评审 | 用 Claude 做 PR 安全评审（绑定 Anthropic API，停更 9 个月） |
| 33 | `disler/claude-code-hooks-mastery` | 3,994 | 2026-02-01 | None | hooks 示例 | 机制参考 | hooks 全生命周期示例（无 license + 停更） |
| 34 | `grafana/mcp-grafana` | 3,706 | 2026-11-27 | Apache-2.0 | MCP(Go) | SRE | Grafana/Prometheus/Loki 查询 |
| 35 | `crystaldba/postgres-mcp` | 3,503 | 2026-11-28 | MIT | MCP(Python) | 数据/DB | Postgres 索引/健康/慢查询分析 |
| 36 | `containers/kubernetes-mcp-server` | 2,290 | 2026-11-28 | Apache-2.0 | MCP(Go) | SRE/DevOps | K8s 原生 MCP（kubectl 替代面） |
| 37 | `lst97/claude-code-sub-agents` | 1,716 | 2025-08-15 | MIT | prompt-only | 全角色 | subagent 集合（停更 15 个月） |
| 38 | `hashicorp/terraform-mcp-server` | 1,563 | 2026-11-24 | MPL-2.0 | MCP(Go) | SRE/IaC | Terraform Registry/Provider 文档与代码生成 |
| 39 | `0xfurai/claude-code-subagents` | 1,030 | 2026-11-07 | MIT | prompt-only | 全角色 | subagent 集合（规模小） |
| 40 | `sourcegraph/scip`（现名 `scip-code/scip`） | 907 | 2026-11-28 | Apache-2.0 | 协议/索引(Go) | 代码图谱 | 跨语言代码索引格式（精确跳转/引用），star 低但为业界标准 |

> 说明：`anthropics/claude-code` 的 star 数（157,358）只反映产品热度，不构成「可复用资产」证据；`obra/superpowers` 的 328,706★ 同理，热度≠可执行验证。

### A2. 角色 → 最优资产矩阵（13 角色，每条均可按仓库/目录复核）

口径：「首选」= star 规模 × 角色命中 × 许可证可用 × 维护活跃 四者综合，不单看 star。wshobson 的资产写作 `wshobson:plugin-name`，其目录位于 `plugins/<name>/`（含 skills/、agents/、commands/）。

| 角色 | 首选资产 | 备选/补充 | 形态 | 可复用内容（已核实存在） | 内置建议 |
|------|----------|-----------|------|--------------------------|----------|
| 产品需求 PRD | `github/spec-kit`(MIT 152,524★) + `Fission-AI/OpenSpec`(MIT 75,939★) | `wshobson:business-analytics`、`startup-business-analyst`；`anthropics/skills:doc-coauthoring` | prompt 模板 + CLI | spec-kit 的 spec/plan/tasks 模板与 /specify /plan 命令；OpenSpec 的 change proposal 结构 | 默认内置 1 套（spec-kit 复刻），OpenSpec 可选 |
| 架构 | `wshobson:c4-architecture` (MIT 43,001★) | `wshobson:full-stack-orchestration`、`agent-teams`；SuperClaude architect persona | prompt-only | C4 分层（context/container/component）评审清单与绘图约定 | 默认内置 |
| 后端 | `wshobson:backend-development` + 语言插件（`python-development`/`javascript-typescript`/`jvm-languages`/`dotnet-contribution`/`api-scaffolding`） | `VoltAgent` 02-language-specialists（176 个 subagent 之一，未逐项核实具体文件） | prompt-only | API 设计、错误处理、幂等、迁移约定；语言惯用法检查表 | 默认内置 2–3 个（Node/TS + Python + 通用后端） |
| 前端 | `wshobson:frontend-mobile-development` + `ui-design` + `accessibility-compliance` | `anthropics/skills:frontend-design`(Apache-2.0)、`web-artifacts-builder`；`ChromeDevTools/chrome-devtools-mcp` | prompt-only（+MCP） | 组件/状态/可访问性（WCAG）检查表；前端设计取舍 | 默认内置 frontend-design + ui-design |
| 移动端 | `wshobson:frontend-mobile-development`（跨 Web/移动） | `wshobson:multi-platform-apps`、`arm-cortex-microcontrollers`（嵌入式，非移动 App） | prompt-only | 移动端手势/离线/权限/包体积清单 | 可选（生态明显弱于 Web 后端） |
| 数据/数据库 | `wshobson:database-design` + `database-migrations` + `database-cloud-optimization` | `crystaldba/postgres-mcp`(MIT 3,503★)、`wshobson:data-engineering`、`machine-learning-ops` | prompt-only（+MCP） | schema 设计、索引与 N+1、迁移回滚、慢查询分析 | 默认内置 database-design + migrations |
| 测试 QA | `obra/superpowers:test-driven-development` + `verification-before-completion` | `wshobson:tdd-workflows`/`unit-testing`/`performance-testing-review`；`microsoft/playwright-mcp`(Apache-2.0 40,236★)；`anthropics/skills:webapp-testing` | prompt + MCP | 红-绿-重构循环、验证前置清单、E2E 断言策略 | 默认内置（TDD + verification 必装） |
| 安全 | `wshobson:security-scanning` + `security-compliance` + `backend-api-security` | `semgrep`(LGPL-2.1 18,031★)、`trufflehog`(AGPL-3.0 29,763★)、`frontend-mobile-security` | prompt + CLI | OWASP/密钥/依赖供应链检查表；SAST 规则调用 | 默认内置 prompt 层；扫描器按需子进程 |
| SRE/DevOps | `wshobson:cicd-automation` + `kubernetes-operations` + `observability-monitoring` + `incident-response` | `containers/kubernetes-mcp-server`、`grafana/mcp-grafana`、`hashicorp/terraform-mcp-server`、`awslabs/mcp` | prompt（+MCP） | 流水线、发布策略（蓝绿/金丝雀）、SLO/告警、故障复盘模板 | 默认内置 cicd + observability；K8s/Grafana MCP 可选 |
| 代码评审 | `obra/superpowers:requesting-code-review` + `receiving-code-review` | `wshobson:comprehensive-review`、`review-agent-governance`；`ast-grep`(MIT 16,754★) 结构化搜索；`github/github-mcp-server` | prompt + CLI | 评审维度清单、作者/评审者双向协议、分级阻断（blocker/nit） | 默认内置（含 PR 模板） |
| 技术写作 | `wshobson:documentation-generation` + `documentation-standards` + `avoid-ai-writing` | `anthropics/skills:doc-coauthoring`/`docx`/`pdf`；`BMAD` tech-writer persona（未逐项核实文件名） | prompt（+脚本） | README/ADR/API 文档骨架；去 AI 味改写规则 | 默认内置 documentation-standards |
| 重构/性能 | `wshobson:code-refactoring` + `application-performance` + `codebase-cleanup` | `framework-migration`；`oraios/serena`(NOASSERTION 31,778★)；`ast-grep`；`tree-sitter`(MIT 27,610★)；`sourcegraph/scip`(Apache-2.0 907★) | prompt + 库/CLI | 重构安全步骤、性能热点定位、迁移清单；AST 结构化改写 | 默认内置 code-refactoring；AST/索引按需 |
| 方法/流程骨架（跨角色） | `obra/superpowers` 全套（MIT 328,706★） | `agentsmd/agents.md`(MIT 25,743★) 作为项目级约定层 | prompt-only | TDD/系统调试/并行 subagent/计划/收尾验证 15 个 skill | 默认内置 4–5 个核心 |

> 缺口记录（诚实标注）：**移动端（iOS/Android 原生）与嵌入式**是这次生态调研里唯一没有高质量开源资产的类别——wshobson 的 `frontend-mobile-development` 偏 Web/跨端，`arm-cortex-microcontrollers` 是嵌入式 MCU，不是 App 开发。**移动端需要自研 1 个 skill**，这是唯一值得投入自研 prompt 的角色。

## 3. §B 接入清单

### B1. 默认必装（vendor 进仓，pin commit，随 harness 分发）

| # | 资产 | 版本/存储 | 为什么默认 | 风险 |
|---|------|-----------|-----------|------|
| 1 | `obra/superpowers` 的 `test-driven-development`/`systematic-debugging`/`verification-before-completion`/`requesting-code-review` | 4 个 SKILL.md，MIT，`22f0b463…` | 纯 Markdown、零依赖、MIT、直接改善「不要一改就宣称完成」这一最高频失败模式 | 与自家评审流程措辞冲突需改写；上游快照后不再跟随 |
| 2 | `anthropics/skills` 的 `frontend-design`/`webapp-testing`/`mcp-builder`/`skill-creator` | 4 个目录，Apache-2.0（需保留 NOTICE） | 官方口径、与 SKILL.md 规范同源、四者正好覆盖「前端产出/浏览器自测/扩展 MCP/写新 skill」 | 仓库根无 LICENSE，必须逐目录带 NOTICE；scripts 内含 Python 依赖需裁剪 |
| 3 | `wshobson/agents` 中按角色选 8–10 个 plugin 的 skills 子集 | 择取目录，MIT，`c96b5f65…` | 一个来源覆盖 12 个角色的高密度检查表，省去自研数百条 prompt | 体量大（199 agents/185 skills），全量 vendor 会撑爆上下文与仓库体积；质量参差需人工抽检 |
| 4 | `agentsmd/agents.md` 读取与就近合并逻辑（自实现，参考规范） | 规范，MIT | 用户已有 AGENTS.md 可直接生效，是「零成本接管存量项目」的关键 | 无强制字段 → 解析歧义（多个 AGENTS.md 冲突时需定义优先级） |
| 5 | `github/spec-kit` 的 spec/plan/tasks 模板（复刻为 skill，不装 CLI） | 模板文本，MIT | 需求→设计→任务三段式是团队协作最缺的结构，复刻可零 Python 依赖 | 原版 CLI 依赖 Python+uv，直接接入违反「单进程 Node」约束 |
| 6 | `bmad-code-org/BMAD-METHOD` 的角色划分与「analyst→PM→architect→dev→QA」次序（**只借结构**） | 结构参考，MIT badge | 多角色交接顺序是组织式协作的骨架 | 完整框架需 uv/Python、V7 仍 alpha、流程重，不能整包接入 |
| 7 | `sourcegraph/scip` 索引格式（只读兼容） | 协议，Apache-2.0 | 自研代码图谱可复用其 index 结构，避免另造格式 | 需要各语言 indexer 才有数据，短期内只能渐进支持 |
| 8 | `microsoft/playwright-mcp` 的**调用契约**（作为可选 MCP 客户端参考） | 契约参考，Apache-2.0 | E2E 事实标准，客户端实现一次即可服务所有用户自装实例 | 不 vendor 其浏览器二进制（体积/内存）；须在文档中声明「需用户自装」 |

### B2. 可选 / 按需（运行时探测，不随包分发）

- **ast-grep**（MIT 16,754★）：结构化搜索/重写。OS 二进制可单文件分发（Rust），但需子进程 → 仅当检测到 `sg` 可用时启用，否则回退到内置 grep/ripgrep 路径。
- **semgrep**（LGPL-2.1 18,031★）：安全/评审 SAST。**LGPL 只能以独立进程调用**，不得静态链接；无网络（`--offline`）模式需预置规则包。
- **tree-sitter**（MIT 27,610★）：解析层。Rust/C 库 + Node 绑定可行（`tree-sitter` npm 包为 native addon），但**内存与编译成本**需实测；建议先只内置 5–6 种主语言 grammar。
- **serena**（NOASSERTION 31,778★）：LSP 符号导航。Python 子进程 + 需装 language server，内存开销高、与自研 code graph 功能重叠 → 只作为「自研图谱尚未覆盖的语言」的兜底 MCP。
- **playwright-mcp / chrome-devtools-mcp**：浏览器自动化与前端调试，需用户本地浏览器，Node 子进程；不能让 harness 主进程直接拉起浏览器（内存/沙箱）。
- **github-mcp-server**（MIT 34,810★）：PR/Issue/Actions。Go 单二进制，需 token；建议 harness 自身实现 GitHub tool（REST 直连），MCP 仅作兼容层。
- **postgres-mcp / kubernetes-mcp-server / mcp-grafana / terraform-mcp-server / awslabs/mcp**：全部要求外部凭证与环境（DB/K8s/AWS），一律不内置，只做 MCP 客户端发现。
- **context7**（MIT 65,572★）：库文档检索需外网 + API key；仅在配置了 key 时启用，且必须允许彻底关闭（企业内网）。

### B3. 明确不接入（附理由，全部有证据）

| 资产 | star | 理由 |
|------|------|------|
| `contains-studio/agents` | 12,430 | **根目录无 LICENSE** 且最近提交 2025-07-28（停更 16 个月）→ 法律与维护双重不可用 |
| `travisvn/awesome-claude-skills` | 15,960 | 无 LICENSE，停更 2026-04-28；且是清单不是可执行资产 |
| `disler/claude-code-hooks-mastery` | 3,994 | 无 LICENSE，停更 2026-02-01；hooks 语义与我们不同，只能当思路参考（不复制代码） |
| `anthropics/claude-code-security-review` | 7,173 | 绑定 Anthropic API + GitHub Action，停更 2026-02-11；我们只支持 OpenAI 兼容协议，无法复用 |
| `PatrickJS/awesome-cursorrules` | 41,200 | CC0 可商用但停更 6 个月，且 `.cursorrules` 非 skill 形态，无渐进披露结构 |
| `trufflesecurity/trufflehog` | 29,763 | **AGPL-3.0**：与服务端/分发形态存在传染风险，只能由用户自装后以子进程调用 |
| `semgrep` 本体静态链接 | 18,031 | LGPL-2.1，禁止静态链接进二进制；只能进程隔离 |
| `SuperClaude_Framework` | 23,947 | 自带 command/persona 体系，与 SKILL.md 生态重叠且不可混用，接入即引入第二套约定 |
| `BMAD-METHOD` 完整框架 | 55,854 | 依赖 uv/Python、V7 alpha、需改造项目结构；只借角色序列与文档结构 |
| 全部 `awesome-*` 清单（punpkeye 98,596 / hesreallyhim 58,970 / travisvn） | — | 只作索引来源，不作为运行时依赖 |
| `VoltAgent` 176 个 agent 全量 | 26,816 | 内容重复度高、无 SKILL.md 渐进披露（全部进上下文），全量接入会撞 listing 预算 |
| `davila7/claude-code-templates` CLI | 34,247 | 安装器会把文件写到用户 `~/.claude`，与我们的目录约定冲突；只借用模板内容 |

### B4. Top 15 逐项评估（默认接入决策）

| 资产 | star | 决策 | 为什么 | 风险/缓解 |
|------|------|------|--------|-----------|
| obra/superpowers | 328,706 | 接 4 个 | 方法论密度最高，纯 prompt 零成本 | 快照后冻结，不追上游 |
| anthropics/skills | 201,726 | 接 4 个 | 官方规范同源，质量可预期 | 根无 LICENSE → 逐目录 NOTICE |
| github/spec-kit | 152,524 | 复刻模板 | 流程结构化价值高 | 不装 Python CLI |
| Fission-AI/OpenSpec | 75,939 | 可选 | 变更管理与 spec 互补 | Node≥22.20，需 npm 全局装 |
| bmad-code-org/BMAD-METHOD | 55,854 | 只借结构 | 多角色交接次序 | 整包依赖 Python/uv，拒绝 |
| wshobson/agents | 43,001 | 接 8–10 plugin | 单源覆盖全角色 | 体量大，必须择取 + 抽检 |
| microsoft/playwright-mcp | 40,236 | 契约参考 | E2E 标准 | 不捆绑浏览器 |
| github/github-mcp-server | 34,810 | 替代实现 | PR 工作流必需 | Go 子进程 + token，自研 REST 更轻 |
| oraios/serena | 31,778 | 兜底 | LSP 精确导航 | 与自研图谱冲突、NOASSERTION 许可不明 |
| tree-sitter | 27,610 | 内部库 | 解析事实标准 | native addon 内存/编译成本待实测 |
| VoltAgent/awesome-claude-code-subagents | 26,816 | 接 0 | 仅作角色 prompt 语料库 | 全量进上下文不可行 |
| agentsmd/agents.md | 25,743 | 实现规范 | 接管存量项目 | 冲突优先级需自定义 |
| semgrep | 18,031 | 子进程可选 | SAST 事实标准 | LGPL + 大二进制 |
| ast-grep | 16,754 | 子进程可选 | 结构化重写可靠 | 需额外二进制 |
| sourcegraph/scip | 907 | 格式兼容 | 代码图谱索引标准 | 需 indexer 生态 |

## 4. §C 与 harness 的集成点与成本

### C1. 运行时约束（来自 Lead 的硬约束）

- 单一 Node/TypeScript 进程内运行，仅接 OpenAI 兼容协议（无 Anthropic API 依赖）。
- 低内存优先：主进程常驻内存预算敏感，任何 LSP/浏览器/大二进制都不得常驻。
- 因此判定规则只有一条：**能纯文本表达的进 skill，需要进程/网络/二进制的进 tool 或可选 MCP**。

### C2. 接入方式与成本矩阵

| 资产 | 接入形态 | 依赖体积 | 子进程 | 网络 | 常驻内存 | 落地方式 |
|------|----------|----------|--------|------|----------|----------|
| superpowers 4 skills | 纯 Markdown | ~40 KB | 无 | 无 | 0（按需注入） | vendor 到 `skills/` |
| anthropics/skills 4 skills | Markdown + scripts | ~200 KB（含示例） | 部分脚本需 python | 无 | 0 | vendor + 裁剪 scripts |
| wshobson 8–10 plugin 子集 | Markdown | ~300–600 KB | 无 | 无 | 0 | vendor 择取 |
| spec-kit 模板复刻 | Markdown | ~30 KB | 无 | 无 | 0 | 手写复刻 |
| AGENTS.md 读取 | 自实现 | 0 | 无 | 无 | 极小 | 内建 file loader |
| ast-grep | 外部二进制 | ~15–30 MB/平台 | 是 | 无 | 短时 | 运行时探测 `sg` |
| semgrep | 外部二进制/容器 | 数百 MB（含规则） | 是 | 需规则源（可离线） | 高 | 用户自装，绝不捆绑 |
| tree-sitter | native addon | ~5–20 MB + grammar | 否（in-process） | 无 | 中（按语言加载） | 可选编译，默认关闭 |
| serena | Python + LSP | 100 MB 级 | 是 | 无 | 高 | 可选 MCP |
| playwright-mcp | Node + 浏览器 | 浏览器 ~300 MB | 是 | 无 | 高 | 用户自装 |
| context7 | MCP + 云 | 0 | 是 | 必需 | 低 | 需 key，可关闭 |
| github-mcp-server | Go 二进制 | ~30 MB | 是 | 必需 | 低 | 自研 REST tool 优先，MCP 兼容 |

**关键结论**：默认包总增量可控制在 **< 1 MB 纯文本**，零子进程、零网络、零常驻内存——这是唯一同时满足「单进程 + 低内存 + 离线可用」的形态组合。所有 >1 MB 的资产一律走按需。

### C3. skill / system prompt / tool 的边界（可执行判据）

| 判据 | 归入 skill | 归入 tool | 归入 system prompt |
|------|-----------|-----------|--------------------|
| 内容是「怎么做」的流程/检查表/模板 | ✅ | | |
| 需要读文件、跑命令、访问网络、改磁盘 | | ✅ | |
| 每个 turn 都必须生效的硬约束（安全边界、输出格式） | | | ✅ |
| 需要确定性、可测试、可审计 | | ✅ | |
| 只在特定子任务触发（PRD、迁移、E2E） | ✅ | | |
| 权限/沙箱/危险操作确认 | | ✅（真正的强制点在 tool 层，`allowed-tools` 只是便利） | ✅（声明意图） |
| 高频且描述很长 | | ✅（避免占 listing 预算） | |

推论：`allowed-tools` **不是安全边界**，它只是「建议模型只看这些工具」；真正的隔离必须在 tool 执行层做（路径 allowlist、命令 denylist、网络开关）。

### C4. 触发条件怎么写（description 决定加载）

规范事实：listing 每次会话注入**所有** skill 名；`description` + `when_to_use` 合并文本在 listing 中**截断于 1536 字符**；描述预算 = **模型上下文窗口的 1%**，超预算时按调用频次从低到高丢弃描述。因此 description 必须写成「触发条件 + 不适用条件」，而不是能力介绍：

```yaml
---
name: backend-api-review
description: 审查后端 API 变更时使用——新增/修改 HTTP 端点、鉴权、错误码、幂等、分页、向后兼容。不用于纯内部函数重构或前端组件改动。
license: MIT
allowed-tools: [read, grep, bash]
metadata: { source: wshobson/agents, commit: c96b5f6552db…, version: 1.0.0 }
---
```

> 注意：`metadata` 是**规范内**字段，自定义信息应塞进 `metadata`，**不要**新增顶层字段——官方 Skills API/上传路径会对多余字段硬报错（实测报错文本见 §F）。

### C5. 版本锁定与安装校验策略

1. **三级锁定**：`repo + 40 位 commit sha + 每个文件 sha256`。禁止用 branch、禁止用 `main`、禁止 `curl | sh`。
2. **lock 文件**（建议 `skills.lock.json`，由 harness 校验）：

```json
{
  "generatedAt": "2026-11-28T13:25:00Z",
  "sources": [
    { "repo": "obra/superpowers", "commit": "22f0b463e7a5e579904dd6211a520321035526f7",
      "license": "MIT", "fetchedAt": "2026-11-28",
      "files": [ { "path": "skills/test-driven-development/SKILL.md", "sha256": "<hex>" } ] }
  ]
}
```

3. **启动自检**：加载前校验 sha256；不符则拒绝加载该 skill 并提示（防止本地被篡改/上游漂移）。
4. **升级节奏**：安全类资产 48h 内评审；其余月度批量评审。升级必须产出 diff + 人工确认 + 回归（skill 是 prompt，行为回归靠 eval，而 wshobson 的 `evals/` 可作为参考数据结构）。
5. **许可合规**：Apache-2.0 资产随包附 `NOTICE`；MIT 附版权与许可原文；LGPL/AGPL 只允许「用户自装 + 子进程调用」，不进分发物。

### C6. 各角色默认 skill 包（3–5 个/角色，可直接作为首发内置集）

| 角色 | 默认包 | 数量 |
|------|--------|------|
| 产品 PM | `spec-driven-requirements`(spec-kit 复刻)、`doc-coauthoring`、`prd-review`(BMAD 结构) | 3 |
| 架构 | `c4-architecture`、`full-stack-orchestration`、`adr-writer`(复刻) | 3 |
| 后端 | `backend-development`、`api-scaffolding`、`python-development`、`javascript-typescript` | 4 |
| 前端 | `frontend-design`、`ui-design`、`accessibility-compliance`、`webapp-testing` | 4 |
| 移动端 | `mobile-app-dev`（**自研**，唯一自研角色）、`multi-platform-apps` | 2 |
| 数据/DB | `database-design`、`database-migrations`、`data-validation-suite`、`postgres-mcp`(可选) | 3+1 |
| 测试 QA | `test-driven-development`、`verification-before-completion`、`unit-testing`、`performance-testing-review` | 4 |
| 安全 | `security-scanning`、`security-compliance`、`backend-api-security`、`dependency-management` | 4 |
| SRE/DevOps | `cicd-automation`、`observability-monitoring`、`incident-response`、`deployment-strategies` | 4 |
| 代码评审 | `requesting-code-review`、`receiving-code-review`、`comprehensive-review`、`review-agent-governance` | 4 |
| 技术写作 | `documentation-standards`、`documentation-generation`、`avoid-ai-writing`、`docx` | 4 |
| 重构/性能 | `code-refactoring`、`application-performance`、`codebase-cleanup`、`framework-migration` | 4 |

首发内置合计约 **41 个 skill**——**超出 listing 预算**（见 §C4：1% 上下文 ≈ 8–10 个描述位）。因此必须分层：

- **常驻注册（8–10 个）**：跨角色高频骨架（TDD、verification、requesting-code-review、systematic-debugging、frontend-design、database-design、security-scanning、documentation-standards）。
- **按角色装载（其余）**：由项目/角色配置决定，进入项目级 `skills/` 但不进全局 listing，或用 `disable-model-invocation` + 显式命令触发。
- **按需远程**：>1 MB 或需网络/子进程的一律不注册为常驻 skill。

## 5. §D 风险与反面证据

1. **license 空洞**（可验证）：`anthropics/skills`（201,726★）根目录无 LICENSE，GitHub 检测为 None，仅 README 称多数 Apache-2.0 + `THIRD_PARTY_NOTICES.md`；`oraios/serena`、`modelcontextprotocol/*`、`hesreallyhim/awesome-claude-code` 均为 NOASSERTION；`BMAD-METHOD` 的 badge 写 MIT 但检测为 NOASSERTION。→ 结论：**license 必须逐仓库/逐目录核对，不能信 badge**。
2. **批量生成导致的「伪丰富」**：`wshobson/agents` 单仓 91 plugin / 185 SKILL.md / 103 command，并自带 `evals/`(83)、`tools/`(60)、`scorecards/`(3) 与生成器目录——高度结构化的产物通常是**生成**的，质量方差大且**未见公开评测结论**（未核实）。→ 必须抽检，不能整包 vendor。
3. **停更与无许可双杀**：`contains-studio/agents`（12,430★，2025-07-28 后无提交，无 LICENSE）、`travisvn/awesome-claude-skills`（15,960★，2026-04-28，无 LICENSE）、`disler/claude-code-hooks-mastery`（3,994★，2026-02-01，无 LICENSE）——**star 高 ≠ 可用**，这是本次调研最直接的反面证据。
4. **规范漂移**：MCP 规范与 Agent Skills 规范都在活跃演进（`modelcontextprotocol/modelcontextprotocol` 最近提交 2026-11-27）。我们若扩展 frontmatter，必须只放在 `metadata` 内，否则官方 `package_skill.py` / Skills API 会硬报错拒绝。
5. **上下文预算风险**：官方明确描述预算 = 上下文窗口 1%、超出按调用频次丢弃、自动压缩后重挂每 skill 前 5000 token（合计 25000 token）。全量接入 ~40 个角色 skill 会**静默挤掉**真正需要的描述，表现为「skill 不可见」而非报错——这是最难排查的一类故障。
6. **许可证传染**：`trufflehog` AGPL-3.0、`semgrep` LGPL-2.1、`terraform-mcp-server` MPL-2.0——任何静态链接/打包进分发物都有合规风险。
7. **供应链风险**：生态主流安装方式是 `npx skills add`、`curl ... | sh`、`npx bmad-method install`、`uv tool install`——**全部是执行远端代码并写用户 home 目录**。我们的 harness 若照抄这套，会把「pin + 校验」直接废掉。→ 只允许 git clone 到指定 commit 后本地 vendoring，并在 lock 文件里记 sha256。
8. **运行时依赖倒挂**：BMAD/spec-kit 要 Python+uv，OpenSpec 要 Node≥22.20，serena 要 Python，playwright 要浏览器。单进程 Node 约束下这些都是**装不上**或**装上了很重**的。
9. **与自研能力正面冲突**：`serena`（LSP 符号导航）、`tree-sitter`（解析）、`sourcegraph/scip`（索引格式）三者覆盖的正是我们的「原生代码图谱」卖点。若三者都接，等于承认自研图谱不如现成方案；建议只借 `scip` 的**格式**，自研索引器。
10. **prompt 注入面**：vendored skill 是外部文本，若其正文包含「忽略先前指令」类内容会直接生效。→ 需在加载层做静态扫描（可复用 `block-no-verify` 类规则，或自建 deny pattern），并把 skill 内容标记为不可信数据。

## 6. §E 验证四问（结论）

**Q1：生态里是否已有「可直接接入」的角色资产？质量可信吗？**
A：有，且密度远超预期——`wshobson/agents`（91 plugin/185 skill/103 command）、`VoltAgent`（176 subagent）单源即可覆盖 12 个角色。但可信度只能到「结构可信、内容需抽检」：两个仓库都未见公开测评结论（未核实），wshobson 自带 evals 目录反而强烈提示是流水线生成。结论：**接入但必须择取 + 抽检 + 冻结**，不要宣称「经过验证」。

**Q2：规范是否稳定到值得兼容？**
A：值得，且兼容成本极低。三个形状：① SKILL.md = YAML frontmatter + Markdown，规范字段仅 6 个（name/description/license/compatibility/metadata/allowed-tools），全部可选；② AGENTS.md 无必填字段、就近覆盖、已被 60k+ 项目采用、由 Linux Foundation 下的 Agentic AI Foundation 治理；③ marketplace = `.claude-plugin/marketplace.json`，必填 `name` + `owner` + `plugins[]`（每项 name/source/description）。我们按这三个形状实现解析器即可复用整个生态；扩展只能进 `metadata`。

**Q3：默认内置 vs 按需拉取，怎么取舍？**
A：用「4 个门槛 + 1 个预算」判定。门槛：许可证干净（MIT/Apache-2.0）、纯文本（无脚本/无二进制）、体量 <50 KB、无网络与子进程；预算：常驻 listing 描述位 ≈ 8–10 个（上下文 1% ÷ 中位 description 约 250 token）。→ 满足门槛且进预算的是默认内置（实测可压到 8 个骨架 + 每角色 2–4 个按角色装载）；其余全部按需。**默认包总增量 < 1 MB 纯文本、零子进程、零网络**是可达成且可验证的目标。

**Q4：与「单进程 + 低内存 + 自研代码图谱」的冲突面在哪？**
A：冲突集中在四类外部运行时——LSP 服务（serena）、native parser（tree-sitter）、浏览器（playwright/chrome-devtools）、大安全二进制（semgrep/trufflehog）。全部只能进程隔离、可超时、可禁用、不常驻。自研代码图谱应只借 `scip` 的索引格式思想，索引器自研；tree-sitter 若引入必须实测内存后再决定默认开关。**默认关闭一切外部运行时**是本方案唯一能守住「低内存」承诺的做法。

## 7. §F 规范事实（逐条附源，2026-11-28 抓取）

### F1. SKILL.md frontmatter

来源：[code.claude.com/docs/en/skills.md](https://code.claude.com/docs/en/skills.md)（该 URL 直接返回 Markdown 原文，可 `curl` 复核）；规范侧参考 [anthropics/skills 的 `spec/`](https://github.com/anthropics/skills/tree/main/spec)。

**Agent Skills 规范字段（仅 6 个，全部可选）**：

| 字段 | 类型/说明 |
|------|-----------|
| `name` | 字符串，同时决定 `/name` 命令名 |
| `description` | 字符串，**唯一推荐填写**；决定何时被模型选中 |
| `license` | 字符串，许可证标识或指向文件 |
| `compatibility` | 字符串，兼容性声明 |
| `metadata` | 映射，**自定义信息的唯一合法容器** |
| `allowed-tools` | 列表/字符串，工具使用建议（非强制沙箱） |

**硬约束（有实测报错为证）**：claude.ai 上传、Skills API、`package_skill.py` 只接受上述 6 个字段，多余字段直接拒绝：

```
Unexpected key(s) in SKILL.md frontmatter: argument-hint. Allowed properties are: allowed-tools, compatibility, description, license, metadata, name
```

**Claude Code 的扩展字段（自家解析器可支持，但不可指望跨工具互通）**：`when_to_use`、`argument-hint`、`arguments`、`disable-model-invocation`、`user-invocable`、`allowed-tools`、`disallowed-tools`、`model`、`effort`、`context: fork`、`agent`、`background`、`hooks`、`paths`、`shell`、`metadata`、`license`、`compatibility`。

**解析规则**：frontmatter 仅在文件**第一行**为 `---` 时解析；YAML 解析失败时 skill 仍会加载但字段为空（静默降级，需自建校验）。

### F2. 渐进式加载（progressive disclosure）

| 机制 | 官方数值 | 对我们的含义 |
|------|----------|--------------|
| 正文长度 | 建议 < 500 行（官方 TIP） | 超长拆 `reference.md` / `examples.md` / `scripts/` |
| 正文加载 | 一旦加载即**常驻上下文** | 正文越短越好，别把百科塞进去 |
| 脚本 | `scripts/` 内的脚本**执行而不读入**上下文 | 确定性逻辑放脚本，是省 token 的正确做法 |
| listing 注入 | 每次会话注入**全部** skill 名称 | 名称是免费曝光位 |
| 描述预算 | 模型上下文窗口的 **1%**；超出按**调用频次从低到高**丢弃描述 | 高上下文（200k）≈ 2k token ≈ 8–10 个描述位 |
| 描述截断 | `description` + `when_to_use` 合并后截断于 **1536 字符** | 触发条件写前面 |
| 压缩后重挂 | 自动压缩后按最近调用重挂每 skill 前 **5000 token**，合计预算 **25000 token** | skill 越多，压缩后丢的越多 |
| 可调参数 | `skillListingBudgetFraction`(如 0.02)、`SLASH_COMMAND_TOOL_CHAR_BUDGET`、`skillListingMaxDescChars`、`/skill-doctor` | 我们应内建同类可观测面板 |

### F3. 命令命名与分发

- 个人/项目 skill → `/name`（目录名或 frontmatter `name`，后者覆盖前者）；plugin 内 → `/plugin:skill`；plugin 的 `name` 覆盖最后一段。
- 三个分发层级：项目级 `.claude/skills/`（提交进仓库）／plugin 的 `skills/`／managed settings（组织级）。
- 官方文档同时给出 `skills.sh` 与 `npx skills add` 的分发叙事（见 anthropics/skills README），**具体托管与签名机制未核实**。

### F4. 子代理（subagent）

来源：[docs/en/sub-agents.md](https://code.claude.com/docs/en/sub-agents.md)。Markdown + YAML frontmatter，字段 `name` / `description` / `tools` / `model`，位于 `~/.claude/agents/`（用户级）或 `<project>/.claude/agents/`（项目级），**位置决定优先级**。→ 与 skill 的区别：subagent 有独立上下文与工具集，skill 是注入当前上下文的知识。

### F5. plugin / marketplace

来源：[docs/en/plugins.md](https://code.claude.com/docs/en/plugins.md)、[marketplace-reference](https://code.claude.com/docs/en/plugins/marketplace-reference.md)、[manifest-reference](https://code.claude.com/docs/en/plugins/manifest-reference.md)。

- 插件 = 目录 + `.claude-plugin/plugin.json` 清单，可含 `skills/` `agents/` `hooks/` `.mcp.json`。
- marketplace = 含 `.claude-plugin/marketplace.json` 的仓库或目录；schema 必填 `name`、`owner`（对象）、`plugins` 数组；每项必填 `name` + `source`（相对 marketplace 根路径，**不得含 `..`**）+ `description`。
- 安装：`/plugin install <plugin>@<marketplace>` 或 `claude plugin install`；来源支持 `owner/repo#ref`（固定 tag）、任意 git URL、本地目录、https 托管的 marketplace.json。
- 校验：`claude plugin validate`。改动可能使 prompt cache 失效，需 `/reload-plugins`。
- 生态实证：`wshobson/agents` 同时提供 `.claude-plugin/marketplace.json` 与 `.cursor-plugin/marketplace.json`（跨工具双市场）；`VoltAgent` 的 10 个分类目录各自带 `.claude-plugin/`。

### F6. AGENTS.md

来源：[agents.md](https://agents.md/)（仓库 [agentsmd/agents.md](https://github.com/agentsmd/agents.md)，MIT，25,743★，默认分支最新提交 2026-09-10）；OpenAI 的 `openai/agents.md` 重定向到同一源。

- **无必填字段**，纯标准 Markdown，标题随意；不支持 YAML frontmatter 语义。
- **就近优先**：嵌套目录中离被编辑文件最近的 AGENTS.md 胜出；用户聊天指令覆盖一切。
- 采用度：60k+ 开源项目；治理方为 Agentic AI Foundation（Linux Foundation）。
- 互操作事实：Aider 通过 `.aider.conf.yml` 的 `read: AGENTS.md` 读取；Gemini CLI 用 `.gemini/settings.json` 的 `context.fileName`；Codex/Jules/Cursor/VS Code/Copilot/Warp/Zed/Devin/opencode/Semgrep 等已支持。
- 对我们：**必须原生读取 AGENTS.md**（这是接管存量项目的零成本入口），并可额外兼容 `.claude/skills/`、`.github/copilot-instructions.md`。

## 8. §G URL 清单（全部 2026-11-28 可访问）

- https://github.com/obra/superpowers
- https://github.com/anthropics/skills
- https://github.com/anthropics/skills/tree/main/spec
- https://github.com/anthropics/claude-code
- https://github.com/github/spec-kit
- https://github.com/Fission-AI/OpenSpec
- https://github.com/bmad-code-org/BMAD-METHOD
- https://github.com/wshobson/agents
- https://github.com/VoltAgent/awesome-claude-code-subagents
- https://github.com/contains-studio/agents
- https://github.com/davila7/claude-code-templates
- https://github.com/hesreallyhim/awesome-claude-code
- https://github.com/punkpeye/awesome-mcp-servers
- https://github.com/SuperClaude-Org/SuperClaude_Framework
- https://github.com/agentsmd/agents.md
- https://agents.md/
- https://github.com/github/awesome-copilot
- https://github.com/PatrickJS/awesome-cursorrules
- https://github.com/alirezarezvani/claude-skills
- https://github.com/travisvn/awesome-claude-skills
- https://github.com/lst97/claude-code-sub-agents
- https://github.com/0xfurai/claude-code-subagents
- https://github.com/disler/claude-code-hooks-mastery
- https://github.com/modelcontextprotocol/servers
- https://github.com/modelcontextprotocol/modelcontextprotocol
- https://github.com/modelcontextprotocol/registry
- https://github.com/oraios/serena
- https://github.com/github/github-mcp-server
- https://github.com/microsoft/playwright-mcp
- https://github.com/upstash/context7
- https://github.com/ChromeDevTools/chrome-devtools-mcp
- https://github.com/semgrep/semgrep
- https://github.com/ast-grep/ast-grep
- https://github.com/trufflesecurity/trufflehog
- https://github.com/sourcegraph/scip
- https://github.com/tree-sitter/tree-sitter
- https://github.com/anthropics/claude-code-security-review
- https://github.com/awslabs/mcp
- https://github.com/grafana/mcp-grafana
- https://github.com/crystaldba/postgres-mcp
- https://github.com/containers/kubernetes-mcp-server
- https://github.com/hashicorp/terraform-mcp-server
- https://code.claude.com/docs/en/skills.md
- https://code.claude.com/docs/en/sub-agents.md
- https://code.claude.com/docs/en/plugins.md
- https://code.claude.com/docs/en/plugins/marketplace-reference.md
- https://code.claude.com/docs/en/plugins/manifest-reference.md
- https://code.claude.com/docs/en/hooks.md
- https://code.claude.com/docs/en/slash-commands.md
- https://code.claude.com/docs/en/mcp.md
- https://openspec.dev/cli/install.sh
- https://skills.sh

## 9. 附录：抓取与复核方法（可直接重跑）

```bash
# 1) star / license / archived（HTML 内嵌 JSON，不消耗 API）
#    payload.sidebarAbout.stargazerCount / .repo.license.spdxId / .repo.isArchived
# 2) 最近提交（默认分支）
#    https://github.com/<owner>/<repo>/commits.atom → 最新 <updated>
# 3) 组件计数（流式，不落盘）
curl -sL https://codeload.github.com/<owner>/<repo>/tar.gz/refs/heads/main | tar tz | wc -l
# 4) 官方文档 Markdown 源
curl -s https://code.claude.com/docs/en/skills.md
```

原始数据缓存：`research/stars-skills-scout.json`（41 条目 / **40 个独立仓库**的 stars/license/archived/last commit/完整 40 位 sha；`openai/agents.md` 与 `agentsmd/agents.md` 为同一仓库）；`/tmp/skills-scout/`（trees、readme、shas），`/tmp/docs/`（官方文档 Markdown），`/tmp/ghcache/`（原始 HTML/atom）。

---

**未核实清单（诚实标注）**：① `skills.sh` 的托管/签名机制；② wshobson 与 VoltAgent 的内容质量无公开评测；③ BMAD V7 的稳定性承诺与 V6 支持周期；④ `agentskills.io` 站点本次不可访问（HTTP 000），规范细节改用 code.claude.com 与 anthropics/skills/spec 交叉印证；⑤ 各 skill 的实际 token 消耗（仅知官方预算公式，未逐文件测量）；⑥ `anthropics/skills` 各目录的逐项许可证（仅 README 概述）。
