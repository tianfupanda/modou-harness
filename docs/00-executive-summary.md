# 00 执行摘要：墨斗 Modou —— 以代码图谱定线、以角色组织施工的 CLI 编程 harness

> 一句话：**让 agent 先"看懂结构"再动手，让多个角色在"写域隔离 + 独立验证"下并行，最终交付可复跑的代码改动。**
> 本仓库只做方案，不含实现。

## 1. 问题

现有 CLI 编程 agent（Claude Code、Codex CLI、Aider、Cline 等）普遍是"边 grep 边猜"：
- 检索靠文本匹配，跨文件调用链靠模型脑补 → 读得多、token 贵、改错文件；
- 多 agent 要么没有，要么自由聊天 → 成本翻倍、互相确认同错；
- 角色 prompt 与 skill 各自为政，没有门禁与证据，交付靠"agent 说好了"。

## 2. 方案（Modou）

三层结构，每层都有可验证的产出：

1. **代码图谱层（经线）**：内嵌 colbymchenry/codegraph（79,006★，MIT，1.6.5），用 SQLite 图 + FTS5 + tree-sitter/Rust kernel，把"文件检索"换成"符号/调用链/blast radius 检索"。
   - 5 个检索工具：`modou_explore / trace / impact / read / search`；
   - 6 条不变式：Read 等价、禁止 grep 复核、禁止委派探索、覆盖度自检、预算硬顶、新鲜度标记；
   - 残余上下文治理：内容寻址账本 + 引用占位 + 折叠（上游实测 residual +80% 是主要反效果）。
2. **组织层（纬线）**：Lead/Architect/Implementer/Verifier/Reviewer/Integrator 六角色，按"写域租约"并行；7 道门禁（计划→设计→自测→独立验证→评审→集成→人工）；Verifier 不读实现者自述；小任务自动降级单 agent（阈值写死）。
3. **Skill 层（方法）**：不重写角色 prompt，vendor 顶级方法论（superpowers 的 TDD/系统化调试/完成前验证，spec-kit 的 spec 流程，anthropics 的前端/测试 skill），按角色绑定、按需加载、逐项 A/B 才保留。

## 3. 关键数字（目标，非承诺）

| 维度 | 目标 | 依据/口径 |
|---|---|---|
| 文件读取次数 | −60% | 上游 7 仓库 A/B：−76%，打折 |
| grep/glob 次数 | −50% | 上游 −69%，打折 |
| 每任务 token | −35% | 上游 −62%，打折 |
| 每任务成本 | −30% | 上游 −44%，打折 |
| 残余上下文 | ≤1.3× 基线 | 上游 +80% 必须治理 |
| 启动 | ≤80ms（`--version`） | 06 章 |
| 索引 10 万行 | ≤15s / 峰值 ≤400MB | 06 章 |
| 图查询 p95 | ≤120ms（实测 0.13–0.63ms） | 03 章实测 |
| 任务解决率 | ≥60%（core 60 任务） | 07 章 |
| 组织成本 | ≤1.6× 单 agent，墙钟 ≤0.8× | 04 章，超了自动降级 |
| 代码量 | ~7,700 行 + ~3,000 行测试 | 08 章模块预算 |

## 4. 为什么是现在、为什么可行

- **竞品不是空白**：opencode 229,716★、claude-code 157,358★、codex 136,682★、gemini-cli 109,283★——差异化只能是「图谱 + 组织门禁 + 可复跑证据」，不是「又一个 agent 框架」；
- **图谱工具已成熟**：codegraph 有 79k star、1270+ 测试、npm 包、跨平台二进制、A/B 原始矩阵；
- **方法论已商品化**：superpowers 328k★、spec-kit 152k★、wshobson/agents 43k★——不需要从零写角色 prompt；
- **Node 22.5+ 内置 SQLite**：单进程、零外部服务、低内存成为可能；
- **反证已知**：多 agent 成本、残余上下文、MCP 首轮延迟、Read-deny 失败——方案已逐条吸收（03/04 章）。

