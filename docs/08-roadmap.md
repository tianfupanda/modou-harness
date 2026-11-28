# 08 实施路线与最小代码预算

> 图：`diagrams/08-roadmap.puml`（M0–M5 甘特图）
> 目标：用**最少的代码**换**可验证的能力**。每个里程碑都有可运行的产物和退出标准，不做"先搭框架后填功能"。

## 1. 总体策略

- **一条竖切先跑通**：M1 就交付"能在一个真实仓库里改一个文件并通过测试"的端到端 CLI，而不是先写 12 个模块的骨架。
- **图谱早于组织**：图谱是单人也能验证的能力；组织是放大器，底座不稳时放大的是混乱。
- **每个里程碑可 dogfood**：用 Modou 改 Modou 自己的代码，从 M1 开始。
- **LOC 预算即设计约束**：超预算先砍功能，不砍验证。

## 2. 里程碑

### M0 基线（1 周）
产物：
- 仓库骨架（`package.json`、`tsconfig`、`vitest`、CI）；
- `scripts/bench/run.sh` 空跑通，产出 JSON；
- 架构决策记录（ADR-001 单进程、ADR-002 图谱嵌入、ADR-003 仅 OpenAI 兼容、ADR-004 不 vendor 全量 skill）；
- codegraph pin 1.6.5 并跑通 `init/index/explore`；
- 平台基线：Ubuntu 24.04 + Node 24，CI 仅 Linux（Q1 已拍板）。

退出标准：`modou doctor` 能报告 Node 版本、codegraph 版本、SQLite 版本、内存基线；CI 绿。

### M1 竖切（3 周）——"能改一个文件"
范围：cli、session、model（OpenAI 兼容）、tools（file_read/edit/write、shell、test）、graph（explore/read 等价）、最小 TUI/流式输出。
不做：多 agent、skill 运行时、trace/impact、eval。
退出标准：
- 在 3 个真实 TS 仓库完成"改一个函数并通过测试"任务 ≥ 8/10；
- `modou --version` ≤ 80ms，空会话 RSS ≤ 120MB；
- 工具调用有硬顶与结构化错误；
- 证据包（run.json）落盘。

### M2 图谱检索协议（3 周）
范围：trace/impact/search、GraphToolResult 信封、R1–R6、去重与折叠、coverage/coverage_gap、Framework Pack（先 Express/NestJS/React）。
退出标准：
- A/B：B 臂相对 A 臂文件读取 −60%、grep −50%、token −35%（N=4 中位数）；
- 残余上下文 ≤ 1.3× 基线；
- 图正确性 precision ≥ 0.95 / recall ≥ 0.85（TS 200 符号）；
- explore p95 ≤ 120ms（M 仓库）。

### M3 组织与门禁（4 周）
范围：任务 DAG、租约、handoff、7 门禁、Architect/Implementer/Verifier/Reviewer/Integrator 五角色、事件邮箱、预算熔断。
退出标准：
- org 集 12 任务解决率 ≥ 60%，一次通过率 ≥ 60%；
- 越界改动 0；写冲突 ≤ 0.2/任务；
- 每接受任务成本 ≤ 单 agent 1.6×；可并行任务墙钟 ≤ 0.8×；
- 熔断/降级路径有测试。

### M4 Skill 与评测（2 周）
范围：SKILL.md 加载器、9 个内置 skill、skill A/B、modou-bench（smoke 12 + core 60）、官方 harness 接入（SWE-bench 子集）。
退出标准：
- 内置 skill 触发准确率 ≥ 90%；
- 有/无 skill 对比达标（≥10 个百分点才保留）；
- core 集可一键复跑并产出报告。

### M5 性能与发布（2 周）
范围：性能门禁、低配机验证、npm provenance、SBOM、文档、`modou eval` 报告、Windows 评估（先出调研不承诺）。
退出标准：
- 06 章全部目标达标或书面降级；
- 第三方复跑一次；
- 发布 0.1.0（npm + GitHub release + 证据包）。

