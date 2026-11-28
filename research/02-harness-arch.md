# 02 · CLI 编程 Harness 架构调研：竞品实证 → 可落地设计约束

> 作者：arch-scout ｜ 日期：2026-11-28（Asia/Shanghai）｜ 目标栈：**TypeScript / Node（非 Rust）**、**仅 OpenAI 兼容协议**、全新仓库、单进程低内存
> 方法：只读官方文档 / 官方源码 / 官方设计博客；star 与仓库元数据取自 github.com 页面内嵌 JSON 字段 `stargazerCount`（**抓取日 2026-11-28**）；性能数字优先本机实测（🔬），其次官方文档（✅），查不到写 **未核实（⚠️）**。

**证据分级**：✅ 官方文档/源码原文已核对 ｜ 🔬 本机实测（Node v24.20.0 / rustc 1.98.1 / 22 核 / 30GiB / Linux）｜ ⚠️ 未核实（站点 403、文档缺页、无公开数字，不可当结论引用）。

抓取通道（可复现）：`code.claude.com/docs/en/<page>.md`、`opencode.ai/docs/<page>.md`、`docs.cline.bot/<page>.md`、`goose-docs.ai/docs/<page>.md`、`geminicli.com/llms.txt`、`aider.chat/docs/*`、`raw.githubusercontent.com/**` 均直取原文；**`developers.openai.com` 与 `platform.openai.com` 对本机 curl 一律 403**，Codex 事实只能读 `codex-rs` 源码，OpenAI 缓存口径用 Azure 官方文档交叉验证。

---

## A. 竞品全景：star 证据表 + 架构对比

### A.1 star / license / 语言 / 形态（抓取日 2026-11-28）

| 项目 | 仓库（URL） | Stars | Forks | License（证据） | 语言 | 形态 | 一句话价值 |
|---|---|---|---|---|---|---|---|
| opencode | https://github.com/sst/opencode | 229,716 | 31,288 | MIT（仓库页 metadata） | TypeScript（文档写 `bun test`、packages/core） | CLI/TUI + server + 桌面 | 当前 star 最高的开源 TS 编程 agent：权限三元组、per-step 快照、Code Mode `execute` |
| Claude Code | https://github.com/anthropics/claude-code | 157,358 | 25,100 | **未见 LICENSE（闭源分发）** | 闭源 npm 包 | CLI + IDE + SDK | 产品化最完整的参照系：38 个 hook 事件、子代理/agent teams、缓存感知压缩 |
| OpenAI Codex CLI | https://github.com/openai/codex | 136,682 | 21,664 | Apache-2.0 | Rust（`codex-rs/`） | CLI + 云/IDE | 唯一把「审批枚举 × 沙箱策略」做成显式类型系统的实现（bubblewrap+seccomp） |
| Gemini CLI | https://github.com/google-gemini/gemini-cli | 109,283 | 15,027 | Apache-2.0 | TypeScript（workspaces cli+core） | CLI | 与你栈同构（TS/Node）的最佳工程样本：分层、压缩、模型降级链 |
| OpenHands | https://github.com/All-Hands-AI/OpenHands | 94,489 | 12,675 | MIT（LICENSE 首行） | Python | 平台 + CLI/容器 | 唯一把「agent backend 可换（本地/Docker/VM/云）」抽象出来的开源实现 |
| Cline | https://github.com/cline/cline | 71,969 | 7,977 | Apache-2.0 | TypeScript | VS Code/JetBrains/CLI/Desktop/SDK/Kanban | 多 agent 任务板最成熟的工程化：每卡片 worktree + auto-commit + 依赖链 |
| MetaGPT | https://github.com/FoundationAgents/MetaGPT | 71,509 | 9,129 | MIT | Python | 框架（prompt/SOP 编排） | 「软件公司 SOP」式角色分工的源头论文实现（PM/架构师/PM/工程师） |
| AutoGen | https://github.com/microsoft/autogen | 61,968 | 9,429 | **CC-BY-4.0（Attribution 4.0，非 OSI 代码许可）** | Python/.NET | 框架 | 事件驱动 actor 化多 agent 框架，AgentChat + Core 两层 |
| CrewAI | https://github.com/crewAIInc/crewAI | 61,336 | 9,315 | MIT（LICENSE 首行） | Python | 框架 + 云 | Crews（角色自治）+ Flows（事件驱动精确控制）双抽象 |
| Goose | https://github.com/block/goose | 57,090 | 6,685 | Apache-2.0 | Rust（oi-kit 组件） | 桌面 + CLI + ACP 后端 | 权限按 session 存；三档权限模式（全自动/手动/智能风险分级） |
| Aider | https://github.com/Aider-AI/aider | 50,290 | 5,197 | Apache-2.0 | Python | CLI | repo map（PageRank 裁剪）+ 多 edit format + polyglot 榜单 |
| LangGraph | https://github.com/langchain-ai/langgraph | 45,531 | 7,876 | MIT | Python/TS | 框架 | 低层状态图编排 + 持久化 checkpoint + human-in-the-loop |
| AgentScope | https://github.com/agentscope-ai/agentscope | 36,845 | 3,951 | Apache-2.0 | Python | 框架 | 2026-09 新增 `TeamPipeline`（leader 委派成员）+ 统一事件总线 |
| ChatDev | https://github.com/OpenBMB/ChatDev | 34,895 | 4,364 | Apache-2.0 | Python | 框架 | ChatChain/Phase/Role 的「虚拟软件公司」流程化协作 |
| getcursor/cursor | https://github.com/getcursor/cursor | 33,367 | 2,285 | 未核实 | — | **issue 仓库（产品闭源）** | Cursor 的公开 issue 追踪，**不含源码**，不能作为实现证据 |
| Crush | https://github.com/charmbracelet/crush | 29,221 | 2,409 | 未核实（README 无 SPDX 标识） | Go（生态推断，README 未明示） | TUI | LSP-enhanced 上下文 + mid-session 换模型 + MCP 推送事件进会话 |
| A2A | https://github.com/a2aproject/A2A | 26,724 | 2,722 | Apache-2.0 | 规范 + 多语言 SDK | 协议 | agent 间互操作协议（与 MCP 互补：MCP 连工具，A2A 连 agent） |
| Roo Code | https://github.com/RooCodeInc/Roo-Code | 24,236 | 3,446 | Apache-2.0 | TypeScript | VS Code | Cline 分叉，多模式（architect/code/debug）+ 自定义模式 |
| SWE-agent | https://github.com/SWE-agent/SWE-agent | 20,886 | 2,290 | MIT | Python | 研究 CLI | 提出 ACI（agent-computer interface）概念；**官方称已被 mini 取代** |
| mini-SWE-agent | https://github.com/SWE-agent/mini-swe-agent | 10,157 | 1,374 | MIT（LICENSE.md） | Python | 研究基线 | 100 行级 agent，却是 SWE-bench 官方榜单的统一评测环境 |
| MCP 规范 | https://github.com/modelcontextprotocol/modelcontextprotocol | 9,786 | 1,930 | 未核实 | 规范 | 协议 | 工具/资源接入的事实标准 |
| Amazon Q Developer CLI | https://github.com/aws/amazon-q-developer-cli | 1,987 | 441 | 未核实（LICENSE 文件名未命中常见三项） | Rust（README 要求 rustup nightly） | CLI | AWS 官方 Rust CLI，可读源码但生态关注度远低于前几名 |
| Cursor CLI | https://cursor.com/cli | 未核实（无公开源码仓库） | — | 闭源 | 闭源 | CLI（Terminal/GitHub Actions/脚本） | 官方页面自述「Agents in Terminal, GitHub Actions and Automations & Scripts」 |
| Multi-SWE-bench | https://github.com/multi-swe-bench/multi-swe-bench | 365 | 62 | Apache-2.0 | Python | 基准 | 7 语言 1,632 实例（68 标注员从 2,456 候选筛出），补 SWE-bench 的 Python 偏置 |

