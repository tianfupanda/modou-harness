# 墨斗 Modou —— 以代码图谱定线、以角色组织施工的 CLI 编程 harness

> **状态：M0 + M1 已实现并实测**（2026-11-29）。`src/` 是可运行的 CLI：真实流式、工具回环、双栏 TUI、图谱接入、证据包。
> 设计稿仍是 00–12 章；实测结果与对设计的修正见 **[13 M1 实现与实测](docs/13-m1-implementation.md)**
> **[14 M2 实现与实测](docs/14-m2-implementation.md)**、**[15 M3 组织内核](docs/15-m3-org-core.md)**。
> M3 已含确定性内核（DAG/租约/门禁/熔断）+ **组织臂**（Lead/Implementer/Verifier，双臂实测 0.82× 成本）；
> 多 Implementer 并行已实现（默认串行——实测并行墙钟 6.1×，见 19）；Architect/Reviewer/Integrator 未实现。
>
> 快速开始：
> ```bash
> export MODOU_BASE_URL=https://api.scnet.cn/api/llm/anthropic
> export MODOU_AUTH_TOKEN=<your token>
> export MODOU_MODEL=DeepSeek-V4.1-Flash-1017
> npm install && node src/cli.ts doctor      # 自检 7 个模型变量是否真实接线
> node src/cli.ts index                      # 建代码图谱
> node src/cli.ts                             # 双栏 TUI 交互
> node src/cli.ts -p "修掉这个测试失败" --plain
> ```

## 一句话结论

先把「看懂代码」做成默认能力（代码图谱替代 grep 猜测），再把「多人协作」做成有写域租约与独立验证的流程，最后用第三方可复跑的证据证明它更好——而不是先做一个更大的 agent 框架。

## 为什么值得做（三条反证）

1. **现状是"边 grep 边猜"**：检索靠文本匹配、调用链靠模型脑补，读得多、token 贵、改错文件。
2. **多 agent 不是免费午餐**：公开数据约 15× token 换研究类提升，编程类并行收益有限；token 量解释约 80% 的得分方差。所以必须设启用阈值、写域隔离、成本熔断。
3. **图谱工具已成熟但接入很浅**：codegraph 有 79,006★、1270+ 测试、A/B 原始矩阵；但上游自己也承认 residual context +80%、Read-deny 方案失败、trace 采用率仅 3/37。本方案的核心工作就是把这些坑逐条吸收。

## 方案骨架（四层，每层可验证）

| 层 | 做什么 | 关键设计 | 验证方式 |
|---|---|---|---|
| 代码图谱（弹线） | 用符号/调用链/blast radius 替代文件检索 | 8 个图谱检索工具、6 条不变式、残余上下文账本 | 图 precision/recall、A/B 工具调用与 token、coverage 缺口 |
| 组织（施工） | 六角色 + 写域租约 + 7 道门禁 | 任务卡/交接 schema/独立 Verifier/成本熔断 | org 任务集、一次通过率、写冲突、成本与墙钟 |
| 长任务（续跑） | 8–32h 任务跨进程续跑 | 磁盘状态 + 幂等重放 + 里程碑验收 + 止损 + 授权门；600 行 | `kill -9` ×10 逐字节一致、压缩召回、同类失败止损；**阶段 2 未跑** |
| Skill（方法） | vendor 顶级方法论，不重写角色 prompt | 三层常驻预算、按角色装载、逐项 A/B | 触发准确率、遵循率、增益 ≥10pp 才保留 |

## 关键目标（目标值，不是承诺）

