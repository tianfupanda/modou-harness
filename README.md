# 墨斗 Modou —— 以代码图谱定线、以角色组织施工的 CLI 编程 harness

> **状态：设计稿（design-only）**。本仓库只有方案、调研证据与图表，不含可运行实现。
> 目标是回答一个问题：**新一代 CLI 编程 agent 应该长什么样，才能既"看懂结构"又"多人可靠协作"，并且能被第三方证明比现状好？**

## 一句话结论

先把「看懂代码」做成默认能力（代码图谱替代 grep 猜测），再把「多人协作」做成有写域租约与独立验证的流程，最后用第三方可复跑的证据证明它更好——而不是先做一个更大的 agent 框架。

## 为什么值得做（三条反证）

1. **现状是"边 grep 边猜"**：检索靠文本匹配、调用链靠模型脑补，读得多、token 贵、改错文件。
2. **多 agent 不是免费午餐**：公开数据约 15× token 换研究类提升，编程类并行收益有限；token 量解释约 80% 的得分方差。所以必须设启用阈值、写域隔离、成本熔断。
3. **图谱工具已成熟但接入很浅**：codegraph 有 79,006★、1270+ 测试、A/B 原始矩阵；但上游自己也承认 residual context +80%、Read-deny 方案失败、trace 采用率仅 3/37。本方案的核心工作就是把这些坑逐条吸收。

## 方案骨架（三层，每层可验证）

| 层 | 做什么 | 关键设计 | 验证方式 |
|---|---|---|---|
| 代码图谱（弹线） | 用符号/调用链/blast radius 替代文件检索 | 5 个检索工具、6 条不变式、残余上下文账本 | 图 precision/recall、A/B 工具调用与 token、coverage 缺口 |
| 组织（施工） | 六角色 + 写域租约 + 7 道门禁 | 任务卡/交接 schema/独立 Verifier/成本熔断 | org 任务集、一次通过率、写冲突、成本与墙钟 |
| Skill（方法） | vendor 顶级方法论，不重写角色 prompt | 三层常驻预算、按角色装载、逐项 A/B | 触发准确率、遵循率、增益 ≥10pp 才保留 |

## 关键目标（目标值，不是承诺）

| 维度 | 目标 | 依据 |
|---|---|---|
| 文件读取次数 | −60% | 上游 7 仓库 A/B：−76%，打折 |
| grep/glob 次数 | −50% | 上游 −69% |
| 每任务 token / 成本 | −35% / −30% | 上游 −62% / −44% |
| 残余上下文 | ≤1.3× 基线 | 上游 +80% 必须治理 |
| 启动 | ≤80ms（--version） | 本机 Node 空进程 ~20ms |
| 索引 10 万行 | ≤15s / 峰值 ≤400MB | 06 章预算 |
| 图查询 p95 | ≤120ms（实测 0.13–0.63ms） | 03 章实测 |
| 任务解决率 | ≥60%（core 60 任务） | 07 章 |
| 组织成本 | ≤1.6× 单 agent，墙钟 ≤0.8× | 超了自动降级 |
| 代码量 | ~7,700 行 + ~3,000 行测试 | 08 章模块预算 |

## 阅读顺序

1. [00 执行摘要](docs/00-executive-summary.md) —— 一页看懂
2. [01 需求与边界](docs/01-requirements-and-boundaries.md) —— 约束、可测指标、"验证四问"的完整回答
3. [02 总体架构](docs/02-architecture.md) —— 单进程模型、12 模块、turn loop、工具 ACI、持久化
4. [03 代码图谱深度集成](docs/03-code-graph-integration.md) —— codegraph 深读、检索协议 v1、残余上下文治理、实测数据
5. [04 多智能体组织](docs/04-multi-agent-org.md) —— 阈值、角色卡、租约、handoff、7 门禁、度量
6. [05 Skill 体系](docs/05-skill-system.md) —— 按 star/license 选型、三层预算、A/B 保留制
7. [06 性能与资源预算](docs/06-performance-budget.md) —— 指标、内存、cache、CI 门禁
8. [07 验证与评测](docs/07-verification-and-eval.md) —— modou-bench、对比臂、图正确性、外部证明
9. [08 实施路线](docs/08-roadmap.md) —— M0–M5、LOC 预算、不做清单
10. [09 风险与未决问题](docs/09-risks-and-open-questions.md) —— 14 风险、6 个待拍板、止损条件

## 图表（专业工具绘制，源文件可改）