> 说明：表中 star/fork 是 HTML 内嵌 `stargazerCount`/`forksCount` 实测值；GitHub 未认证 API 仅 60 次/小时且多代理共享，故全程走 HTML；shields.io 只给 137k 这类约数，不采用。


### A.1b 维护活跃度：可核实的日期证据（提交时间本身未核实）

| 项目 | 页面内可核实的最近活动（抓取日 2026-11-28） | 最近提交日期 |
|---|---|---|
| Claude Code | hooks 文档含版本化字段 `v2.1.295+`（说明 2026 年仍在高频迭代）；文档站 2026-11-28 可正常抓取 | **未核实** |
| OpenAI Codex | 源码已含 `codex-linux-sandbox` crate、`tasks/{admission,compact,review}` 模块、`features.use_legacy_landlock` 开关（活跃重构中的证据） | **未核实** |
| Gemini CLI | 全站语料 `llms.txt`（968 KB）已含 ACP mode、Remote Subagents、Policy Engine、Auto Memory 等新页 | **未核实** |
| opencode | 文档已含 warming / snapshots / execute(Code Mode) / Worktrees 等特性页 | **未核实** |
| Aider | polyglot 榜单标注 `date 2025-08-23`、`aider 0.86.2.dev`（页面内日期） | 页面内 2025-08-23（榜单） |
| MetaGPT | README 记 2025-03-10 / 03-04 的 MGX Product Hunt 上榜（页面内日期） | **未核实** |
| ChatDev | README 最新条目仍是 2023-09-20 / 2023-07-30（ChatDev 1.0 已被标为 Legacy）→ 活跃度低 | 页面内 2023 |
| AgentScope | README 记 `2026-09 team pipeline supported`（页面内日期） | 页面内 2026-09 |
| Multi-SWE-bench | README 记 2025-09-18 加 `hints`、2025-07-15 flash、2025-04-15 mini | 页面内 2025-09 |
| SWE-agent | README 自述主力开发已迁至 mini-swe-agent（被取代声明） | **未核实** |
| Terminal-Bench 榜首条目 | 榜单标注 `2026-11-17`（Copilot Fusion / GitHub Copilot 71.2%） | — |

> 说明：GitHub 未认证 API 在 2026-11-28 已返回 **403 rate limit exceeded**（多代理共享 IP），`commits/HEAD.atom` 与 `.releases.atom` 均不可达（返回 0 字节/000），仓库页 HTML 也已不携带 `datetime` 属性 → **「最近提交日期」整体标记为未核实**，上表只列页面内明确出现的日期，不推断。

### A.2 主循环 / 工具 / 压缩 / 并行 / 权限 / 扩展点 逐项对比（✅ 均来自官方文档或源码）


| 维度 | Claude Code | Codex CLI（源码） | Gemini CLI | opencode | Cline | OpenHands / Q CLI / Crush 摘要 |
|---|---|---|---|---|---|---|
| 主循环 | 单线程 loop，模型↔工具交替，工具可并行；38 个 hook 点可介入（含 `PreModelSwitch`） | `codex-rs` 任务循环拆为 `tasks/{admission,compact,lifecycle,regular,review,user_shell}`：常规回合/压缩/review/用户直通 shell 并列，`admission` 管并发准入 | `packages/cli`（UI）与 `packages/core`（API、prompt 构造、工具注册编排、会话状态、配置）分层；超限自动压缩；pro→flash 降级 | agent loop + `execute`（Code Mode 跑 JS 调工具，无 fs/import/timer，仅 fetch）批处理并行 | 单引擎 CliAgent，Plan/Act 双模式；Act 内按模型只给 `apply_patch` 或 `editor` 之一 | OpenHands：agent 与 backend 解耦（本地/Docker/VM/云）；Q CLI：Rust 单二进制；Crush：TUI + LSP 增强 |
| 工具集 | 35+：Agent/Bash/Read/Write/Edit/NotebookEdit/LSP/REPL/Monitor/EnterWorktree/ListAgents/SendMessage/Cron*/Artifact/WebFetch/Skill/Plugin/MCP | 以 shell 为中心：exec、`apply_patch`（唯一写原语）、读文件、MCP | read/write/edit、run_shell_command、glob、grep、web_fetch、memory、@ 文件发现、MCP、Extensions | Read/Glob/Grep/Edit/Write/Patch、Shell、Web、Image、Question、Skill、Subagent、Execute、Sessions、Worktrees、Browser、MCP | read_files、search_codebase、run_commands、fetch_web_content、apply_patch/editor、skills、ask_question、submit_and_exit | Crush：LSP 诊断/定义查询进上下文；OpenHands：CodeAct（Python 代码即动作） |
| 上下文压缩 | 自动 compact；压缩后从磁盘**定点重注入**：system prompt、根 CLAUDE.md、auto memory、skill 描述、git status、plan、已调 skill 正文（单 5000 token/总 25000）、最近至多 5 个已读改文件（>5000 token 只留路径） | `tasks/compact` 独立任务 | 自动压缩（官方称信息上无损）+ `/memory` + `@file.md` 导入 | 保留最近 ~15,000 token（`compaction.keep.tokens`），buffer 15%/≥16k；`background` 预写总结；总结请求复用同一前缀缓存 | Plan/Act 收缩工具面（阈值未核实） | OpenHands：condenser 机制（细节 ⚠️ 未逐条核对） |
| 子代理 / 并行 | Explore（只读）/Plan/general-purpose；非 fork 子代理**看不到父历史**；默认并发 20（`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`）；嵌套默认 3 层；agent teams 可按名 message/resume；`isolation: worktree` | 无子代理概念：单 agent + 沙箱 + 并发任务 | 有 Subagents / Remote Subagents 文档（隔离细节 ⚠️） | subagent 工具：**总是后台**、立即返回 sessionID、可续聊、默认深度 1 | Kanban：每卡片独立 worktree + auto-commit + 依赖链 | AutoGen/CrewAI/MetaGPT/ChatDev/AgentScope：进程内多角色对话编排（非 CLI 内建） |
| 权限 / 沙箱 | default(manual)/acceptEdits/plan/auto(分类器)/dontAsk/bypassPermissions；deny 全模式生效；`blockWritesOutsideWorkingDirectories`；protected path 在 bypass 下仍拦 rm；沙箱可 unsandboxed retry | `AskForApproval`=untrusted/on-request(默认)/granular{5 布尔}/never；`SandboxPolicy`=danger-full-access/read-only/external-sandbox/workspace-write；`WritableRoot.read_only_subpaths` 保护 `.codex`、`.git`（含 hooks）；Linux=bubblewrap+seccomp，macOS=seatbelt | Sandboxing + Policy Engine 页（细节 ⚠️） | 权限三元组 `{action,resource,effect}`、`*`/`?` 全值通配、**last match wins**、默认 ask；企业 `policies` 只收紧 | Plan/Act + 审批弹窗 | Goose：三模式按 session 存；OpenHands：容器即边界 |
| 扩展点 | 38 hook 事件 × 5 handler（command/http/mcp_tool/prompt/agent）+ MCP + plugins + skills + output styles | MCP + `requirements.toml: allow_managed_hooks_only = true`（管理员禁用户/项目/session hooks）+ AGENTS.md | MCP、Extensions、Skills、Policy Engine、ACP | plugins（npm/本地 `.opencode/plugins/*.ts`）、skills、MCP（OAuth）、多层 config 合并 | MCP + skills + SDK Plugins（hooks 文档为空页） | A2A：agent↔agent；MCP：agent↔工具 |
| 恢复 / 回滚 | 每 turn 前快照，保留最近 100 个 checkpoint，随会话保存，`/rewind` 可选只回代码/只回对话/两侧 | 无（沙箱 + git 自理） | Checkpointing / Rewind 文档页 | **每个 model step 前与结束各抓一次快照**，记录 step 改动路径，`/undo` `/redo` | — | LangGraph：持久化 checkpoint 即状态图节点快照 |
| 计划模式 | `EnterPlanMode/ExitPlanMode`，plan 作为 conversation 消息保留 | 无独立 plan 模式 | Plan Mode 文档页 | 有 plan/build 两种 agent 模式 | Plan/Act | MetaGPT/ChatDev：SOP 即计划（设计→编码→测试→文档） |
| 会话持久化 | 会话 + checkpoint 落盘，resume 后 `/rewind` 仍可用（默认 30 天清理） | rollout/会话文件（细节 ⚠️） | 会话 + checkpoint | sessionID 可续聊，子会话独立 | 任务板卡片持久化 | LangGraph：checkpointer 可换后端（内存/SQLite/Postgres） |