| 维度 | 目标 | 依据 |
|---|---|---|
| 每任务读入 token | **−30%**（配对，n≥57/臂，门禁 ≥−25% 且 CI 上界 <1） | 盲跑试点：74,176 vs 106,079 字符 = **−30.1%**（evidence/10 §10） |
| 单次工具输出 | explore ≤4K / query ≤2K / node ≤1.5K 字符 | cap 实测：4K 时 12 题读入 48,000 字符、9/12 判对（evidence/11 §4） |
| 残余上下文 | ≤1.3× 基线 | 上游 +80% 必须治理 |
| 启动 | ≤80ms（--version） | 本机 Node 空进程 19.8ms 是地板；参照 codegraph CLI 地板 90.4ms（含 shim+原生二进制），modou CLI 待 M1 实测 |
| 索引 10 万行 | ≤15s（外推 ~9s）/ 峰值 **≤1.5GB** / 库 ≤10× 源码 | 本机 60,845 行：5.3–5.7s、峰值 1,016MB、8.2–8.6×（evidence/11 §1） |
| 图查询延迟 | 进程内 p95 ≤10ms / 工具往返 ≤50ms / CLI E2E ≤400ms | 实测 0.006–0.043ms / 210ms(query)、387ms(explore)（evidence/11 §2–3） |
| 任务解决率 | 硬子集（目标 30–60%）+ n≥200；core 集 ≥60% 仅作方向 | 试点 11/12 天花板，60% 门槛无区分度（evidence/11 §6） |
| 组织成本 | ≤1.6× 单 agent，墙钟 ≤0.8× | 超了自动降级 |
| 代码量 | 预算 7,700 行 + ~3,000 行测试（M1 后按实测重估）；长任务模块另计 600 行 | 08:66–80 表内求和 7,700；12 §6 |

## 实现状态口径

本仓库区分三档状态：**库已实现 / CLI 已接入 / 端到端验证过**。
只有第三档才意味着"能用"。逐项状态见 **[26 实现状态口径](docs/26-implementation-status.md)**。

当前可用命令：

```bash
modou                       # 交互（双栏 TUI）
modou -p "<task>"           # 单任务
modou plan "<goal>"         # Lead 规划 → 任务卡 JSON
modou run <plan.json>       # 组织执行（Lead/Implementer/Verifier）
modou run resume <run-id>   # 长任务续跑
modou index / org / verify / stats / doctor
```

## 阅读顺序

