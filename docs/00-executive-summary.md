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

1. **代码图谱层（弹线）**：内嵌 colbymchenry/codegraph（79,006★，MIT，设计 pin 1.6.5 = npm latest；本机复跑装在 1.6.2，见 evidence/11 §8），用 SQLite 图 + FTS5 + tree-sitter/Rust kernel，把"文件检索"换成"符号/调用链/blast radius 检索"。
   - 8 个图谱检索工具：`query / node / callers / explore / trace / impact / read / search`；
   - 6 条不变式：Read 等价、禁止 grep 复核、禁止委派探索、覆盖度自检、预算硬顶、新鲜度标记；
   - 残余上下文治理：内容寻址账本 + 引用占位 + 折叠（上游实测 residual +80% 是主要反效果）。
2. **组织层（施工）**：Lead/Architect/Implementer/Verifier/Reviewer/Integrator 六角色，按"写域租约"并行；7 道门禁（计划→设计→自测→独立验证→评审→集成→人工）；Verifier 不读实现者自述；小任务自动降级单 agent（阈值写死）。
3. **长任务层（续跑）**：8–32 小时任务靠"磁盘状态 + 幂等重放 + 里程碑验收 + 止损"跨进程续跑；`kill -9` 后可被另一进程接管，hash 不一致就拒绝续跑。新增预算 600 行，不新增依赖（12 章）。
4. **Skill 层（方法）**：不重写角色 prompt，vendor 许可清晰的顶级方法论（superpowers 的 TDD/系统化调试/完成前验证、spec-kit 的 spec 流程），按角色绑定、按需加载、逐项 A/B 才保留；anthropics/skills 的 license 未声明，**不 vendor**，只参考结构自研等价 skill（Q5）。

## 3. 关键数字（目标，非承诺）

| 维度 | 目标 | 依据/口径 |
|---|---|---|
| 每任务读入 token（主指标） | −30%（方向性）；门禁 ≥−25% 且配对 95%CI 上界 <1.0、n≥57 题/臂 | 盲跑配对 A/B：106,079 → 74,176 字符 = −30.1%（n=12、单仓库）；几何均值 0.766、95%CI [0.437,1.410]（evidence/10 §10.3）；样本量与门禁见 evidence/11 §6 |
| 文件读取 / grep / 工具调用次数 | 取消该指标（实测无下降） | 调用次数 20–23（grep）vs 26（图）；机制是每次输出体量变小（evidence/10 §10.3） |
| 每任务成本 | 不单独承诺（token −30% 的推论） | 成本未直接测；只随 token 账本回填（evidence/11 §7） |
| 残余上下文 | ≤1.3× 基线 | 上游 +80% 必须治理 |
| 启动 | ≤80 ms p95（`--version`） | 06 章；Node 空启动 19.8 ms 是地板，不得声称 20 ms 可达（evidence/11 §3） |
| 索引 10 万行 | ≤15 s，峰值 RSS ≤1.5 GB | 本机 60,845 行实测 5.32–5.71 s / 1,016 MB；10 万行为线性外推（evidence/11 §1） |
| 索引库体积 | ≤10× 源码字节 | 实测 41.0–42.9 MB / 5.0 MB = 8.2–8.6×（evidence/11 §1） |
| 图查询时延（三档，须注明测量点） | 进程内 p95 ≤10 ms；工具往返 p95 ≤50 ms；CLI 端到端 p95 ≤400 ms | 进程内 name 0.006 / 1-hop 0.043 / FTS 0.036 ms；CLI query 210 ms、explore 387 ms；启动地板 90 ms 是 codegraph CLI（含 shim），modou 待测（evidence/11 §2–§3） |
| 任务解决率 | core 集 ≥60%（方向），并配硬子集（目标通过率 30–60%）+ n≥200 | 试点 11/12 属天花板，60% 门槛无区分度（evidence/11 §6） |
| 组织成本 | ≤1.6× 单 agent，墙钟 ≤0.8×（待验假设） | 04 章，超了自动降级 |
| 代码量 | 预算 7,700 行（M1 后按实测重估）+ ~3,000 行测试；长任务模块另计 600 行 | 08 章模块预算逐行求和 7,700（evidence/11 §7）；12 §6 |
| 长任务（8–32 h） | 里程碑全通过率：未跑，先证伪再扩量 | 阶段 0 机制测试（kill ×10）+ 阶段 1 配对试点 + 阶段 2 需 291/臂（evidence/12 §1–2）；阶段 2 数据前不宣称提升 |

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
| M5 | 2 | 性能门禁 + 0.1.0 发布 | 06 章达标 + 独立执行者复跑（另一 provider） |
| M6 | 3 | 长任务：检查点/幂等重放/里程碑验收/止损/授权门 | 阶段 0 全绿；阶段 1 无回归（12 §7） |