| 图 | 源文件 | 内容 |
|---|---|---|
| 总体架构 | [02-architecture.dot](diagrams/02-architecture.dot) | 单进程分层与六条数据流 |
| 图谱管线 | [03-graph-pipeline.dot](diagrams/03-graph-pipeline.dot) | 索引 → 图库 → 检索 funnel → 信封/账本 |
| 组织架构 | [04-org-chart.dot](diagrams/04-org-chart.dot) | Lead/Architect/Implementer/Verifier/Reviewer/Integrator |
| 任务时序 | [04-task-sequence.puml](diagrams/04-task-sequence.puml) | 含验证打回分支的完整时序 |
| Skill 解析 | [05-skill-resolution.dot](diagrams/05-skill-resolution.dot) | 项目/用户/内置/远程四级优先级 |
| 证据分层 | [07-evidence-layers.dot](diagrams/07-evidence-layers.dot) | L1–L7 可验证证据链 |
| 路线图 | [08-roadmap.puml](diagrams/08-roadmap.puml) | M0–M5 甘特图 |

**图表校验**：`diagrams/qa/check-layout.mjs` 读取 Graphviz plain 布局，自动检查节点重叠、标签越界、出画布；当前 5 张 dot 图全部通过。组织架构图另做过一次视觉复核（8 个框内文字完整、无裁切）。

渲染方式：

```bash
# Graphviz (WASM, 无需安装 dot)
node /tmp/viztest/render.mjs        # 读取 diagrams/*.dot → diagrams/*.svg
# PlantUML
java -jar .tools/plantuml.jar -tsvg -charset UTF-8 diagrams/*.puml
# 转 PNG 供预览
rsvg-convert -w 1600 diagrams/02-architecture.svg -o diagrams/02-architecture.png
```

## 调研证据（research/）

| 文件 | 内容 | 规模 |
|---|---|---|
| [01-skills-ecosystem.md](research/01-skills-ecosystem.md) | 41 行 star 表、角色→skill 映射、许可证否决清单、commit SHA | 426 行 |
| [02-harness-arch.md](research/02-harness-arch.md) | 11 个竞品架构、多 agent 数据、cache、评测、Node 性能 | 478 行 |
| [03-codeintel-landscape.md](research/03-codeintel-landscape.md) | 图存储/解析/搜索选型 + 本机实测 + codegraph 盲区补位 | 690 行 |
| [04-verification.md](research/04-verification.md) | 基准可用性、证据包 schema、外部证明方、红队 | 480 行 |
| [codegraph 源码笔记](research/evidence/codegraph-source-notes.md) | schema/API/MCP 行为/explore 预算/A-B 原始数字/上游被否决的设计 | 66 行 |

原始 star/license 数据在 `research/stars-*.json`、`research/repo-meta-verify-scout.json`。

## 这套方案如何被证明（不是自嗨）

1. **官方 harness 本地复算**：SWE-bench Verified（500 实例）、Terminal-Bench 2.0（89 任务）、Aider polyglot，不自研评分器；商业产品无投稿资格，因此公开日志 + 原始数据。
2. **隐藏测试 + 真实 PR**：modou-bench 的测试不进入上下文，任务来自已合并 PR。
3. **公开 CI artifact**：每次提交绑定测试/基准结果，commit 可追溯。
4. **供应链证明**：npm provenance / SLSA / cosign 签名。
5. **第三方复跑 + 跨 provider**：换机器、换模型（DeepSeek/vLLM/Ollama）各跑一遍。
6. **反例入库**：失败任务与退化指标公开。

## 已拍板决策（2026-11-28）

| 编号 | 决策 | 结论 |
|---|---|---|
| Q1 | 首发平台 | **仅 Linux**（Ubuntu 24.04+/Debian 12+）；macOS 次里程碑；Windows 只调研 |
| Q2 | 精确层 | **允许 `tsc`/LSP sidecar**；TS/JS 默认开启、超时自动降级 |
| Q3 | 模型与预算 | 按成本/质量曲线取拐点：默认 DeepSeek 系 OpenAI 兼容端点，**$0.50/任务、$5/会话**（可配置） |
| Q4 | 语言 | **CLI 与文档中文**；代码/标识符/JSON 字段英文 |
| Q5 | skill | **默认开启**内置 9 个；远程 registry 默认关 |
| Q6 | 组织模式 | **按阈值默认自动升级**；成本 >1.6× 自动降级 |

仍待定：开源 license（Apache-2.0 vs MIT）与商业边界。

## 仓库结构

```text
harness-design/
├── README.md
├── docs/          # 00–09 方案正文
├── research/      # 4 份证据调研 + star/license 原始数据
├── diagrams/      # .dot/.puml 源文件 + .svg + .png
└── .tools/        # plantuml.jar、matplotlib venv（本地渲染用，不入库也可）
```

## 边界与声明

- 本仓库不含实现代码；所有数字区分「实测」「上游公开数据」「目标值」三种口径，见 01 章。
- 上游项目 star 数与许可证核对时间：2026-11-28；实施前需重新核对（尤其 claude-code 未见 LICENSE、GitNexus 为 PolyForm Noncommercial、serena 为 GPL-3.0）。
- 方案默认技术栈：TypeScript/Node ≥22.5（node:sqlite），模型侧仅 OpenAI 兼容协议。
