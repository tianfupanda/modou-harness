# 01 需求、边界与验收契约

> 方案版本 v0.1 · 2026-11-28 · 本仓库只做方案，不含实现
> 关联：00 执行摘要、02 总体架构、03 代码图谱、06 性能预算、07 验证评测

## 1. 一句话定义

**墨斗（Modou）** 是一个单进程、图谱优先、组织架构式多智能体的 CLI 编程 harness：
把"读代码"从 grep + Read 的探索循环变成一次图谱查询；把"写代码"从单 agent 的自由发挥，变成有角色、有契约、有独立验证的交付流水线。

命名取意：木工下锯前先用**墨斗弹一条直线**——**弹线 = 代码图谱先把结构事实弹出来**，**下锯 = agent 只在这条线上改动**，**验收 = 用同一把尺量**（门禁与证据包）。"斗"亦取北斗意：定位方向。二进制 `modou`，npm 包 `modou-cli`（2026-11-28 查 registry：未被占用），配置 `modou.toml`，数据目录 `.modou/`。

## 2. 需求 → 工程约束 → 可测指标

| 用户要求 | 工程约束 | 可测指标 | 测量方法 |
|---|---|---|---|
| 高性能 | 单进程；无 MCP 子进程；启动路径懒加载；原生扩展可选 | 启动 `--version` p95 ≤80ms（不含索引）；延迟三档：进程内图查询 p95 ≤10ms、工具往返 p95 ≤50ms、CLI 端到端 p95 ≤400ms（evidence/11 §2–§3） | hyperfine；进程内计时；OTel span |
| 低内存 | 唯一 SQLite 连接 + prepared statements；索引 worker 可回收；不缓存全仓库源码 | 空闲 RSS < 120MB；10 万行仓库索引峰值 RSS ≤1.5GB（本机 60,845 行实测 1,016MB，evidence/11 §1）；索引库体积 ≤10× 源码字节（实测 41.0–42.9MB / 5.0MB = 8.2–8.6×，同 §1） | `/usr/bin/time -v`；`process.memoryUsage()`；heaptrack |
| 代码图谱天生支持 | 图谱是**唯一默认检索面**；Read 等价输出；盲区可度量 | 每任务读入 token（主指标，配对 A/B；调用次数不降，见 evidence/10 §10.3）；`explore` 采用率；引用解析率 | 内置 A/B harness（见 07） |
| 多角色闭环 | 角色 DSL + 任务 DAG + 写域租约 + 独立验证 | 写冲突率；返工轮次；验证一次通过率 | 会话日志 + 任务表 |
| skill 默认接入 | SKILL.md 加载器；pin commit + sha256；按角色绑定 | skill 命中率；skill 注入的 token 成本 | trace + 预算账本 |
| 顶级交付 | 每任务可验证验收条件 + 证据包 | 隐藏测试通过率；第三方复跑一致率 | 07 的评测协议 |

**原则**：每一条"要求"必须落到一个可自动采集的数字上；落不到数字的，写进 09 风险清单，不写进承诺。

## 3. 顶尖专家会做、而需求里没写的事（验证问 1）

按重要性排序。这些不是"加分项"，是决定 harness 能否被信任的分水岭。

### 3.1 评测工程（没有它，一切性能声称都是自说自话）
- **gold task 集**：从真实 repo 的 issue→PR 挖任务，保留隐藏测试；训练/评测时间切分防污染。
- **重复数按指标定**：连续指标（读入 token）n≥57 题/臂、比例指标 n≥200（evidence/11 §6）；取中位数 + 配对 bootstrap 置信区间；单次运行的结果一律不采信。
- **失败分类学**：不是"失败了"，而是"检索失败/编辑失败/测试选择失败/环境失败/模型能力不足"，每类有独立指标。
- **回归语料**：每次改 prompt/工具就复跑同一批任务，防止"修一个坏两个"。