1. [00 执行摘要](docs/00-executive-summary.md) —— 一页看懂
2. [01 需求与边界](docs/01-requirements-and-boundaries.md) —— 约束、可测指标、"验证四问"的完整回答
3. [02 总体架构](docs/02-architecture.md) —— 单进程模型、12 个基线模块 + M6 `longrun`、turn loop、工具 ACI、持久化
4. [03 代码图谱深度集成](docs/03-code-graph-integration.md) —— codegraph 深读、检索协议 v1、残余上下文治理、实测数据
5. [04 多智能体组织](docs/04-multi-agent-org.md) —— 阈值、角色卡、租约、handoff、7 门禁、度量
6. [05 Skill 体系](docs/05-skill-system.md) —— 按 star/license 选型、三层预算、A/B 保留制
7. [06 性能与资源预算](docs/06-performance-budget.md) —— 指标、内存、cache、CI 门禁
8. [07 验证与评测](docs/07-verification-and-eval.md) —— modou-bench、对比臂、图正确性、外部证明
9. [08 实施路线](docs/08-roadmap.md) —— M0–M6、LOC 预算、不做清单
10. [09 风险与未决问题](docs/09-risks-and-open-questions.md) —— 23 风险、6 个待拍板、止损条件
11. [10 设计评审（反证实验）](docs/10-design-review.md) —— P0/P1/P2 清单、本机反证、六问
12. [11 修订记录（旧→新）](docs/11-design-revision-log.md) —— 每个数字改动的实测依据
13. [12 长任务执行能力](docs/12-long-horizon-tasks.md) —— 8–32h 跨天续跑：失败模式、状态机、幂等重放、预注册验证
14. [13 M1 实现与实测](docs/13-m1-implementation.md) —— 已实现模块、10/10 任务、图 vs 文本 A/B 原始数据、修掉的 9 个缺陷
15. [14 M2 实现与实测](docs/14-m2-implementation.md) —— 真实仓库评测（1/2）、coverage 从恒 0 变真、内容寻址去重、沙箱 /tmp 只读 bug
16. [15 M3 组织内核](docs/15-m3-org-core.md) —— 任务 DAG、写域租约、越界写守卫、7 门禁与熔断（确定性，无模型）
17. [16 阈值校准](docs/16-threshold-calibration.md) —— 变异筛选（7/20 可区分）、单 agent 规模曲线、五个 harness bug
18. [17 M6 阶段 0](docs/17-m6-phase0.md) —— journal/checkpoint/幂等重放/止损，真实 kill -9
19. [18 组织臂](docs/18-org-arm.md) —— 双臂对比：成本 0.82×、质量不降、墙钟 1.25×（未达 0.8×）
20. [19 并行与 Lead 规划](docs/19-parallel-and-lead.md) —— 四臂实测：并行墙钟 6.1×，**04 §12 墙钟目标被证伪**
21. [20 异构任务与任务数扫参](docs/20-task-count-sweep.md) —— N=8 墙钟 1.03×/1.13×，N≤4 明显更贵；**阈值应改为"独立任务数 ≥8"**
22. [21 Skill 系统](docs/21-skill-system.md) —— 用真实上游格式验证；**05 章三条预算假设与真实生态不符**
23. [22 真实仓库评测](docs/22-real-repo-eval.md) —— 7 任务跨 5 模块全过；**又抓到 3 个 harness bug，1/2→7/7 主要是修工具**
24. [24 SBOM 与低配验证](docs/24-sbom-lowspec.md) —— CycloneDX 交叉验证（官方工具丢 scope）、4C/8G cgroup 实测三项全过
25. [25 功能核对](docs/25-feature-audit.md) —— 11 项声称逐项验证；发现 plan/run/resume 有库无 CLI 入口
26. [26 实现状态口径](docs/26-implementation-status.md) —— **先读这一页**：三档状态定义 + 全局状态表
27. [27 授权门](docs/27-approval-gate.md) —— 按能力拒绝出网（R2/R3），一次性 capability；沙箱断网≠显式拒绝
28. [28 真实仓库重复评测](docs/28-real-repo-repeat.md) —— 7 任务 × 3 轮 = **21/21**，Wilson 下界 0.845；抓到 1 个静默缺陷（自述 JSON 解析失败不留痕，成本被低估）
29. [29 CI 落地](docs/29-ci-landing.md) —— GitHub Actions 四个 job **真实跑通**（run #46560969208 全绿）；双远端推送；抓到 3 个真问题（其中 1 个是门禁形同虚设）
30. [30 判别力](docs/30-discrimination.md) —— **绿是不是证据**：`discrimination` 三分（discriminating/blind/unknown）；blind 时定位"改了但从没被执行"的行（只报位置，不编断言内容）
31. [31 盲区实验](docs/31-blind-eval.md) —— **双向随机采样 n=40**：盲区识别 26/26（下界 0.871）、误报 14/14（下界 0.785）；定位分两类：未执行分支 13/13，执行过无断言 **0/13**（结构性限制）；零 token 成本
32. [32 盲区归因](docs/32-blind-attribution.md) —— 盲区精确 50/50 来自「没执行」与「无断言」（两次采样一致）；**覆盖率梯度结论在重采样后不成立**，保留了这次自我修正
33. [33 断言分析](docs/33-assertion-analysis.md) —— 把 unasserted 再拆 4 类；**in-assert 类（断言在但没测边界）**最有价值，据此补上 planner 边界测试并验证能抓住变异
34. [34 eval 模块](docs/34-eval-module.md) —— 统计口径单一来源：`proportion()` 一次给全点估计/Wilson CI/小样本警告；4 个脚本统一；lint #18 防止漂回
35. [35 上下文分层与压缩召回](docs/35-context-compression.md) —— **不押注压缩器**：目标/约束每轮重建注入块；20 事实召回 **20/20**；纠正 17 章「需要模型判定」的错误前提
36. [36 影子 ref 检查点](docs/36-checkpoint.md) —— 临时 index + commit-tree，**不碰 HEAD/暂存区/hook**；48 次快照副作用为零；抓到「测试与实现共享事实来源」的假绿
37. [37 里程碑执行器](docs/37-milestone-executor.md) —— LongRun 原本**只验不跑**（0 处 streamMessage），阶段 1 配对因此不成立；补 `intent` + `modou run long`，真模型跑通
38. [38 方差不确定性](docs/38-power-uncertainty.md) —— n=57 只对应「方差已知」，而 sd 来自 12 个样本、自身 CI 宽 2.4×；n 实际应为 57–164。**更根本：那个 sd 测的是图 vs grep，不是有/无 longrun**
39. [39 实测 longrun 的 sd](docs/39-sd-estimate.md) —— n=12 对真跑：**sd=0.444**（旧假设 1.087 的 2.44 倍偏大），阶段 1 的 n 从 164 降到 10–28；B 臂省 70% token 且两臂 12/12 全过
40. [40 三臂实验](docs/40-arms-eval.md) —— 补 C 臂分离混杂：机制效应 B/C=0.263、措辞效应 C/A=5.859。**四臂并排对照证明：换个对照组，longrun 从「省 83%」变成「贵 47%」**——报告任何省 X% 必须说明对照组怎么实现。解开了 39 章「B 便宜 70%」的困惑；两次尝试 30–60 分钟任务：多堆里程碑无效（6.3min），单步就重有效但只到 10.7min
42. [42 能力边界](docs/42-capability-probe.md) —— 3698 行模块改 138 处。**n=1 时我写「不是能力不足，是约束可见性」——n=3 推翻**：A 与 A2 都是 2/3，只有 B 3/3
43. [43 机制拆分](docs/43-mechanism-split.md) —— 四臂拆开 B 的两种机制：注入块贡献为零（5/6 vs 5/6）；runGate 看似是因素（6/6 vs 4/6）但 **44 章 n=20/组 重跑后也被推翻**
44. [44 runGate 预注册实验](docs/44-gate-preregistered.md) —— n=20/组 预注册：**差异仅 5.0pp、p=1.000，H0 成立**。推翻 43 章的暗示，runGate 无可检出效应
45. [45 跨进程续跑](docs/45-cross-process-resume.md) —— **`run resume` 之前根本不续跑**（只重放就 finish）。补 `status` 写回 + `continueRemaining` + `--continue`；SIGKILL 后真模型实测只跑剩余里程碑
46. [46 续跑成本](docs/46-resume-cost.md) —— **崩在里程碑之间时续跑零额外成本**（跨进程总调用 = 基线）；只有崩在里程碑内部才多付 1 次。零 token 成本实测
47. [47 Agent 能力诊断](docs/47-agent-diagnose.md) —— **弱在轮次预算，不是弱在智力**：平均 28.6/40 轮、唯一失败的那次正好打满；agent 不啰嗦（重复读 1.3 次/任务、重复命令 0）；轮次与 token r=0.879
48. [48 轮次花在哪](docs/48-turn-composition.md) —— **我第一版结论全错**（说 test 不支持 glob，实测支持）；真根因：agent 分不清「我引入的失败」与「仓库既有失败」，全仓 1428 测试里恰有 1 个既有失败，它去追了
49. [49 agent 跳出工作目录](docs/49-agent-escapes-workspace.md) —— 偏离度指标证明 agent 会用绝对路径改**别的仓库**；补 `outsidePaths` 越界拦截
50. [50 追了三次才找到真根因](docs/50-shared-dir-rootcause.md) —— 前两次归因（缺基线 / 工作区逃逸）都错；读完整 53 步轨迹才发现真因是 `@lancedb` 原生模块 SIGBUS
51. [51 npm 安装](docs/51-npm-install.md) —— **这个包从来没能在安装后运行**：`bin` 直接 `import('../src/cli.ts')`，而 Node 的类型剥离不覆盖 `node_modules`。改用 `dist/` + `rewriteRelativeImportExtensions`
52. [52 真实需求](docs/52-real-tasks.md) —— 3/3 真实任务完成，且**注入 bug 后测试都变红**（不是"跑完了"，是"改错了会被抓住"）
53. [53 dogfooding 的四个真问题](docs/53-dogfooding-findings.md) —— 用 modou 建自己的官网，暴露 4 个受控测试测不到的问题（证据包缺失 / 不落库 / runId 静默覆盖 / 验收格式限制）；**全部修复并逐条做了红绿双向验证**
54. [54 第一次整工程评估](docs/54-engineering-audit.md) —— **两个 P0**：npm 安装拿到过期 dist（用户拿不到修好的代码）；`engines>=22.18` 但 Node 22 的 TAP reporter 让验收门全坏。另有 `git diff HEAD` 泄漏、`ToolContext` 缺 approval 静默放行 R2；cli.ts 拆分至 595 行。**每条都做了红绿双向验证**
55. [55 默认集成的 skill](docs/55-skills-not-shipped.md) —— **机制真生效，产品是空的**：三条通路（骨架进 prompt / `--skill` 激活正文 / 默认按需自读）都用真模型验过，但内置 `skills/` 目录从未存在，**装完默认 0 个**。另发现 `allowed-tools` 是装饰性字段（写了不生效）
56. [56 vendor 内置 skill](docs/56-vendor-skills.md) —— 从上游真实取 15 个（MIT，pin commit `22f0b46`），补三个合规字段后全部可加载，5 个默认开启（骨架 599/600）。新增 `skill_use` 工具让"是否触发"可复核。**触发率实测只有 1/3**（n=3），明确只到第二档
57. [57 allowed-tools 预授权](docs/57-allowed-tools.md) —— 从"装饰性字段"变成真预授权。一手规范（`spec/skill-authoring.md`）说它是 **pre-approved to run**（放宽），而 05 章原写"不能提权"（方向相反）。三臂实测：无 skill 拦 / 声明 shell 放行 / 声明 file_read 不传染
58. [58 收口 54–57 的遗留](docs/58-close-open-items.md) —— 先更正我自己一个错误判断（包体积的指标用错了）。真问题：**skill 在 `run long`/续跑/组织臂三条路径里根本不存在**（连骨架都没装载），抽 `skill-load.ts` 统一；包去掉冗余 `src/`（1015→732 KB）；skill 触发补上 stats 出口；`file_edit` 预授权端到端 A/B 验证
59. [59 skill 触发率根因](docs/59-skill-trigger-rootcause.md)（预注册见 [59a](docs/59a-prereg-skill-trigger.md)） —— 预注册后跑真实验（n=10/组）。**我上轮的猜测是错的**：语言无差异（中文 20% vs 英文 20%）、复杂度无单调关系，**只有指示强度是根因**（弱 20% → 强 100%，+80pp）。但代价是 token +75% 而成功率零提升（都是 6/6），所以默认保持弱指示，强指示做成 `--skill-strict`。顺带查出 `--json` 漏了 `skills_used`（出口缺失第三次复发，差点让我得出"触发率 0%"的错误结论）
60. [60 `--skill` 正文装不上](docs/60-skill-body-truncation.md) —— 回答"是否真实生效"时逐层验，发现第三层是断的：**15 个 skill 里 8 个正文超 2000 token 上限被静默丢弃**（含 3 个默认启用的）。05 章写的是"超出截断"，代码做的是丢弃；且 15% 的分母是估值（4000）导致总预算只有 600，比最小的正文还小。修完 7/15 → **15/15**
61. [61 对齐官方 spec](docs/61-spec-compliant-skills.md) —— 一手 spec 要求 `<available_skills>` 格式且**必须给 location 绝对路径**，我们原先是自定义紧凑格式、没有路径。改成 spec 格式后立刻撞上 49 章的越界拦截（两个设计都对但冲突），解法是只放行 skill 目录本身。代价：骨架 token +85%，预算 600→1000（装 10 个）。端到端实测模型能按 location 读到正文
62. [62 TUI 差量重绘](docs/62-tui-differential-redraw.md) —— 整屏 `\x1b[H` 重写导致左栏抖动并连带冲刷右栏；改差量后 446 次/会话 → **0**
63. [63 输入框原始模式](docs/63-tui-input-raw-mode.md) —— readline 只在回车后交付文本，打字中 TUI 不知道你在敲什么 → 占位提示叠在输入上。改原始模式逐键处理；顺带发现回车键名 `return` vs `enter`
64. [64 max_tokens 续写](docs/64-max-tokens-continuation.md) —— 学 Aider 的 FinishReasonLength；本机三个硬约束：网关不支持 prefill、tool_use JSON 拼不起来、thinking 块挡住判据
65. [65 计数着色](docs/65-count-coloring.md) —— `fail=0` 被染红，且正则把 pass 的数字当成 fail 的数（`pass=3 fail=0` 命中 `3 fail`）。顺带把函数抽到 ansi.ts 才可测
66. [66 40 轮上限](docs/66-round-limit-diagnosis.md) —— **一次诚实的失败记录**：想加"原地打转自动止损"，判据拿 14 条历史轨迹验证后**判别力不足**（抓 1/6、误报 1/8），撤回。真根因是**任务卡有三个开放维度**，模型选了最贵的路（读全部源码）。落地的是"轮次耗尽时给可操作诊断"。顺带：证据包加可读参数、`cd` 检查提到白名单之前
67. [67 多行输入](docs/67-multiline-input.md) —— 回车换行、Ctrl+D 提交；输入区最多显示 3 行并参与布局计算。真机三行任务跑通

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
| 长任务状态机 | [12-run-state.dot](diagrams/12-run-state.dot) | run 状态：执行/检查点/暂停/止损/续跑校验 |
| 上下文分层 | [12-context-layers.dot](diagrams/12-context-layers.dot) | 热/温/冷三层与压缩触发、保留四元组 |
| 续跑时序 | [12-resume-sequence.puml](diagrams/12-resume-sequence.puml) | 进程被杀 → 新进程接管 → 校验 → 重放 |