### A.2b 非交互/CI 模式、hooks、MCP、会话持久化（每家一条可核实证据）

| 项目 | 非交互 / CI 模式 | hooks | MCP | 会话持久化（可核实部分） |
|---|---|---|---|---|
| Claude Code | headless 运行 + `--output-format`（SDK / agent-view 文档） | **38 事件 × 5 handler**（最完整） | 支持（`/mcp`、Resources） | 状态在 `~/.claude/`、`~/.claude.json`；checkpoint 随会话保存（具体文件格式 **未核实**） |
| OpenAI Codex | `codex exec`：默认模式 **stdout 只准写最终消息**，`--json` 输出 JSONL（一行一事件），其余输出强制走 stderr，crate 上直接 `#![deny(clippy::print_stdout)]`；exec crate 内还有 `worktree`、`remote`、`mcp_log_filter` 模块 | 受管 hooks（`allow_managed_hooks_only`）+ MCP | 支持 | **rollout 文件**（源码出现 `rollout_id`、`rollout_file`、`rollout_budget_units`） |
| Gemini CLI | Headless mode 文档页（程序化/脚本接口）；变更日志出现 non-interactive mode 支持无人值守工作流 | 文档未见 hooks 页（**未核实**是否有等价机制） | 支持 | **未核实** |
| opencode | server 架构，非交互客户端需自行决定审批语义（文档原文方向） | 无 hooks，用 plugins（`.opencode/plugins/*.ts`）替代 | 支持（OAuth、可 deny 后回退直连工具） | 会话 `sessionID` 可续聊；存储路径 **未核实** |
| Cline | CLI + `@cline/sdk` + Kanban（任务板即 CI 形态） | hooks 文档为空页 → **未核实** | 支持 | 任务板卡片 + 会话（格式 **未核实**） |
| OpenHands | **agent server backend** 可本地/Docker/VM/云 → 天然远程/CI 形态 | 未见 | 支持 | 容器卷（`openhands-state`，README 有 docker volume 说明） |
| Aider | 非交互参数 **未核实**（本次抓取的 llms.txt 未见） | 无 | 无（**未核实**） | 无持久会话概念（**未核实**） |
| Crush / Goose / Q CLI | **未核实** | Goose 无（MCP 即扩展）；Crush 无 | 均支持 MCP | **未核实** |

### A.3 九条被 3 家以上产品独立验证的结构（→ 直接进 B 节设计）