## 5. 交付计划

| 里程碑 | 周 | 交付 | 退出标准 |
|---|---|---|---|
| M0 | 1 | 骨架 + bench + ADR + codegraph 跑通 | doctor/CI 绿 |
| M1 | 3 | 竖切：能改一个文件并通过测试 | 8/10 任务；启动/内存达标 |
| M2 | 3 | 图谱检索协议 + 去重折叠 | A/B 达标；图 precision/recall 达标 |
| M3 | 4 | 组织 + 7 门禁 | org 集 ≥60%；成本/墙钟达标 |
| M4 | 2 | skill 运行时 + modou-bench | 触发准确率/增益达标 |
| M5 | 2 | 性能门禁 + 0.1.0 发布 | 06 章达标 + 第三方复跑 |

单人 + agent 团队，约 12–13 周；开发/评测模型预算 $300–600。

## 6. 验证（怎么证明不是自嗨）

- **官方 harness**：用 SWE-bench/Terminal-Bench 官方 harness 本地复算（不投稿：2025-11-18 起商业产品无投稿资格），不自研评分器；
- **隐藏测试 + 真实 PR**：modou-bench 任务来自已合并 PR，模型看不到测试；
- **公开 CI artifact**：每次提交的测试/基准结果，commit 绑定；
- **npm provenance / SLSA**：构建来源密码学证明；
- **第三方复跑 + 跨 provider**：换机器、换模型各跑一遍；
- **反例入库**：失败任务与退化指标公开。

## 7. 已拍板决策（2026-11-28）

- **命名**：墨斗 Modou（二进制 `modou`，npm `modou-cli`）。
- **平台**：首发仅 Linux；macOS 次里程碑；Windows 只调研（Q1）。
- **精确层**：允许 `tsc`/LSP sidecar，TS/JS 默认开、失败降级（Q2）。
- **模型与预算**：按成本/质量曲线取拐点，默认 DeepSeek 系 OpenAI 兼容端点，$0.50/任务、$5/会话（Q3）。
- **语言**：CLI 与文档中文，标识符/JSON 字段英文（Q4）。
- **skill**：默认开启内置 9 个（Q5）。**组织**：按阈值默认自动升级（Q6）。
- 仍待定：开源 license 与商业边界。

## 8. 文档地图

| 文件 | 内容 |
|---|---|
| `docs/01-requirements-and-boundaries.md` | 需求、边界、硬约束、DoD、验证四问 |
| `docs/02-architecture.md` | 12 模块、turn loop、工具、上下文、持久化、CLI、ADR |
| `docs/03-code-graph-integration.md` | codegraph 深读、检索协议、残余上下文治理、性能目标 |
| `docs/04-multi-agent-org.md` | 组织、角色卡、租约、handoff、7 门禁、度量 |
| `docs/05-skill-system.md` | skill 选型（按 star/license）、格式、运行时、A/B |
| `docs/06-performance-budget.md` | 指标、预算、低内存手法、CI 门禁 |
| `docs/07-verification-and-eval.md` | modou-bench、对比臂、图正确性、外部证明 |
| `docs/08-roadmap.md` | M0–M5、LOC 预算、不做清单 |
| `docs/09-risks-and-open-questions.md` | 14 项风险、6 个未决问题、反方案 |
| `research/` | 4 份调研（skill 生态、竞品架构、代码智能、验证）+ `evidence/codegraph-source-notes.md` 源码证据 |
| `diagrams/` | 专业工具绘制的架构/组织/时序/路线图（含源文件） |

## 9. 一句话结论

**先把"看懂代码"做成默认能力，再把"多人协作"做成可门禁的流程，最后用第三方可复跑的证据证明它比现状好——而不是先做一个更大的 agent 框架。**