**图表校验**：`diagrams/qa/check-layout.mjs` 读取 Graphviz plain 布局，自动检查节点重叠、标签越界、出画布；当前 7 张 dot 图全部通过（12 章两张同步加入 QA 清单）。组织架构图另做过一次视觉复核（8 个框内文字完整、无裁切）；12 章两张 dot 图与 1 张 puml 也已目视复核。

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
| [01-skills-ecosystem.md](research/01-skills-ecosystem.md) | **40 个独立仓库** star 表（41 条目，含 1 组改名去重）、13 角色→资产矩阵、许可证否决清单、commit SHA。2026-12-04 复核：star 漂移 <1.56%、license 41/41 一致 | 451 行 |
| [02-harness-arch.md](research/02-harness-arch.md) | 11 个竞品架构、多 agent 数据、cache、评测、Node 性能 | 478 行 |
| [03-codeintel-landscape.md](research/03-codeintel-landscape.md) | 图存储/解析/搜索选型 + 本机实测 + codegraph 盲区补位 | 690 行 |
| [04-verification.md](research/04-verification.md) | 基准可用性、证据包 schema、外部证明方、红队 | 480 行 |
| [codegraph 源码笔记](research/evidence/codegraph-source-notes.md) | schema/API/MCP 行为/explore 预算/A-B 原始数字/上游被否决的设计 | 66 行 |
| [10 图 vs grep 预注册/结果](research/evidence/10-graph-vs-grep-results.md) | 三臂 A/B 原始数据 + 诚实基线复跑（A′/B′） | 65 行预注册 + 144 行结果 |
| [11 实测预算](research/evidence/11-measured-budgets.md) | 冷索引/进程内查询/CLI E2E/输出上限/注入检测/功效/算术审计 | 8 节 |
| [12 长任务功效](research/evidence/12-longrun-power.md) | 非配对/McNemar 样本量、成本公式、复跑命令 | 44 行 |