单人 + agent 团队，基线 **15 周**（M0–M5：1+3+3+4+2+2）；**含 M6 为 18 周**（+3）；叠加 +20% 缓冲按 **22 周**（21.6）排期（evidence/11 §7、12 §6）。开发/评测模型预算上限 $300–600，单价不预承诺，改 token 账本 + 价格表、M1 后按实测回填（evidence/11 §7）。

## 6. 验证（怎么证明不是自嗨）

- **官方 harness**：用 SWE-bench/Terminal-Bench 官方 harness 本地复算（不投稿：2025-11-18 起商业产品无投稿资格），不自研评分器；
- **隐藏测试 + 真实 PR**：modou-bench 任务来自已合并 PR，模型看不到测试；
- **公开 CI artifact**：每次提交的测试/基准结果，commit 绑定；
- **npm provenance / SLSA**：构建来源密码学证明；
- **独立执行者 + 跨 provider**：一位无 gold 上下文的独立执行者跑一遍、再换一个 provider 跑一遍（“另一台机器”非必需；两个盲执行者各 1–2 分钟完成 12 题、各 11/12，evidence/10 §11）；
- **反例入库**：失败任务与退化指标公开。

## 7. 已拍板决策（2026-11-28）

- **命名**：墨斗 Modou（二进制 `modou`，npm `modou-cli`）。
- **平台**：首发仅 Linux；macOS 次里程碑；Windows 只调研（Q1）。
- **精确层**：允许 `tsc`/LSP sidecar，TS/JS 默认开、失败降级（Q2）。
- **模型与预算**：按成本/质量曲线取拐点，默认 DeepSeek 系 OpenAI 兼容端点；**不承诺 $/任务、$/会话 的单价**，改 token 账本 + 价格表、M1 后回填；评测预算按实测 token×价×次数计算（30 次 core 集 × $8–15 = $240–450，上限 $300–600）（evidence/11 §7，Q3）。
- **语言**：CLI 与文档中文，标识符/JSON 字段英文（Q4）。
- **skill**：默认开启内置 **11 个**（去重后，05 §3.2），单 skill ≤2K token、总 ≤8K token 且 ≤系统提示 15%（Q5）。**组织**：按阈值默认自动升级（Q6）。
- 仍待定：开源 license 与商业边界。

## 8. 文档地图

| 文件 | 内容 |
|---|---|
| `docs/01-requirements-and-boundaries.md` | 需求、边界、硬约束、DoD、验证四问 |
| `docs/02-architecture.md` | 12 个基线模块 + M6 `longrun`、turn loop、工具、上下文、持久化、CLI、ADR |
| `docs/03-code-graph-integration.md` | codegraph 深读、检索协议、残余上下文治理、性能目标 |
| `docs/04-multi-agent-org.md` | 组织、角色卡、租约、handoff、7 门禁、度量 |
| `docs/05-skill-system.md` | skill 选型（按 star/license）、格式、运行时、A/B |
| `docs/06-performance-budget.md` | 指标、预算、低内存手法、CI 门禁 |
| `docs/07-verification-and-eval.md` | modou-bench、对比臂、图正确性、外部证明 |
| `docs/08-roadmap.md` | M0–M5、LOC 预算、不做清单 |
| `docs/09-risks-and-open-questions.md` | 23 项风险（R16–R23 为长任务新增）、6 个未决问题、反方案 |
| `docs/12-long-horizon-tasks.md` | 长任务（8–32 h）：失败模式、续跑状态机、幂等重放、预注册验证、600 行预算 |
| `research/` | 4 份调研（skill 生态、竞品架构、代码智能、验证）+ `evidence/`（codegraph 源码笔记、实验 10 预注册/结果、11 实测预算） |
| `diagrams/` | 专业工具绘制的架构/组织/时序/路线图（含源文件） |

## 9. 一句话结论

**先把"看懂代码"做成默认能力，再把"多人协作"做成可门禁的流程，最后用独立可复跑的证据证明它比现状好——而不是先做一个更大的 agent 框架。**