## 3. 最小代码预算（总计约 7,700 行）

| 模块 | LOC | 内容 | 为什么不是更多 |
|---|---:|---|---|
| cli | 600 | 参数解析、子命令、TUI 流式、退出码 | 不引 TUI 框架；不实现主题/插件 |
| session | 500 | 会话状态机、jsonl、恢复 | 不做多会话同步 |
| model | 700 | OpenAI 兼容 client、流式、重试、计费、tool-call 适配 | 不做 provider 抽象矩阵 |
| context | 700 | L0–L4 组装、预算、账本、折叠 | 不做向量检索 |
| graph | 900 | codegraph 适配、5 工具、coverage、新鲜度 | 不重写解析器 |
| tools | 1200 | 11 个工具 + schema + 截断 + 错误 | 不做通用插件系统 |
| org | 900 | 任务 DAG、租约、邮箱、门禁、角色 | 不做可视化编排器 |
| skills | 300 | frontmatter 解析、选择、预算 | 不做市场/远程安装 |
| verify | 500 | 验收执行、证据包、rubric 计算 | 不接 10 个 CI 系统 |
| store | 500 | SQLite schema、迁移、查询 | 不用 ORM |
| observe | 300 | 事件、日志、指标 | 不接 OTel 全家桶（留 hook） |
| eval | 600 | bench 驱动、报告、对比 | 不做 Web dashboard |
| **合计** | **~7,700** | | |

规则：
1. 新增抽象必须有两个真实调用点，否则内联。
2. 每个模块有 LOC 上限，CI 检查；超 ±15% 需 ADR。
3. 测试代码不计入上限，但测试必须覆盖验收路径。
4. 依赖新增需 PR 说明 + 体积检查。

## 4. 关键路径与依赖

~~~text
M0 ──► M1（竖切）──► M2（图谱协议）──► M3（组织）──► M4（skill/eval）──► M5（发布）
          │                 │                 │
          └── bench 基线 ────┴── 图正确性 ─────┴── org 指标
~~~

- 关键路径是 M1→M2：图谱检索质量决定后面所有指标；M2 不达标不进 M3。
- 可与 M3 并行：M4 的 eval 框架（先写 bench 驱动，不等 skill）。
- 外部依赖：codegraph 版本（pin）、模型 provider（至少 2 家可切换）、Node 22.5+。

## 5. 人力与分工（1 人 + agent 团队）

| 阶段 | 人 | agent |
|---|---|---|
| M0–M1 | 架构/关键代码/评审 | Implementer 并行写工具与测试；Verifier 独立跑 |
| M2 | 协议设计/图正确性 | 多仓库 A/B 执行、数据整理 |
| M3 | 组织规则/仲裁 | 角色实现 + 门禁测试 |
| M4–M5 | 发布/性能 | bench 执行、文档、回归 |

## 6. 明确不做（本期）

- Web UI / 云端同步 / 团队协作服务端；
- 插件市场与远程 skill 安装（只留格式兼容）；
- 向量检索与 embedding 索引（实验开关也不做，留 ADR）；
- 多 provider 原生适配（只做 OpenAI 兼容）；
- 三平台同步首发（Q1 已拍板：**只发 Linux**，macOS 次里程碑，Windows 仅兼容性调研）；
- 自研 parser / 自建图数据库 / 自研 LSP；
- 自动合并到主分支（必须人工 approve）。

## 7. 预算与时间

- 12–13 周（单人 + agent 加速），代码 ~7,700 行，测试 ~3,000 行。
- 模型成本：开发期自用 + eval，预留 $300–$600（core 集每次约 $8–15，跑 30 次）。
- 硬件：现有机器足够；低配机借用或 CI runner。
- 风险缓冲：每里程碑 +20% 时间；M2 若 A/B 不达标，回到 M1 修检索而不是硬上组织。