原始 star/license 数据在 `research/stars-*.json`、`research/repo-meta-verify-scout.json`。

## 这套方案如何被证明（不是自嗨）

1. **官方 harness 本地复算**：SWE-bench Verified（500 实例）、Terminal-Bench 2.0（89 任务）、Aider polyglot，不自研评分器；商业产品无投稿资格，因此公开日志 + 原始数据。
2. **隐藏测试 + 真实 PR**：modou-bench 的测试不进入上下文，任务来自已合并 PR。
3. **公开 CI artifact**：每次提交绑定测试/基准结果，commit 可追溯。
4. **供应链证明**：npm provenance / SLSA / cosign 签名。
5. **第三方复跑 + 跨 provider**：具名独立执行者（无 gold 上下文）+ 另一 provider 各跑一遍（同机不同上下文即可，实测盲执行者 1–2 分钟完成 12 题）。
6. **反例入库**：失败任务与退化指标公开。

## 已拍板决策（2026-11-28）

| 编号 | 决策 | 结论 |
|---|---|---|
| Q1 | 首发平台 | **仅 Linux**（Ubuntu 24.04+/Debian 12+）；macOS 次里程碑；Windows 只调研 |
| Q2 | 精确层 | **允许 `tsc`/LSP sidecar**；TS/JS 默认开启、超时自动降级 |
| Q3 | 模型与预算 | 按成本/质量曲线取拐点：默认 DeepSeek 系 OpenAI 兼容端点；**不承诺单价**，改为 token 账本 + 价格表，M1 后回填（eval 预算上限 $600） |
| Q4 | 语言 | **CLI 与文档中文**；代码/标识符/JSON 字段英文 |
| Q5 | skill | **默认开启**内置 11 个（去重后）；远程 registry 默认关；anthropics/skills 因 license=None 不 vendor |
| Q6 | 组织模式 | **按阈值默认自动升级**；成本 >1.6× 自动降级 |