### 3.2 可观测性
- 每次模型调用、工具调用、文件写入都有结构化 trace（session_id/agent_id/turn/tool/latency/tokens/cost）。
- 工具延迟直方图、检索命中率、每会话成本上限、离线回放（replay）。

### 3.3 安全（编程 agent 是天然的高危程序）
- **仓库内容视为不可信输入**：README、注释、issue 文本都可能藏 prompt injection。
- 工具白名单 + 参数校验；写操作限定在 worktree 内；执行命令走沙箱（Linux namespaces/bubblewrap，macOS sandbox-exec；与 02:227 同一口径——沙箱只包"跑用户命令/测试"的短生命周期子进程，harness 自身仍单进程、不 fork，两者不冲突）。
- 密钥不进入模型上下文；环境变量按命令白名单注入。
- 供应链：依赖 pin + lockfile + npm provenance 校验；skill 仓 pin commit + 内容 hash。

### 3.4 上下文工程
- 缓存友好的稳定前缀；工具定义不随轮次变化。
- 残留下下文治理：codegraph 的实测代价是会话末检索上下文多约 80%，必须在协议层解决（见 03 `7）。
- 跨 agent 去重：同一份源码不在多个 agent 上下文里重复付费。

### 3.5 失败恢复
- 崩溃恢复（会话日志可续跑）；git worktree 隔离；工具调用幂等；限流/重试/退避；原子回滚。

### 3.6 经济性
- 模型路由：小模型做侦察/摘要/测试选择，大模型做架构、疑难修复、最终验证。
- 预算硬上限（每任务 token/$），超限降级而不是失控。

### 3.7 协作契约
- handoff 用 schema 而不是自然语言寒暄；评审有 rubric；争议有 arbiter；只读角色不能写。

### 3.8 合规
- skill 与依赖 license 审计；生成代码归属说明；遥测默认关闭、可审计。

### 3.9 可移植与离线
- Linux/macOS/Windows；Node ≥22.5（`node:sqlite`）；离线/内网（Ollama/vLLM）；代理与自签证书。

### 3.10 人的接口
- diff 审阅体验；非交互 JSON 输出；CI 集成；`--dry-run`；随时可中断；错误信息可操作。

### 3.11 性能剖析与工程纪律
- flamegraph、SQLite `EXPLAIN QUERY PLAN`、索引耗时分解、内存快照；ADR 记录关键取舍。

## 4. 顶尖专家会从哪些最原始素材入手（验证问 2）

| 结论领域 | 最原始素材 | 为什么不用二手 |
|---|---|---|
| harness 行为机制 | 上游源码（pin SHA）、npm tarball 内容、CHANGELOG、issue/PR | 博客/二手总结常滞后且省略边界条件 |
| codegraph 真实能力 | 源码 + `schema.sql` + `docs/benchmarks/*` 原始矩阵 + 可复跑脚本 | 营销数字与实测口径不同（见 03 `2） |
| 模型能力与限制 | provider API 文档、限流/定价页、我们自己的调用 trace | 排行榜不覆盖工具调用与长上下文 |
| 评测口径 | 基准 harness 源码、官方 run 日志、隐藏测试 | 复述的榜单数字无法判断污染与饱和 |
| 性能 | 本机 perf/heaptrack/hyperfine 原始数据 | 别人的机器数字不可迁移 |
| 用户真实需求 | 用户原话、现有工具的真实终端日志/录像 | 需求转述会丢约束 |

**执行规则**：写方案时，凡引用外部结论，必须能指到上表某一类素材；指不到的，标"待验证假设"。

## 5. 具体方法与工具（验证问 3）

- **源码考古**：`git log -S`/`blame` 在 pinned SHA 上；`schema.sql` 反推数据模型；tarball 文件清单核对发布物。
- **单变量 A/B**：固定模型版本、prompt、seed、仓库快照；配对设计，n≥57 题/臂（连续指标）/ n≥200（比例指标）（evidence/11 §6）；取中位数 + bootstrap CI。
- **测量**：`hyperfine`、`/usr/bin/time -v`、`node --cpu-prof/--heap-prof`、heaptrack、perf、`strace`、OTel、SQLite `EXPLAIN QUERY PLAN`。
- **正确性**：隐藏测试、差分测试（图谱 vs `tsc`/LSP 真值）、属性测试、mutation testing（对关键解析器）。
- **安全**：prompt injection 红队集、`npm audit`/osv-scanner、cosign/SLSA 校验。
- **分析**：失败分类、成本归因、flamegraph、残留下下文曲线。

## 6. 除你我之外，谁能证明结果是对的（验证问 4）

1. **上游维护者与上游 CI**：codegraph 自带 ~1270 测试与 benchmark 脚本，可独立复跑。
2. **第三方 CI**：公开 GitHub Actions workflow + artifact + 原始日志，任何人可复跑；这是最硬的外部证明。
3. **基准维护者**：SWE-bench Verified / Terminal-Bench / Aider polyglot 的官方 harness 与榜单。
4. **密码学证明**：npm provenance/SLSA attestation、cosign 签名、可复现构建。
5. **独立审计**：安全审计报告、license 扫描报告、依赖 SBOM。
6. **交叉模型**：同一 harness 在 DeepSeek/vLLM/Ollama/OpenRouter 上复跑，结论不依赖单一 provider。
7. **真实用户**：公开 dogfooding 仓库的 issue/PR 记录与用户复跑。
8. **统计证据**：预注册的实验设计 + 原始 JSONL/CSV 数据，任何人可重算。

**不接受的证明**：我们自己的总结、单次运行、不同 prompt 的对比、只报最好一次。

## 7. 范围

**In**
- CLI 交互 + 非交互（`-p/--json`）模式；单进程 TS/Node。
- 组织架构式多角色协作（Lead/Architect/Implementer×N/Verifier/Reviewer/Integrator）。
- 代码图谱：进程内嵌入 codegraph，图检索协议、影响面、测试选择。
- Skill 体系：GitHub 按 star 选取、pin 校验、按角色默认绑定。
- 验证与证据包：隐藏测试、A/B 评测、性能基准、第三方复跑脚本。
- 性能/内存预算与观测。

**Out（明确不做）**
- IDE/图形编辑器、Web UI、托管服务、模型训练/微调。
- Anthropic 原生 API；Rust 重写；fork 或修改 codegraph 内核。
- 通用工作流编排平台、非编程任务、skill 市场运营。
- 自动提交到用户主分支（默认只在 worktree 内交付 diff）。

## 8. 硬约束

1. **平台**：首发仅 Linux（Ubuntu 24.04+ / Debian 12+，glibc 2.39 基线）；macOS 次里程碑；Windows 只做兼容性调研、不承诺日期（Q1 已拍板，2026-11-28）。
2. **运行时**：Node ≥ 22.5（`node:sqlite`），CI 覆盖 22/24/25；主进程单实例。
3. **模型**：仅 OpenAI 兼容协议（`/v1/chat/completions` + tools + JSON mode + 流式）；无 Anthropic 原生 SDK。
4. **单进程**：不启动 MCP 子进程；外部 MCP server 作为可选客户端能力。
5. **不 fork 上游**：codegraph 以 npm 依赖 + 适配层接入；升级走版本 pin。
6. **License 政策**：MIT/Apache-2.0/BSD/ISC 可直接依赖；GPL/AGPL 仅允许作为可选外部 CLI，不静态链接、不作为默认路径。
7. **遥测**：默认关闭；开启需显式同意，内容脱敏。
8. **资源预算**：见 06；超出即视为缺陷。
9. **精确层**：允许 `tsc`/LSP sidecar（Q2），但必须可关闭、失败自动降级、内存计入 06 预算。

## 9. 验收契约（Definition of Done）

| 里程碑 | 内容 | 可测门槛（目标值，M1 用基线校准） |
|---|---|---|
| M0（本次） | 方案 + 图 + 证据 | 文档齐全；每个结论有素材出处；图可渲染 |
| M1 | CLI 骨架 + 会话 + 工具层 | `--version` 冷启动 p95 ≤80ms（Node 空进程 19.8ms 是地板，不承诺 20ms 级，evidence/11 §3）；空闲 RSS < 120MB；`--json` 输出稳定 |
| M2 | 图谱检索协议 | 10 万行仓库索引 ≤15s（60,845 行实测 5.32–5.71s，线性外推 ~9s，evidence/11 §1）；CLI 端到端 explore p95 ≤400ms（实测 387ms）/ 进程内查询 p95 ≤10ms（evidence/11 §2–§3）；读入 token 相对诚实 grep 基线 ≥25% 下降（方向 −30%，n≥57 题/臂，配对 95%CI 上界 <1.0；evidence/10 §10.3） |
| M3 | 多角色闭环 | 3 角色并行不冲突（写域租约 0 违规）；任务一次验证通过率 ≥60%（仅作方向：须用硬子集，目标通过率 30–60%、n≥200；evidence/11 §6） |
| M4 | Skill 接入 | 默认角色 skill 全部可加载；注入 token 占系统提示 < 15% |
| M5 | 评测与发布 | 公开 CI 复跑一致；证据包完整；第三方可复现 |

> 说明：M3/M5 的百分比是**待校准目标**，不是承诺；M1 先用 3 个真实仓库建立基线，再回填本表。

## 10. 假设与已拍板项

**假设**
- A1：目标机器 Node ≥ 22.5（用户环境 24.20 满足）。
- A2：主要仓库规模 ≤ 50 万行 / ≤ 5 万文件。
- A3：模型支持 function calling、JSON 输出、流式；prompt caching 可选。
- A4：用户接受"默认只在 worktree 内改代码"，合并由人决定。
- A5：**首发仅 Linux**（Ubuntu 24.04+/Debian 12+）；macOS 次里程碑；Windows 只调研（Q1）。
- A6：**允许本机 `tsc`/LSP 作为精确层 sidecar**，TS/JS 仓库默认开启、失败自动降级（Q2）。
- A7：**CLI 与文档默认中文**；代码、标识符、日志字段保持英文（Q4）。
- A8：**内置 skill 默认开启**，远程 registry 仍默认关闭（Q5）。
- A9：**组织模式默认按 04 章阈值自动升级**，不做"永远单 agent"（Q6）。

**已拍板（2026-11-28，详见 09 §2）**
- Q1 首发 Linux；Q2 允许 tsc/LSP sidecar；Q3 按"成本/质量曲线"取默认：DeepSeek 系 OpenAI 兼容端点；**不设单价承诺**，改按 token 账本 × provider 价格表计费、M1 后按实测回填（旧口径把"每任务固定单价 × 60 任务"当承诺，与 $8–15/次的实测预算互相矛盾且均无实测，evidence/11 §7）；Q4 中文；Q5 skill 默认开；Q6 组织默认自动升级。
- 产品命名：**墨斗 Modou**，二进制 `modou`。

**仍待定（实现前需拍板）**
- L1：开源 license（Apache-2.0 vs MIT）与商业边界（用户尚未答复）。

## 11. 术语

| 术语 | 含义 |
|---|---|
| explore | 一次图谱查询返回"相关符号的逐行源码 + 调用链 + 影响面"，Read 等价 |
| trace | 只回答"X 如何到达 Y"的路径查询，负载更小 |
| ACI | Agent-Computer Interface，工具的参数/输出/错误设计 |
| lease | 写域租约：某 agent 对某些路径的排他写权限 |
| gold task | 有隐藏测试与标准答案的真实任务 |
| residual context | 会话结束时仍留在上下文里的检索产物 |
| adopt rate | agent 在应当用图谱时真的用了图谱的比例 |