1. **循环本体极薄，工程量全在外围**：权限管线、上下文预算、快照回滚、事件钩子、并发准入才是护城河（Codex 把循环拆 6 个 tasks 子模块）。
2. **单一写文件原语是安全与回滚的前提**：`apply_patch` / Edit+Write 收敛写操作，才能做逐 step 快照与 rewind。
3. **权限必须三态** deny/allow/**ask**，且规则采用 last-match-wins + 默认 ask（opencode 明写、Claude Code default 模式、Goose Manual）。
4. **`.git/hooks`、`.codex` 这类「可写即提权」目录必须显式只读**——Codex 源码注释里给的就是这个理由。
5. **压缩 = 摘要 + 定点重注入**，不是纯摘要；纯摘要会丢操作性上下文（Claude Code 重注入清单是最完整的公开样本）。
6. **缓存前缀是架构约束**：Claude Code 把 plan mode / skill 加载都做成追加消息，从不动 system prompt，因为 *There is no per-file or per-segment caching*。
7. **子代理默认隔离但代价明确**：父必须把决策所需上下文写进委派消息（Claude Code 非 fork 子代理看不到父历史）；opencode 默认深度 1。
8. **按模型选编辑工具**：Cline 对 GPT/Codex 系默认 `apply_patch`、其它模型默认 `editor`，可用 `toolRoutingRules` 覆盖；这是同一 harness 换模型成功率变化的结构性来源。
9. **可观测性是产品功能**：Claude Code `/cost` 直接给缓存命中占比与 miss 归因；Terminal-Bench 榜单同时列 tokens 与美元。

### A.4 Node/TS 够不够：本机实测（🔬 2026-11-28，脚本见附录）

| 指标 | Rust | Node 24.20 | 设计含义 |
|---|---|---|---|
| hello 启动（wall） | 0.61 ms | 19.5–20.6 ms | ≈**34×** 差距，是 Node 的固定税；只能靠「少启子进程、长驻、懒加载」抵消 |
| 常驻下限 RSS | 2.0 MB（VmHWM） | **44.5 MB**（`--optimize-for-size`/`--max-old-space-size=64`/`--semi-space=1`/`--jitless` 均 44.3–44.7 MB） | **44 MB 地板调 flag 无效**，省内存只能改架构 |
| worker_threads | — | 1 worker 24.0 ms/62.6 MB；4 worker 33.1 ms/95.3 MB（**≈+22 MB/worker**） | 并发上限必须按内存预算算，不能照抄 Claude Code 的 20 |
| 50 模块 ESM 懒加载 | — | 24.3 ms vs 全量 eager 47.4 ms（+0.12 ms/模块） | 工具/插件惰性注册有实测收益 |
| `node app.ts`（类型擦除） | — | 51.0 ms / 61.7 MB | 交付走预编译 dist，TS 只用于开发 |
| 626 KB bundle 解析 | — | 134.6 ms（比空跑 +115 ms） | 启动≈线性于 bundle 体积，别把 SDK 全打进启动路径 |
| `NODE_COMPILE_CACHE` | — | 626 KB：134.6→129.1 ms（−4%）；小模块：噪声 | 有用非救命（V8 懒编译）；P3 |
| `node:sqlite` | Vec+HashMap 4.6 ms | 5 万行单事务 37.6 ms（1.33M 行/s）、点查 0.038 ms、LIKE 全扫 6.3 ms | 状态库/事件库可直接用，无需原生绑定 |

官方稳定性事实（✅ nodejs.org v24.22.3 文档）：`node:sqlite` 为 **Stability 1.2 – Release candidate**（非 stable，需锁主版本）；`module.enableCompileCache()` **v24.15.0 起不再 experimental**（worker 内需再调或设 `NODE_COMPILE_CACHE`）；SEA 要求**生成与注入的 Node 版本完全一致**、跨平台时 `useCodeCache/useSnapshot` 必须 false、官方 CI 仅常规覆盖 Windows/macOS(**仅 arm64，x64 skip**)/Linux(除 Alpine/s390x) → **SEA 不作首选交付形态**。

### A.5 OpenAI 兼容协议下的 prompt caching：硬约束（本项目唯一可用缓存机制）

| 事实 | 口径 | 来源 |
|---|---|---|
| 命中门槛 | 请求 ≥1024 token 且**前 1024 token 完全一致**；之后按 128 token 增量命中（GPT-5.5 及更早；5.6+ 不取整） | Azure OpenAI 文档 ✅ |
| 破坏条件 | 前 1024 token 差一个字符 → 整体 miss | 同上 |
| 观测 | `usage.prompt_tokens_details.cached_tokens`；5.6+ 另有 `cache_write_tokens` | 同上 |
| 保留 | in-memory 5–10 分钟无活动清除、最迟 1 小时；extended 最长 24 小时（`prompt_cache_retention: in_memory` / `24h`） | 同上 |
| 路由键（5.6+） | `prompt_cache_key` 固定路由；**同 key 同前缀 >~15 req/min 会部分 miss** → 按负载分片且保持 key↔前缀稳定映射 | 同上 |
| 显式断点（5.6+） | `prompt_cache_options.mode=implicit` / `explicit`、`ttl=30m` / `12h`、`prompt_cache_breakpoint` 打在 content block；**每请求最多 4 次新 write**、读侧回溯 50 个断点；5.6 之前传了 400 | 同上 |
| 自建推理 | vLLM APC：**block size 16**，hash=parent+block tokens+extra hashes；v0.11 起默认 sha256 | docs.vllm.ai ✅ |
| DeepSeek | 硬盘 KV；前缀须完整匹配某个已持久化 prefix unit（A+B 后 A+C 不命中，A+D 才命中 A）；usage 有 `prompt_cache_hit_tokens`/`miss_tokens`；尽力而为 | api-docs.deepseek.com ✅ |

**由此固化 6 条不可协商约束**：① 头段（system prompt + 工具定义 + 项目规则）同一会话内**逐字节不变**，工具集变动即全量 miss；② 动态内容（plan、skill 正文、子代理简报、压缩摘要）**一律追加尾部**，禁止回写 system prompt；③ 头段必须过 1024 token 门槛并对齐 128 边界；④ 工具定义排序/序列化去随机化；⑤ 每请求记录 `cached_tokens/prompt_tokens` 与 miss 归因；⑥ 协议无分段缓存 → **上下文布局（layout）就是性能架构**。

## B. 推荐主循环（伪代码级）

> 这段是唯一需要写死的契约：**头段逐字节不变（缓存）、尾部只追加（压缩）、写操作串行（冲突）、权限三态（安全）、每步可快照（回滚）**。其余抽象都从这 5 条推出来，而不是先定架构再补约束。

### B.1 runTurn（每轮一次模型调用，主循环只有这一层）

---

```ts
// ── 布局层：一次会话只拼一次，之后逐字节不变（A.5 约束①②）
type PromptLayout = {
  head: Message[];      // [system core] + [tool defs, 排序去随机] + [项目规则/AGENTS.md 摘要]
  tail: Message[];      // 对话 + 工具结果 + 追加式注入（plan/skill/子代理简报/压缩摘要）
  headHash: string;     // 头段指纹，变了才允许重建（并记账 cache rebuild 归因）
};

// ── 主循环（每 turn 一次，单进程事件驱动，无递归自调用）
async function runTurn(input: UserInput, s: Session): Promise<TurnResult> {
  s.emit('UserPromptSubmit', input);                       // hook: 可阻断/改写入参
  const snap = await snapshotBeforeStep(s);                 // 只对可写路径做文件快照（受 .gitignore/大小限制）
  let step = 0;
  while (step++ < s.budget.maxSteps) {
    await ensureBudget(s);                                  // 见 compact()：接近阈值时先压再请求
    const req = buildRequest(s.layout, s.tail, s.toolset);  // 头段原样复用 → 前缀命中
    const stream = await llm.stream(req);                   // OpenAI 兼容 /chat/completions
    for await (const ev of stream) {
      if (ev.type === 'text')    s.ui.delta(ev.text);       // 流式吐字
      if (ev.type === 'tool_call') s.pendingTools.push(parseToolCall(ev));
      if (ev.type === 'usage')   s.meter.record(ev.usage); // cached_tokens/prompt_tokens 落 SQLite
    }
    if (s.pendingTools.length === 0) { s.emit('Stop'); break; }

    // ① 权限判定：规则(last-match-wins) → 沙箱能力 → 审批；三态 deny/allow/ask
    const decided = s.pendingTools.map(t => decidePermission(t, s.rules, s.sandbox));
    for (const d of decided) s.emit('PermissionRequest', d);
    const denied = decided.filter(d => d.effect === 'deny');
    if (denied.length) s.tail.push(toolError(denied, 'denied by policy'));   // 拒绝也要回灌模型
    const askList = decided.filter(d => d.effect === 'ask');
    const approved = askList.length ? await s.ui.ask(askList) : [];          // 只问真正需要的
    const runnable = decided.filter(d => d.effect === 'allow').concat(approved);

    // ② 执行：无副作用的并行，写类串行（写冲突的唯一防线是「不并发写」）
    const results = await executeBatched(runnable, {
      parallel: (t) => t.kind !== 'write' && t.kind !== 'patch',
      timeoutMs: (t) => t.timeoutMs ?? 120_000,
      sandbox: s.sandbox,                                   // 见 C.5：进程内能力降级 + 可选 bwrap/seatbelt
    });
    for (const r of results) {
      s.emit('PostToolUse', r);
      s.tail.push(toToolResult(r, { maxBytes: 16_000, spillTo: s.artifactsDir }));
      if (r.touchedPaths?.length) s.touched.add(r.touchedPaths);
    }

    // ③ 预算检查：这里才决定压缩，避免「请求发出后才发现超限」
    if (estimateTokens(s.tail) > s.budget.compactAt) await compact(s);
  }
  await checkpoint(s, snap, s.touched);                     // 可回滚：按 step 记录 diff
  return { turns: step, usage: s.meter.summary() };
}
```

> 与竞品的映射：`snapshotBeforeStep` ≈ opencode 的逐 step 快照；`decidePermission` ≈ opencode 的 last-match-wins + Codex 的三级审批枚举；`compact()` ≈ Claude Code 的「摘要 + 定点重注入」；`s.tail.push(...)` 追加式注入 ≈ Claude Code 把 plan/skill 当消息而非改 system prompt；`executeBatched` 的并行判定 ≈ Codex `admission` 的准入概念。

### B.2 压缩函数（伪代码级，这是最容易做错的一段）

```ts
async function compact(s: Session) {
  const keep = lastTokens(s.tail, s.budget.keepRecentTokens);       // opencode: 默认保留 ~15k 原文
  s.emit('PreCompact');
  // 总结请求复用「同一头段 + 全量 tail」的前缀：warm cache 时最便宜，cold 时最贵（Claude Code 文档明说）
  const summary = await llm.summarize(buildRequest(s.layout, s.tail, []) );
  s.tail = [
    { role: 'user', content: composeCompactSummary(summary), marker: 'compact' },
    ...rehydrate(s),   // 定点重注入清单见下
    ...keep,
  ];
  s.emit('PostCompact');
}

function rehydrate(s: Session): Message[] {
  return [
    projectRulesRootOnly(s),        // 根 AGENTS.md / 无 paths 限定的规则
    memorySummary(s),               // auto memory（跨会话事实，非对话）
    planIfAny(s),                   // 当前 plan 全文
    invokedSkillBodies(s, 5000, 25000), // 单 skill ≤5000 token、总 ≤25000，超出丢最旧
    recentlyTouchedFiles(s, 5, 5000),   // 最近至多 5 个已读/改文件；>5000 token 只留路径引用
  ].flat();
}
```

### B.3 抄这 12 个机制（每条注明来源与代价）

| # | 机制 | 为什么抄（证据） | 代价 |
|---|---|---|---|
| 1 | **头段/尾段分离的前缀稳定布局** | Claude Code prompt-caching 文档：无 per-file/per-segment 缓存，plan/skill 追加为消息；Azure：前 1024 token 差一字符全 miss | 需要严格的 layout 不变量测试 |
| 2 | **缓存与成本面板**（`/cost` 类） | Claude Code `/cost` 给 requests、命中占比、miss 归因、expected rebuild | 每条请求落账（SQLite 足够，实测 1.33M 行/s） |
| 3 | **摘要 + 定点重注入压缩** | Claude Code context-window 文档的重注入清单；opencode 保留 15k 原文 | 注入清单本身会吃掉 token 预算 |
| 4 | **逐 step 快照 + rewind** | opencode 每 step 前/后快照；Claude Code 保留 100 个 checkpoint、`/rewind` 可选只回代码/只回对话 | 磁盘与大仓 IO；须限定只覆盖活动目录、忽略 .git/大文件 |
| 5 | **三态权限 + last-match-wins + 默认 ask** | opencode 权限三元组与匹配语义；Codex `AskForApproval` 四值；Claude Code 六种模式 | 规则解释器要可测（矩阵测试） |
| 6 | **写保护 subpaths（`.git/hooks` 等）** | Codex `WritableRoot.read_only_subpaths` 注释：防止通过改钩子提权 | 跨平台路径规范化 |
| 7 | **单一结构化写原语 `apply_patch`** | Codex 唯一写工具；Cline 按模型选 apply_patch/editor；可回滚与审计的前置条件 | 要处理模型生成的畸形 patch（Aider 榜单把 malformed 单独计分） |
| 8 | **hook 事件总线 + exit code 语义（0/2/其它）+ async 唤醒** | Claude Code hooks：38 事件、exit 2=阻塞、`asyncRewake` 可唤醒模型 | 事件面要小（见不抄 #3） |
| 9 | **子代理后台化 + sessionID 续聊 + 深度/并发硬上限** | opencode subagent 总后台、可续聊、默认深度 1；Claude Code 默认并发 20/嵌套 3 | 内存：worker ≈+22 MB → 本项目应默认更低（C.4） |
| 10 | **worktree 隔离 + auto-commit + 依赖链** | Cline Kanban 每卡片独立 worktree/auto-commit/依赖链；Claude Code `isolation: worktree` | git 操作成本与冲突语义 |
| 11 | **按模型选工具/编辑格式（可配置路由）** | Cline `toolRoutingRules`；Aider 多 edit format 榜单显示 well-formed 率差异 | 需要模型能力表与回归基准 |
| 12 | **把工具描述当产品指标迭代** | Anthropic 多智能体博客：让工具测试 agent 重写 MCP 工具描述后，后续任务完成时间下降 **40%** | 需要 A/B 评测基础设施 |

### B.4 明确不抄的 6 个（附反证）

| # | 不抄 | 反证 |
|---|---|---|
| 1 | **默认多智能体并行 fan-out** | Cognition《Don't Build Multi-Agents》：并行 subagent 产出风格碎片、父 agent 收拾；Anthropic 自己也说「多数编码任务可真正并行的子任务比研究少」且多 agent ≈15× token |
| 2 | **中途重建/改写 system prompt 承载计划** | 违反 A.5 约束①②，直接打掉前缀缓存；Claude Code 明确把 plan 作为消息保留 |
| 3 | **40 个 hook 事件全量对齐** | 事件面 = 维护面；先做 6 个（PreToolUse/PostToolUse/UserPromptSubmit/Stop/SessionStart/PreCompact），其余按需求加 |
| 4 | **v1 自研语法/语义代码图谱** | 成本最高的部分；opencode/Crush 用现成 LSP，Claude Code 的 LSP 工具也是接外部 server；v1 用 ripgrep + LSP 客户端，图谱 v2 再做 |
| 5 | **v1 自建容器沙箱为默认** | 容器带来启动与挂载复杂度；Codex 的做法是「进程内策略 + 平台沙箱二进制可选」，Claude Code 也是「受限 + 逃生阀」 |
| 6 | **为启动速度改写 Rust** | 实测 Node 44 MB/20 ms 属可接受量级（长驻 CLI）；Rust 只在需要分发单二进制时才划算，而 SEA 的 x64 macOS 支持缺失 |

---

## C. 子代理隔离与调度（含多智能体实证）

### C.1 什么时候并行真的有效（有数据的三条）

| 证据 | 数字 | 含义 |
|---|---|---|
| Anthropic 多智能体研究系统博客（https://www.anthropic.com/engineering/multi-agent-research-system） | Opus 4 lead + Sonnet 4 subagents 比单 Opus 4 高 **90.2%**（内部 research eval）；BrowseComp 上三因素解释 **95%** 方差，**token 用量单独解释 80%** | 并行有效的前提是「可独立探索的子任务」+「预算换质量」 |
| 同上 | 多智能体 ≈**15×** chat token（单 agent ≈4×）；并行化（3–5 subagent 各并行 3+ 工具）把研究时间最多缩短 **90%** | 成本必须可预算化，否则不可控 |
| 同上（作者自己指出的边界） | 「多数编码任务可真正并行的子任务比研究少，且 LLM agent 目前不擅长实时协调/委派」 | **编码 harness 不能照搬 research 的 fan-out 比例** |
| Cognition《Don't Build Multi-Agents》（https://cognition.ai/blog/dont-build-multi-agents） | 原则 1：子代理必须共享**完整 trace** 而非单条消息；原则 2：动作携带隐含决策，冲突决策产生坏结果 | 默认单线程；超长任务用专用压缩模型 |
| Claude Code subagents 文档 | 非 fork 子代理**看不到父对话历史**；fork 子代理因前缀完全一致，首请求**直接命中父缓存** | 「fork 用于继承、fresh 用于隔离」是缓存驱动的设计选择 |
| Claude Code prompt-caching 文档 | 同前缀 fan-out 时，除第一个外**默认最多 hold 5 秒**等第一个把前缀写进缓存 | 并行度与缓存命中率存在显式权衡，且已被产品化 |

**结论（进设计）**：并行只用于「读多写少、可切分、结果可校验」的探索类子任务（搜代码、读文档、跑只读分析）；写操作默认串行；fan-out 规模由 token 预算反推，不由 agent 数量决定。

### C.2 组织架构式编排：有效性分级（哪些有数据、哪些是营销）

| 模式 | 代表 | 公开证据 | 判定 |
|---|---|---|---|
| orchestrator-worker（lead 规划 + 并行 worker + 自己汇总） | Anthropic research system | 90.2% 提升、15× 成本、95% 方差归因 | **有效**（限定在可并行研究类任务） |
| 角色流水线 / SOP（PM→架构→开发→测试→文档） | MetaGPT（README：product managers/architects/project managers/engineers + SOP）、ChatDev（CEO/CTO/Programmer + ChatChain/Phase/Role） | 仅有论文与产品宣称，**无公开的、可复现的 harness 级对照数据** | **保留为 prompt/流程模板，不作为并发架构** |
| 角色自治 crews | CrewAI（Crews 自治 + Flows 精确控制双轨） | README 为产品描述；无独立对照数据 | 同上：抄「Flows（事件驱动确定性）」不抄「Crew 自由对话」 |
| 事件驱动 actor / 消息总线 | AutoGen（AgentChat + Core 分层；注意 LICENSE 为 **CC-BY-4.0**） | 框架层事实可核实；效果无对照数据 | 抄「消息/事件解耦」的工程形态 |
| leader 委派 pipeline | AgentScope 2026-09 `TeamPipeline` | 文档级事实 | 与 C.1 的 orchestrator 同构 |
| 状态图 + 持久化 checkpoint | LangGraph（低层状态图编排 + checkpointer） | 机制事实可核实 | **抄 checkpoint/恢复语义**，不抄图 DSL 复杂度 |
| 全自主 SWE（Devin 类） | Cognition Devin | 官方文档站为 JS 渲染，**内部机制未核实（⚠️）**；Cognition 自己的博客反而劝「不要多 agent」 | 只引用其博客原则，不引用其架构 |

### C.3 写冲突的四种防线（按强度递增，全部要有）

1. **默认不并发写**：同一 turn 内写类工具串行执行（B 节 `executeBatched` 的 `parallel: t => t.kind !== 'write'`）。
2. **写作用域声明（advisory）**：任务创建时登记 `write_scopes: string[]`（路径前缀），调度器在派发前检测重叠并告警；这是「软锁」，防误撞不防恶意。
3. **git worktree 硬隔离**：每个写型子代理独立 worktree + auto-commit（Cline Kanban 每卡片独立 worktree；Claude Code `isolation: worktree` + `EnterWorktree/ExitWorktree`），由主 agent 用 `git diff`/rebase 合并。
4. **依赖图 + 门禁**：任务有 `blockedBy`（Claude Code hooks 里有 `TaskCreated/TaskCompleted` 事件；Kanban 有依赖链），下游任务只能在上游 **完成且验证通过** 后解锁。

> 反面案例（Anthropic 自述的早期失败模式）：简单查询派生 50 个 subagent、无限搜索不存在的来源、subagent 之间用过多 update 互相干扰、委派描述含糊导致重复劳动。→ 必须给委派消息定 schema：`{goal, out_of_scope, files_to_read, expected_output_schema, budget}`。

### C.4 调度参数（按本项目内存实测反推，不照抄竞品）

| 参数 | 竞品默认 | 本项目建议 | 依据 |
|---|---|---|---|
| 并发子代理数 | Claude Code 20；opencode 无显式上限 | **4**（可配 1–8） | worker ≈ +22 MB/个（实测）；4 worker 峰值 95 MB，加上 44 MB 地板仍在 150 MB 内 |
| 嵌套深度 | Claude Code 3；opencode 1 | **1**（v1） | Anthropic 明确说 agent 不擅长委派；深度每加一层，上下文传递损耗与成本指数上升 |
| 子代理启动上下文 | 非 fork=无父历史；fork=完全继承 | **默认 fork 前缀**（同 system+工具+项目规则），对话历史按需切片 | fork 首请求命中父缓存（Claude Code 文档原文）；fresh 则全量重建 |
| 子代理执行单元 | 进程内异步 / 独立进程 | **进程内 async 任务为主，重活（全仓索引、长测试）走 `child_process`/worker** | 进程内省 22 MB/worker；但 CPU 密集会阻塞 event loop，须分流 |
| 结果回传 | 结构化消息 + 完成通知 | **结果 schema 强校验 + 摘要 ≤N token + 产物落盘只回路径** | 防止子代理把 10k token 原始日志灌回父上下文（Anthropic 的 context 截断教训） |
| 超时/预算 | 各产品分散 | 每子代理 `{tokenBudget, wallClockMs, maxToolCalls}`，超限即中止并返回部分结果 | Anthropic 博客的「按复杂度分配算力」提示词约定：简单 1 agent/3–10 calls |

### C.5 汇总与验证（父 agent 必须做的三件事）

1. **统一再读**：父不信任子代理的「已完成」，自己跑 `git diff` + 测试命令（Claude Code hooks 的 `Stop`/`SubagentStop` 即为此设计的介入点）。
2. **冲突消解**：worktree 合并时按依赖拓扑序 rebase；有冲突则回退到串行重做该作用域。
3. **可追溯**：每个子代理一条 ledger 记录（model、tokens、cached_tokens、工具次数、产出文件、验证结果），落 SQLite；这是成本归因与「哪个角色值得保留」的唯一依据。

### C.6 接入清单（三档，按 star 证据与必要性）

| 档位 | 项目 | 理由（一句） | 代价 |
|---|---|---|---|
| **默认必装** | ripgrep（二进制） | 全仓搜索的延迟下限，比自研索引快一个量级 | 需随包分发二进制（~5 MB/平台） |
| 默认必装 | node:sqlite（内置） | 会话/事件/成本/任务板一体，零依赖 | Stability 1.2 RC → 锁 Node 主版本 |
| 默认必装 | MCP 客户端（stdio + http） | 扩展生态唯一事实标准，且不引入运行时依赖 | 需处理 server 崩溃/握手超时 |
| 默认必装 | LSP 客户端（接外部 language server） | 定义/引用/诊断是代码图谱的最低成本替代 | 每个语言一个 server 进程（内存+启动） |
| 可选 | tree-sitter 解析（wasm 或 prebuilt） | 结构化 chunk/AST 级编辑校验 | 每语言一个 grammar，包体积大 |
| 可选 | git worktree 调度 | 并行写隔离的唯一硬方案 | 依赖 git ≥2.5；磁盘复制成本 |
| 可选 | A2A 客户端 | 未来跨 agent 互操作；当前生态未成熟（star 高但落地少） | 协议面大，v1 不值得 |
| **拒绝** | 自研向量库/嵌入索引（v1） | 维护成本高、与 grep+LSP 收益重叠，且 embedding 需额外网络/模型 | — |
| 拒绝 | 自研容器沙箱运行时 | 见 B.4#5 | — |
| 拒绝 | 多 agent 自由对话框架（Crews 式） | 无对照数据 + Cognition 反证 | — |

### C.7 与本 harness 的集成点（TS/Node、仅 OpenAI 兼容、低内存、单进程）

| 集成点 | 形态 | 依赖/网络 | 成本评估 |
|---|---|---|---|
| 主循环 + 工具执行 | **同进程** async（无子进程） | 无 | 0 额外内存（复用主进程） |
| LLM 调用 | `fetch` + SSE 手写解析（不引 SDK） | 需网络 | 避免 5–10 MB SDK 依赖；自己控制 `stream_options:{include_usage:true}` 拿 usage |
| 状态/成本/任务板 | `node:sqlite`（WAL） | 无 | 实测 1.33M 行/s，无原生编译 |
| 重活隔离 | `worker_threads`（+22 MB）或 `child_process` | 无 | 只给「全仓索引/长测试」用，不做默认 |
| LSP | 外部语言 server 子进程（stdio） | 无 | 每语言 ~100–300 MB（语言 server 自身），按需懒启动 |
| MCP server | 外部子进程 | 视 server | 每个 server 独立崩溃域，需 supervisor |
| 插件 | **同进程 dynamic import + 权限受限 module 包装** | 视插件 | 无进程边界 = 无隔离 → 插件必须过 allowlist + 显式权限声明 |
| 遥测 | 本地 SQLite + 可选 OTLP | 可选网络 | 默认关闭 |

---

## D. 评测矩阵与风险

### D.1 基准适用性（抓取日 2026-11-28，口径与坑）

| 基准 | 规模/口径（已核实） | 适用范围 | 坑 |
|---|---|---|---|
| SWE-bench **Verified** | 500 实例（人工过滤）；原版 2294（12 个 Python 仓库）；榜单默认视图统一在 **mini-SWE-agent 环境**跑（Bash Only 500） | Python issue 修复的端到端能力 | ①单语言；②**环境是 mini-SWE-agent**，别把它当「你的 harness」成绩；③通过率高 ≠ 用户体感（真实仓无测试脚手架） |
| Terminal-Bench 4.1 | 按 model+agent 组合排名并给 ±CI/tokens/美元；榜首 Copilot Fusion(max)/GitHub Copilot **71.2% ±2.9%**（3.3B tokens/$2.0k），Opus 5.5/Claude Code **65.8% ±3.1%**（$4.7k），GPT-6.2/Codex **62.1% ±2.3%** | 终端任务的 harness 级对比（**最贴近本项目**） | ①同一模型换 harness 差数个百分点、成本差 10×+；②CI ±3% 意味着小差异不显著；③任务分布偏 sysadmin/脚本 |
| Aider polyglot | 225 道 Exercism（C++/Go/Java/JS/Python/Rust）；榜首 gpt-5(high) 88.0%、$29.08、194s/case；**pass@1 52.0% vs pass@2 88.0%** | 编辑格式/接口可用性 + 多语言正确性 | ①榜单同时记录 well-formed/malformed/lazy comment/syntax error——**这是它能被当工程指标的原因**；②只报 pass 率不报 well-formed 率会掩盖 ACI 问题 |
| RepoBench | 仓库级**代码补全**（跨文件上下文检索），Python/Java | 检索/补全质量 | **不是 agent 基准**，不能当 harness 端到端指标（常见误用） |
| Commit0 | 54 个核心 Python 库从 commit 0 重写并过单测（含 spec/文档/lint+type check） | 从零实现能力 | 规模小、Python only；适合做「从规格到实现」的内部回归 |
| SWE-Lancer | 1400+ Upwork 任务、总价值 $1M；独立任务用工程师三重验证的端到端测试评分，管理任务比对原 manager 选择；公开子集 Diamond | 经济价值加权 + 管理决策 | 官方结论「frontier models 仍解决不了多数任务」→ 天花板低、区分度在低成本段 |
| tau-bench | 模拟用户 × 带域 API 多轮对话；指标 **Pass^1..Pass^4**（一致性）；airline TC Pass^1 0.460→Pass^4 0.225 | 多轮交互可靠性 | 仓库自述**已过时**（airline/retail 未更新），应改用 tau2/tau3-bench |
| Multi-SWE-bench | **7 语言 1,632 实例**（Java/TS/JS/Go/Rust/C/C++，68 标注员从 2456 候选筛出）；mini 400、flash 300 | 多语言 issue 修复 | 实例由标注产出，难度分布与真实仓不同；评测需自建镜像 |

### D.2 本项目应建的四层评测（从便宜到贵）

| 层 | 指标 | 方法/工具 | 频率 |
|---|---|---|---|
| L0 启动/内存回归 | 冷启动 wall、常驻 RSS、bundle 体积、worker 数 | 本机实测脚本（`perf_counter` + `process.resourceUsage().maxRSS`）；本机**未安装** hyperfine//usr/bin/time/heaptrack/valgrind，需在 CI 安装后替换 | 每 PR |
| L1 接口可用性 | 工具调用 well-formed 率、patch 应用成功率、畸形 JSON 率 | 自建 200 条固定请求集（Aider 榜单同款思路） | 每模型/提示变更 |
| L2 任务成功率 | 内部 20–50 条真实任务（含 repo 内 issue）+ SWE-bench Verified 子集 + Terminal-Bench 子集 | 统一容器、统一预算（token/时间上限） | 每周 |
| L3 经济性 | 每任务 $、tokens、cached_tokens 占比、墙钟时间 | SQLite ledger + 报表（Terminal-Bench 也这么报） | 每次发版 |

**测量工具清单（含本机可用性）**：`hyperfine`（未安装，启动基准首选）、`/usr/bin/time -v`（未安装，RSS 峰值）、`heaptrack`/`valgrind --tool=massif`（未安装，堆归因）、`criterion`（Rust 微基准，本项目不用）、Node 自带 `--cpu-prof`/`--heap-prof`/`process.resourceUsage()`（可用）。

### D.3 风险与反面证据（这是最该被质疑的部分）

| 风险 | 具体证据 | 缓解 |
|---|---|---|
| **多智能体被高估** | Anthropic 自述多 agent ≈15× token 且「编码任务并行度低」；Cognition 明确劝退；SWE-agent 官方称自己被 100 行级 mini 取代 | 默认单 agent，fan-out 需显式预算与白名单场景 |
| **榜单不可跨 harness 比较** | Terminal-Bench 同模型不同 harness 差 3–9 个百分点、成本差 10×+；SWE-bench 默认视图固定在 mini-SWE-agent 环境 | 只与同 harness、同预算的结果比；发布时标注环境 |
| **启动性能注定落后 Rust** | 实测 34× 启动差、44 MB 地板；`NODE_COMPILE_CACHE` 仅 −4% | 接受并做长驻/单进程；把「进程启动数」本身当指标 |
| **`node:sqlite` 仍是 RC** | 官方 Stability 1.2；SEA 的 macOS x64 不在常规 CI | 锁 Node 主版本（24.x），SQLite 访问封装成接口，可替换 |
| **闭源产品事实易漂移** | Claude Code/Cursor 无源码，文档随版本变（hooks 页 301 KB 且含 v2.1.295 这类版本化字段） | 引用时标日期；关键事实做可执行复现脚本 |
| **许可与供应链** | AutoGen 为 **CC-BY-4.0**（非代码许可）；MCP 规范 license 未核实；插件同进程运行无隔离 | 依赖三档准入 + license 扫描 + 插件 allowlist |
| **压缩会丢关键状态** | Claude Code 需要一长串「压缩后重注入」清单，说明朴素摘要不够 | 用「压缩后任务能否继续」做回归测试 |
| **缓存收益依赖服务端** | Azure 仅 ≥1024 token 且前缀全等才命中；DeepSeek 是尽力而为；部分网关会剥掉 cache 控制字段 | 把 cache 命中率做指标并设降级策略（不假设命中） |

---

## E. 验证：4 问 + 顶尖团队会多做但没被要求的 12 件事

### E.1 顶尖专家会多做哪些没被要求的事

| # | 事项 | 依据/来源 |
|---|---|---|
| 1 | **把前缀布局写成不变量测试**（头段哈希在会话内不变） | Azure「前 1024 token 差一字符全 miss」；Claude Code「无 per-file 缓存」 |
| 2 | **每条请求记账**（cached/prompt/output token + miss 归因） | Claude Code `/cost` 面板同款字段；Terminal-Bench 报 cost |
| 3 | **压缩后重注入白名单**（规则/memory/plan/skill/最近文件） | Claude Code context-window 文档重注入清单 |
| 4 | **逐 step 快照与 rewind**（不只 per-turn） | opencode 每 model step 前后快照；Claude Code 100 checkpoints |
| 5 | **`.git/hooks` 等提权路径写保护** | Codex `read_only_subpaths` 注释理由 |
| 6 | **工具描述 A/B 迭代**（把描述当产品文案） | Anthropic：重写 MCP 工具描述后完成时间 −40% |
| 7 | **按模型路由编辑格式** | Cline `toolRoutingRules`；Aider 多 edit format + well-formed 指标 |
| 8 | **委派消息 schema 化**（goal/out_of_scope/schema/budget） | Anthropic 早期失败模式：委派描述含糊导致重复劳动 |
| 9 | **预算三元组**（tokens/墙钟/工具调用数）逐子代理 | Anthropic「按复杂度分配算力」提示词约定 |
| 10 | **同前缀 fan-out 的轻微错峰**（等首个请求写入缓存） | Claude Code 默认 hold 5 秒的 fan-out 技巧 |
| 11 | **插件/工具白名单 + 供应链审计** | AutoGen 的 CC-BY 许可、闭源产品无源码审计面 |
| 12 | **失败可恢复**（resume/重试/checkpoint/决策级 tracing） | Anthropic 多 agent 博客的生产建议原文 |

### E.2 他们会从哪些原始素材入手

1. **官方文档的 markdown 直出端点**（`code.claude.com/docs/en/*.md`、`opencode.ai/docs/*.md`、`docs.cline.bot/*.md`、`goose-docs.ai/docs/*.md`）——比 HTML 抓取稳定、可 diff。
2. **竞品源码**：`codex-rs`（唯一能读到的 Rust 生产实现）、`gemini-cli`/`opencode`/`cline`（TS 同栈，可直接借结构）。
3. **`llms.txt` 全量语料**（`geminicli.com/llms.txt` 968 KB）——一次性拿到全站文档。
4. **基准的原始 HTML/JSON**（不是二手博客）：swebench 榜单、tbench 榜单、aider leaderboard、arXiv 摘要页。
5. **本机可复现的微基准**：自己生成 50 模块/626 KB bundle 测启动（本文所有 Node 数字的来源）。
6. **论文**：SWE-agent (arXiv 2405.15793, ACI 概念)、SWE-Lancer (2502.12115)、RepoBench (2306.03091)、Multi-SWE-bench。

### E.3 具体方法与工具

- **抓取**：`curl` 直取 `.md`；GitHub 页面内嵌 JSON 正则 `"stargazerCount":(\d+)`（API 限流时唯一可靠途径）；`grep -o` 提取关键字段而非整页转文本。
- **验证可执行化**：每条架构结论写一个最小复现（例如「压缩后重注入」用小脚本模拟预算 → 检查保留集合）。
- **性能**：`hyperfine`（未装，需装）/`/usr/bin/time -v`（未装）/`heaptrack`、`massif`（未装）；本机替代：`python3` + `perf_counter` + `process.resourceUsage().maxRSS`；Node `--cpu-prof`/`--heap-prof`。
- **隔离实验**：`git worktree` 跑并发写实验，统计冲突率；SQLite 记 ledger 做成本归因。
- **对比**：固定模型、固定预算、固定任务集，只改 harness —— Terminal-Bench 的做法就是标准答案。

### E.4 除我们之外，谁能证明结论正确

1. **任何第三方按本文附录脚本在本机复跑**（启动/RSS/SQLite 数字可完全复现）。
2. **基准官方榜单**（Terminal-Bench、SWE-bench 的提交记录与 CI 区间）——外部可查。
3. **上游维护者**（文档/源码的 issue、PR、release note 是可引用的第三方事实）。
4. **内部 CI 回归**（L0–L3 四层评测的持续数据）。
5. **合规/审计同事**（license 与供应链结论需第三方复核，尤其 CC-BY-4.0 与未核实项）。

---

## 附录 1 · 本机实测原始数据（🔬 2026-11-28，Node v24.20.0 / rustc 1.98.1 / 22 核 / 30 GiB）

| 实验 | 结果 |
|---|---|
| `/bin/true` 基线 | 0.45–0.48 ms |
| rust hello（rustc -O，4.5 MB 二进制） | 0.61 ms（p10 0.54/p90 0.89），VmHWM 2040 kB |
| `node -e ""` | 19.5–20.6 ms（p10 18.8/p90 23.5），自报 RSS 40.8 MB |
| `node --version` 快路径 | 2.5 ms |
| `require('node:fs')` / `require('node:sqlite')` | 19.1 ms / 19.5 ms（模块加载≈0 增量） |
| `node app.ts`（原生类型擦除） | 51.0 ms（p10 49.3），RSS ~61.7 MB |
| ESM 1/200 模块懒加载 vs 全量 eager | 24.3 ms vs 47.4 ms（≈+0.12 ms/模块） |
| worker_threads | 1 个：24.0 ms、峰值 62.6 MB；4 个：33.05 ms、峰值 95.3 MB（≈+22 MB/worker） |
| node:sqlite（WAL，单事务 5 万行） | 37.6 ms（1.33M 行/s）；count(*) 0.07 ms；点查 0.038 ms；LIKE 全扫 6.3 ms |
| Rust Vec<50k>+HashMap | 4.6 ms；2 万次查找 1.3 ms；VmHWM 6.7 MB；二进制 4.57 MB |
| 51 模块 ESM 应用（main.js+m0..m49） | 无缓存 33.2 ms（p90 36.3）；`NODE_COMPILE_CACHE` cold 36.3 / warm 32.0 ms（目录 50.9 KB） |
| 626 KB 单文件 bundle | 无缓存 134.6 ms（p90 145）；compile cache cold 136.4 / warm 129.1 ms（cache 762 KB） |
| RSS 调参（空跑） | default 44,536 kB；`--optimize-for-size` 44,712；`--max-semi-space-size=1` 44,420；`--max-old-space-size=64` 44,352；`--jitless` 44,472；`--no-opt` 44,588（**全部无效**） |

脚本：`/tmp/bench_start.py`、`/tmp/bench_node.py`、`/tmp/bench_node2.py`、`/tmp/bench_cc.py`、`/tmp/bench_big2.py`、`/tmp/bench_rss.py`；结果 JSON 在 `/tmp/archscout/bench_*.json`。

## 附录 2 · URL 清单（关键结论的出处）

**官方文档**
- Claude Code：https://code.claude.com/docs/en/overview.md ｜ subagents ｜ skills ｜ hooks ｜ permissions ｜ permission-modes ｜ context-window ｜ checkpointing ｜ prompt-caching ｜ costs ｜ agent-teams ｜ sandboxing ｜ tools-reference ｜ plugins ｜ mcp ｜ memory ｜ settings（均为 `/docs/en/<page>.md`）
- Gemini CLI 全量语料：https://geminicli.com/llms.txt
- opencode：https://opencode.ai/docs/agents.md ｜ permissions ｜ tools ｜ compaction ｜ snapshots ｜ warming ｜ plugins ｜ skills ｜ mcp-servers
- Cline：https://docs.cline.bot/ ｜ Aider：https://aider.chat/docs/repomap.html 、https://aider.chat/docs/leaderboards/
- Goose：https://goose-docs.ai/docs/permissions/ ｜ Node：https://nodejs.org/api/sqlite.html 、https://nodejs.org/api/single-executable-applications.html 、https://nodejs.org/api/module.html#moduleenablecompilecachecachedir
- Azure OpenAI prompt caching：https://learn.microsoft.com/en-us/azure/ai-foundry/openai/how-to/prompt-caching
- vLLM APC：https://docs.vllm.ai/en/latest/features/automatic_prefix_caching.html ｜ DeepSeek KV cache：https://api-docs.deepseek.com/guides/kv_cache

**源码**
- https://github.com/openai/codex （`codex-rs/protocol/src/protocol.rs` 的 `AskForApproval`/`SandboxPolicy`；`codex-rs/linux-sandbox/`）
- https://github.com/google-gemini/gemini-cli ｜ https://github.com/sst/opencode ｜ https://github.com/cline/cline ｜ https://github.com/block/goose ｜ https://github.com/All-Hands-AI/OpenHands

**设计与论文**
- https://www.anthropic.com/engineering/multi-agent-research-system
- https://cognition.ai/blog/dont-build-multi-agents
- https://arxiv.org/abs/2405.15793 （SWE-agent ACI）｜ https://arxiv.org/abs/2502.12115 （SWE-Lancer）｜ https://arxiv.org/abs/2306.03091 （RepoBench）
- https://www.swebench.com/ ｜ https://www.tbench.ai/ ｜ https://github.com/multi-swe-bench/multi-swe-bench ｜ https://github.com/sierra-research/tau2-bench

## 附录 3 · 未核实清单（明确不当作结论）

1. **Claude Code 的 LICENSE**：仓库内未发现 LICENSE 文件，按「闭源分发」处理，未核实具体条款。
2. **Crush 的许可证**：README 未给 SPDX 标识，未核实。
3. **Amazon Q Developer CLI 的许可证**：常见 LICENSE 文件名未命中，未核实。
4. **MCP 规范仓库的许可证**：未抓到 LICENSE 正文，未核实。
5. **Cursor CLI 的 star 数与实现**：无公开源码仓库，只有官方页面自述，未核实。
6. **Devin 的内部架构**：文档站 JS 渲染，未核实；仅引用 Cognition 博客的原则性论述。
7. **Gemini CLI 的沙箱/Policy Engine 细节、子代理隔离模型**：有文档页但未逐条核对，未核实。
8. **各竞品的启动时间与常驻内存**：无官方数字，本机未安装竞品 CLI 实测，全部未核实（唯一可比的只有本文 Node/Rust 基线）。
9. **Goose 的压缩阈值、Cline 的上下文阈值**：文档未给数值，未核实。
10. **Codex 的 macOS seatbelt 与 Windows 沙箱实现细节**：只读了 Linux 侧源码，未核实。