仍待定：开源 license（Apache-2.0 vs MIT）与商业边界。

## 仓库结构

```text
modou/
├── src/           # 可运行实现（M0/M1，1,506 行）：cli/model/graph/tools/session/tui/evidence
├── test/          # 27 个真实用例（含 ANSI 屏幕模拟器，TUI 断言不靠肉眼）
├── tools/         # m1-eval.mjs（10 任务门禁）、ab-eval.mjs（配对 A/B）、一致性检查
├── docs/          # 00–09 方案正文 + 10 评审 + 11 修订记录 + 12 长任务 + 13 实现实测
├── research/      # 4 份证据调研 + evidence/（含 13-* 的原始 JSON）
├── diagrams/      # .dot/.puml 源文件 + .svg + .png
└── .tools/        # plantuml.jar、matplotlib venv（本地渲染用，不入库也可）
```

## 边界与声明

- 数字区分「实测」「上游公开数据」「目标值」三种口径。M1 实测见 13 章；组织与长任务两层的数字仍是目标值。
- 上游项目 star 数与许可证核对时间：2026-11-28；实施前需重新核对（尤其 claude-code 未见 LICENSE、GitNexus 为 PolyForm Noncommercial、serena 为 GPL-3.0）。
- 技术栈：TypeScript/Node ≥22.5（原生类型剥离，无构建步骤）+ node:sqlite；**模型侧为 Anthropic Messages 协议**（01 §8.3 的「仅 OpenAI 兼容」已按实测作废，见 13 §1）。
