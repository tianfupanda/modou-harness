# 03 代码图谱深度集成：把图谱做成底座，而不是插件

> 依赖证据：`research/03-codeintel-landscape.md`（选型）、本仓库 `research/evidence/codegraph-source-notes.md`（源码笔记）
> 结论先行：**codegraph 进程内嵌入 + 符号级主检索（query/node/callers）+ 覆盖度自检 + 残留下下文治理**。**explore 降为概览工具、硬顶 4,000 字符**，主检索是 query/node/callers（evidence/11 §4；机制见 evidence/10 §10.3：省 token 来自单次输出体量变小，不是调用次数减少）。四件事缺一不可，否则图谱会退化成"多一个要 prompt 才想起来的工具"。

## 1. 定位

代码图谱在本 harness 里不是"一个可选工具"，而是**默认检索面（default retrieval substrate）**：

- 所有角色获取代码事实的第一入口是图；纯文本 Read/Grep 是**降级路径**，且被计数、被审计。
- 图查询返回的源码必须与 `Read` 逐字节同构（同 `<n>\t<line>` 行号格式），否则 agent 会二次读取，省下的 token 又还回去。
- 图的**盲区**（动态分派、跨语言、生成代码、非代码资产）显式建模、显式降级、显式度量，而不是假装没有。

## 2. 事实基线（2026-11-28 实测，非营销转述）

来源：上游仓库源码 pin 至 `main`、`schema.sql`、`docs/benchmarks/*` 原始矩阵、npm registry 元数据。

| 事实 | 数值/结论 | 证据 |
|---|---|---|
| 社区规模 | 79,006 stars、5,271 forks、MIT、TypeScript | GitHub 页面（2026-11-28 抓取） |
| 发布物 | `@colbymchenry/codegraph@1.6.5`；解包 1.8MB；6 个平台可选二进制依赖 | npm registry |
| 运行时 | Node `>=20 <25`；**库嵌入需 Node ≥22.5**（`node:sqlite`） | package.json / AGENTS.md |
| 架构 | Rust 原生 kernel（20 语言 tree-sitter，一文件一次边界穿越）→ SQLite（WAL+FTS5）→ 引用解析 → watcher 增量 | README / src/db / src/extraction |
| 数据模型 | `nodes/edges/files/unresolved_refs` + `schema_versions`；边唯一索引含 `IFNULL(line,-1)` | src/db/schema.sql |
| 查询能力 | callers/callees、impact radius、fan-in/out、top-depended-on、受影响文件计数、FTS 搜索、context 构建 | src/index.ts |
| 正确性态度 | 不做正确性校验（编译器/测试仍是权威）；解析是 best-effort 名字匹配 | src/mcp/server-instructions.ts |
| A/B（37 cell） | 文件读取 **159→38（−76%）**，grep **72→22（−69%）**；with 臂 0 Bash / 0 子代理。**上游自报、单次、未被本机复现**，只作机制参考、不作本方案口径 | docs/benchmarks/codegraph-ab-matrix.md（上游）；本机复跑见 evidence/10 §10–§11 |
| A/B 成本 | 短任务上 with 臂更贵（$15.4 vs $13.8）；墙钟均值 38s vs 48s；大仓库优势显著（jellyfin 51s vs 212s）。同为**上游自报、单次、未被本机复现**（本机 evidence/10 §10.3 复跑：调用次数 20–23→26 未降，收益来自单次输出体量） | 同上 |
| 残留下下文 | 会话末检索上下文**多约 80%**（VS Code 67k vs 18k tokens） | docs/benchmarks/residual-context-occupancy.md |
| 工具采用率 | 流程类问题中 trace 工具采用 **3/37**；"引导改写"反而回退基线 | docs/benchmarks/call-sequence-analysis.md |
| 索引性能 | Swift 编译器 27k 文件约 100s；改一个文件 resync ~4s；2 核/6GB 的 Linux kernel 70k 文件 <12min | README "Built for speed" |
| watcher | 单文件保存 300ms 去抖后触发（debounce，非 p95 口径）；4,400 文件项目 sync ~0.3s | README |
| 启动优化 | `lazy-engine.ts`：extraction/resolution（约 90% 代码）惰性加载，读路径不加载 | src/lazy-engine.ts |
| MCP 形态 | 默认只暴露 `codegraph_explore`；server instructions 在 initialize 注入 | src/mcp/server-instructions.ts |

**证据强度分层**（写方案时必须区分）：
- 强证据：源码可直接读到的机制、schema、API；37-cell 矩阵的原始表格与复跑脚本。
- 中证据：README 的索引耗时（机器相关，未公开完整脚本）。
- 弱证据：单一 A/B 比例（只跑 1 次/臂，作者自述方差真实）；"2–7× 快于竞品"未给对手名单与版本。

> 因此本方案**不引用**任何"比 X 快 N 倍"的绝对结论，只引用方向与机制，并在 07 章用我们自己的 A/B 复测。

## 3. 为什么进程内嵌入，而不是 MCP 子进程

| 维度 | 进程内嵌入 | MCP 子进程（上游默认形态） |
|---|---|---|
| 首轮可用性 | 启动即就绪或明确"索引中" | 上游实测首轮 pending 会导致 agent 整轮用不上图 |
| 延迟 | 函数调用 + SQLite（亚毫秒~毫秒） | JSON-RPC + 进程调度 + 序列化 |
| 上下文控制 | 我们拥有输出预算、去重、压缩 | 协议黑盒，只能整包接收 |
| 内存 | 共享 V8 堆；kernel 线程池可控 | 第二套 runtime + DB 连接，常驻翻倍 |
| 部署 | `npm i` 即用 | 需 PATH/安装脚本/版本探测 |
| 崩溃隔离 | 需自己兜底（try/catch + 重建连接） | 天然隔离 |

结论：**嵌入为主，MCP 客户端为可选兼容能力**（让用户接外部工具），不作为自身图谱路径。

嵌入的三个前提（缺一不可）：
1. Node ≥ 22.5，直接用 `node:sqlite`（无 native 编译步骤）。
2. 平台二进制缺失/ABI 不匹配时**静默回退 WASM**，绝不让索引失败（上游 kernel loader 已这么做，我们沿用并加指标）。
3. 启动路径只加载 `CodeGraph` 读半边（lazy engine），索引/解析在 worker 线程。

## 4. 集成架构

~~~text
┌─────────────────────────────── Modou 进程（单进程） ───────────────────────────────┐
│  Org Runtime（角色/DAG/租约/证据）                                                │
│        │                                                                          │
│  Retrieval Protocol  (`query / node / callers / explore / trace / impact / read / search`)           │
│        │  预算器 · 去重账本 · 新鲜度闸门 · 覆盖度自检 · 熔断器                       │
│  Graph Service（单连接、prepared stmts、worker 查询、releaseMemory）               │
│        │                                                                          │
│  codegraph facade（lazy engine）─── 可选 native kernel（.node，失败回退 wasm）      │
│        │                                                                          │
│  .codegraph/codegraph.db（上游 schema，只读语义；我们只触发索引/sync）              │
│  .modou/modou.db（我们的任务/租约/证据/trace；独立文件，ATTACH 只读 join）           │
└───────────────────────────────────────────────────────────────────────────────────┘
~~~

分层职责：
- **Graph Service**：唯一持有 `CodeGraph` 实例；封装 `init/open/indexAll/sync/watch/getImpactRadius/buildContext`；所有调用可取消（AbortSignal）、可超时、可熔断。
- **Retrieval Protocol**：把"图能力"翻译成 agent 可用的最小工具面；所有输出过预算器与去重账本。
- **Org Runtime**：角色只表达意图（"我需要改 X 的鉴权流程"），不直接拼 SQL 或路径。

## 5. 数据所有权与升级策略

**原则：上游数据只读语义，harness 数据独立。**

- `.codegraph/codegraph.db`：我们只通过 `CodeGraph` API 写入（index/sync），**不手工改 schema、不迁移**。启动时校验 `schema_versions`；不匹配 → 触发一次重建索引（可取消）而不是就地 ALTER。
- `.modou/modou.db`：任务 DAG、写域租约、证据包、会话 trace、覆盖度事件、成本账本。通过 `ATTACH DATABASE ... AS modou` 只读 join 图数据（例如"某任务触碰的符号所在文件 → 依赖测试"），不写回图。
- 版本 pin：`@colbymchenry/codegraph` 固定为 `1.6.5`（精确版本，非 `^`）。升级流程 = 契约测试（见 §14 升级闸门 ①）+ 全量重建索引 + A/B 复测，三步全过才 bump。**本机复跑用的是 `1.6.2`**（`codegraph --version` 实测），见 evidence/10 §11；设计 pin 仍是 `1.6.5`，差异在复现环境，不在设计口径。
- 离线：平台二进制与 npm 包走内网镜像；不依赖运行时网络。

## 6. 检索协议 v1（核心设计）

### 6.1 工具面（对 agent 暴露的只有 8 个）

| 工具 | 输入 | 输出 | 预算 | 何时用 | 何时禁用 |
|---|---|---|---|---|---|
| `modou_query` | 符号名/模糊串 + 可选路径过滤 | 命中符号列表（file:line + 签名，不含源码） | ≤2,000 字符 | **主检索入口**，定位首选 | 已知精确 file:line |
| `modou_node` | 符号 id 或 `file:line` | 单个符号的定义片段 + 调用者/被调用者计数 | ≤1,500 字符 | 看定义、确认签名、改前核对 | 需要跨文件流程 |
| `modou_callers` | 符号 id + depth（默认 1） | 直接调用者列表（可升 depth） | ≤1,500 字符 | 改签名/删符号前反查 | 需要完整影响面（用 impact） |
| `modou_explore` | 自然语言问题，或符号/文件名词袋 | **概览**：按文件分组的结构 + 少量源码 + 调用路径摘要 + 覆盖度信号 | **硬顶 4,000 字符** | "这块大概怎么组织"的概览 | 定位与精确片段（改用 query/node） |
| `modou_trace` | 两个（或多个）符号名 | 只给路径与每跳边类型（含动态分派跳），源码按需 | ≤4,000 字符 | "X 如何到达 Y" | 非流程问题 |
| `modou_impact` | 符号/文件 + depth | 反向依赖、受影响文件、候选测试、风险分 | ≤6,000 字符 | 改前评估、测试选择 | 探索未知区域 |
| `modou_read` | 文件 + 行区间（或符号） | 与 Read 完全同格式的片段 | 按需（与 02 的 `file_read` 同口径 ≤8K） | 图谱明确未覆盖、或文件已变更 | 能用 node/query 时优先 |
| `modou_search` | 正则 + 路径 glob + 上限 | 命中行（截断） | ≤4,000 字符 | 非代码资产、图工具返回空 | **禁止用于复核图结果** |

> 预算均为**硬顶**（超限即截断并计入 `trimmedFiles`/coverage 信号），依据 evidence/11 §4：explore 无上限时 10 题对读入 295,629 字符；cap 4K 时 9 题对 48,000 字符、判对 9/12。explore 不是"更大的 query"，它只负责概览——这条是 §1 与 07 章 A/B 的共同前提。

### 6.2 协议不变式（写进系统提示，也用代码强制）

- **R1 Read 等价**：node/explore/read 返回的源码块必须能直接作为 `Edit` 的 old_string 依据（行号+原文，不重排、不改空白）；query 只给 file:line+签名、不返回源码，故不作替换依据；explore 只出概览，精确替换依据一律取 node/read。
- **R2 禁止复核**：explore 之后再用 grep/read 验证同一事实 = 协议违规；计入 `anti_pattern_events`。
- **R3 禁止委派探索**：不把"读文件找答案"丢给子 agent；子 agent 只接"已定位的实现/验证"任务。
- **R4 覆盖度自检**：每次 explore 返回 `coverage` 字段——解析到的符号数、未解析引用数、动态分派跳数、因预算被裁掉的文件数。`coverage` 不足时协议要求升级（trace/impact/read），并上报 `coverage_gap` 事件。
- **R5 预算**：每次调用有硬顶（explore 4,000 / query 2,000 / node 1,500 / trace 4,000 / impact 6,000 字符，evidence/11 §4）；每任务有图检索总预算；跨调用去重（见 `7）。长任务的 run 级总预算由 12 章契约字段 `retrieval_budget_chars` 落实，默认值 M6 第 1 周用实测中位数回填，之前不设假数字（12 §5.4）。
- **R6 新鲜度**：响应带 stale banner 时按 banner 指示处理；auto-sync 不可用时对变更文件强制走 `modou_read`。

### 6.3 输出信封（所有图工具统一）

~~~ts
interface GraphToolResult {
  ok: boolean;
  tool: 'query' | 'node' | 'callers' | 'explore' | 'trace' | 'impact' | 'read' | 'search';
  // 逐行源码，key 为相对路径；value 与 Read 同构
  source: Record<string, string>;
  // 结构信息，与 source 分离，便于压缩时只留结构
  graph: {
    nodes: Array<{ id: string; kind: string; name: string; file: string; lines: [number, number] }>;
    edges: Array<{ from: string; to: string; kind: string; line?: number; dynamic?: boolean }>;
    blastRadius?: { dependents: number; files: number; tests: string[] };
  };
  coverage: { resolved: number; unresolved: number; dynamicHops: number; trimmedFiles: number };
  freshness: 'fresh' | 'stale' | 'unknown';
  dedup: { reused: string[]; sent: string[] };  // 见 `7
  budget: { chars: number; cap: number };
}
~~~

源码与结构分离是刻意的：压缩/折叠时可以只丢源码、保留结构引用；也可只回放结构给协调者，不重复付费。

## 7. 残留下下文治理（上游最大的坑）

**问题**：上游实测会话末检索上下文多约 80%。原因是每次 explore 默认重发源码（`CODEGRAPH_EXPLORE_DEDUP=1` 才去重，且只适合单一持久上下文）。

**我们的解法（默认开启，因为上下文由我们拥有）**：

1. **内容寻址账本**：`.modou/modou.db` 存 `(content_hash, symbol_id, first_sent_turn, last_sent_turn)`。同一 `content_hash` 在同一会话内只发一次。
2. **引用占位**：再次命中时返回 `<<src:sha256:ab12…|lines 40-88|symbol Foo.bar>>`，agent 需要时用 `modou_read --ref` 展开；展开不重复计费（本地展开）。
3. **会话级折叠**：一轮结束把已消费源码折叠为结构引用（节点/边/行号范围），保留可重取能力。
4. **预算曲线**：explore 恒为概览档、**硬顶 4,000 字符/次**（旧的多档递减口径作废，evidence/11 §4）；需要更多源码时用 node/read 精确取，不靠放大 explore 预算；总预算超限时只给结构+diff 相关片段。
5. **度量**：会话末 residual tokens、重复发送率、`modou_read --ref` 展开率；目标 residual ≤ 基线的 1.3×，重复发送 < 5%。

> 这是本方案与"直接挂 codegraph MCP"最大的差异：**图谱的价值必须在不膨胀上下文的前提下兑现**。

## 8. 动态分派覆盖：图谱的真实边界

上游最有价值的发现不是"图好用"，而是**图的连通性决定 trace 的可用性**：流程问题里 trace 采用率仅 3/37；覆盖不到动态分派时，路径断在中间，agent 只能回退读文件。

两类机制（上游 playbook 的实证）：
- **Resolver（解析器模式）**：框架的声明式映射——Django ORM descriptor、Rails 路由、Laravel 容器绑定、Spring 注解、Express/Nest 路由表。把"字符串→实现"在索引期解析成边。
- **Synthesizer（合成器模式）**：回调/观察者/事件——EventEmitter、React re-render、JSX children、Swift closure collection。索引期合成 `callback` 边。

**我们的落地**：
1. **Framework Packs（声明式规则包）**：每个框架一个 JSON/YAML 包，含检测条件（依赖/文件特征）、路由/绑定/回调规则、正例负例 fixture。内置 packs：Express、NestJS、React、Vue、Django、Rails、Laravel、Spring、ASP.NET、Gin、Actix；可扩展。
2. **覆盖度命令**：`modou graph coverage` 输出：解析率、未解析引用 top-N、动态跳数、按文件/语言/框架的缺口热力图。
3. **缺口事件流**：R4 的 `coverage_gap` 写入 `.modou`，按仓库聚合，成为 pack 的迭代输入（这是"图谱越用越准"的闭环）。
4. **不追求 100%**：目标是 gold task 上"端到端连通率"≥ 80%，缺口一律显式降级到 `modou_read`，并计入指标。

## 9. 索引生命周期与性能

- **首启**：后台 `indexAll`（可取消、带进度）；未完成时 `modou_explore` 返回 `indexing` 状态 + 降级读，不阻塞会话。
- **稳态**：`watch` 监听，300ms debounce（去抖窗口，非延迟 p95 目标）；写文件后本地预估失效，下一次查询前 `sync` 该文件（`indexFiles`），避免整树重扫。
- **并发**：单写者（索引线程）+ 多读者（查询 worker）；`FileLock` 防多进程同时索引；读连接只读。
- **内存**：查询结果流式返回、不缓存整文件；`releaseMemory()` 在空闲/大查询后调用；kernel worker 池按 cgroup 核数；LRU 上限可配。
- **性能目标**（测量口径与 06 §2–§3 同一套；M1 用真实仓库校准）：

**延迟三档**（三个测量点相差两个数量级，禁止混成一个 p95，evidence/11 §2–§3）：

| 测量点 | 目标（p95） | 本机实测 / 依据 |
|---|---|---|
| 进程内图查询（SQLite 只读，warm） | ≤ 10 ms | name 0.006 / 1-hop 0.043 / FTS 0.036 ms（evidence/11 §2） |
| 工具往返（含 JSON 格式化，不含模型） | ≤ 50 ms | 进程内已 µs 级，余量留给序列化与截断（evidence/11 §2–§3） |
| CLI 端到端（含进程启动；参照 codegraph CLI 实测 ~90 ms） | ≤ 400 ms | query 210 ms、explore 387 ms、status 297 ms（evidence/11 §3） |

**索引与内存**（仓库样本与 06 §2 一致：S 1 万行/300 文件、M 10 万行/2,000 文件、L 100 万行/15,000 文件；本机 60,845 行实测，10 万行以上为线性外推，须标注"外推"，evidence/11 §1）：

| 规模 | 全量索引 | 单文件增量（watch） | 索引峰值 RSS |
|---|---|---|---|
| S（1 万行 / 300 文件） | ≤ 2 s | ≤ 100 ms | ≤ 180 MB（等比例外推） |
| M（10 万行 / 2,000 文件） | ≤ 15 s（外推 ~9 s） | ≤ 100 ms | ≤ 1.5 GB（本机 60,845 行实测 1,016 MB，外推约 1.7 GB） |
| L（100 万行 / 15,000 文件） | ≤ 180 s | ≤ 100 ms | 不设单进程上限：强制分批索引 |

索引库体积：**≤ 10× 源码字节**（本机 41.0–42.9 MB / 5.0 MB = 8.2–8.6×，evidence/11 §1）。旧的多档常驻 RSS 目标与 explore p95 目标全部作废：索引峰值实测 1,016 MB，已超过旧目标 2.5 倍（evidence/11 §1）。

### 9.1 精确层 sidecar（Q2 已拍板）

- **默认**：TS/JS 仓库 `graph.precision = "tsc"`；启动时跑一次 `tsc --noEmit`，并把 LSP 的 definition/reference/implementation 作为第二真值，补 codegraph 的类型级盲区（重载、泛型、类型推断）。
- **成本**：独立子进程、按需启动、空闲 60s 退出；内存上限 200MB（计入 06 章预算）；`modou doctor` 检查 `tsc` 版本与 tsconfig。
- **降级**：8s 超时或结果不完整 → 回退语法级结果，记 `precision_fallback` 指标，不阻塞查询。
- **边界**：只用于**校验与补边**，不替代图查询；sidecar 原始输出不进 prompt，先进 GraphToolResult 信封。

## 10. 角色 × 图谱接线

| 角色 | 主要图操作 | 产出 |
|---|---|---|
| Architect | query/node（现状）+ impact（改动面）+ explore（概览） | 设计稿、影响面报告、任务切分 |
| Implementer | query/node（定位）+ read（精确片段） | 最小 diff + 自测 |
| Verifier | impact（反查 + 测试选择）+ callers（反查） | 独立复跑证据包 |
| Reviewer | trace（流程正确性）+ blast radius | 评审意见（rubric） |
| Integrator | cycles/affected + 冲突检测 | 合并后的验证结果 |
| Lead | 只读结构与成本账本 | 调度决策、预算分配 |

## 11. 失败模式与对策

| 失败 | 检测 | 对策 |
|---|---|---|
| 索引缺失 | `getIndexState()===null` | 提示 + 降级读；不自动 init（尊重用户） |
| 索引陈旧 | stale banner / `isIndexStale()` | 触发 sync；必要时拒绝从变更文件出源码 |
| 索引损坏/锁冲突 | SQLite 错误码 / `FileLock` | 关闭重开；失败则重建索引（保留旧库备份） |
| kernel ABI 不匹配 | loader 返回 null | 静默回退 wasm，计 `kernel_fallback` 指标 |
| 超大文件 | file.size > 4MB | 跳过并记录；`modou_read` 兜底 |
| 不支持语言 | 无 grammar | 文件级跳过；`modou_search` 兜底 |
| Monorepo 多根 | 多个 `.codegraph/` | 按 cwd 最近索引；跨根用 `projectPath` |
| 工具被滥用（复核式 grep） | `anti_pattern_events` | 提示纠正；连续 3 次则收紧工具面 |

## 12. 明确不做

- 不引入第二套图数据库（Neo4j/Kuzu）：SQLite 足够，且多一套就是多一份内存与一致性问题。
- 不做 embedding-first 检索：先图/词法，语义检索仅在 gold 任务证明有增益后作为可选层。
- 不让 LLM 生成/修补图：图必须是确定性 AST 产物，否则不可复现。
- 不把整个仓库塞进 prompt：图谱的意义就是用结构换 token。
- 不 fork codegraph：适配层 + 上游 issue/PR 反哺。

## 13. 验证方法（详见 07）

- **A/B 四臂**：A 基线（Read/Grep/Glob）｜B 仅 explore（概览档）｜C query/node/callers+trace+impact｜D 全协议+去重+折叠。固定模型/prompt/仓库快照；**配对设计**（同题同快照两臂对照），判定样本量 **n≥57 题/臂**（连续型，检 1.5× 差异、功效 0.8；比例型 n≥200，evidence/11 §6）；旧的固定重复次数取中位数口径作废。
- **指标**：**主指标 = 每任务读入 token**（字符/3.5，配对 A/B、方向下降；目标 −30%，门禁 ≥−25% 且配对 95%CI 上界 <1.0，evidence/10 §10.3）；辅助指标：墙钟、任务成功率、residual tokens、`anti_pattern_events`、coverage_gap 数。**文件读取次数/grep 次数/工具调用次数只作机制观察、不作判定指标**（实测 20–23 vs 26 未降，收益在单次输出体量，evidence/10 §10.3）。
- **仓库**：TS/Node 为主（本仓库目标用户），辅以 Python/Go 各一，规模 S/M/L。
- **第三方复跑**：`scripts/eval/` 提供一条命令复跑 + 原始 JSONL + 汇总脚本；CI artifact 公开。

## 14. 版本与升级契约

- pin `1.6.5`；记录上游 commit SHA 与 npm integrity（`sha512-Iups31…`）。
- 升级闸门：①契约测试（fixture 仓库的节点/边/行号快照）②重建索引不报错 ③A/B 不回退。三者全过才升。
- 若上游 breaking：适配层兜底（`GraphService` 接口不变），最坏情况锁定旧版并自建最小查询层（仅 callers/impact/FTS，约 400 行）。**这 400 行纳入 02 §4 的 graph 模块 900 行预算**（09:20 R12：关键模块 ≤900 行），不额外新增模块预算，也不把估算值当作绕过 LOC 约束的理由。

## 15. 图查询与解析的实测补充（2026-11-28，本机；来自 research/03-codeintel-landscape.md）

| 项 | 实测 | 含义 |
|---|---|---|
| 10 万符号 / 32 万边建库 | 218 ms | 首次建图不是瓶颈 |
| 库体积 | 19.2 MB | 可作为仓库缓存随 CI 传递 |
| 直接调用者查询 | 0.13 ms | 交互级 |
| 反向闭包 depth=3 | 0.63 ms | impact 可实时算 |
| 单文件影响面 | 0.22 ms | 每次编辑后重算可行 |
| 批量 20 文件增量 | 2.38 ms | watch 同步成本可忽略 |
| 物化传递闭包 | 3.9M 行 / +114 MB / 2.26 s 构建 | 只把 0.63 ms 降到 0，**不做** |
| tree-sitter WASM init / grammar 加载 | 9.7–11.8 ms / 6.6–7.4 ms | 冷启动可接受 |
| tree-sitter WASM 解析吞吐 | 3.3–3.5 MB/s | 100 万行约 30–60 s（多 worker 更快） |
| 增量重解析 | 10.87 ms（17.6× 加速） | 单文件 watch 目标可达 |
| WASM 解析内存峰值 | 771–1338 MB（稳态 163.6 MB） | **自研回退方案必须 worker 隔离 + 周期性重启**；不能主线程常驻 |
| tree-sitter 原生 napi | Node 24 下不可用（0.21.1 输入 >32,767 字符报错；0.25.0 需 C++20） | 锁定 WASM；codegraph 的 Rust kernel 不受此限（它编译进二进制） |

结论：**图查询延迟不是风险，解析内存才是**。因此 03 章的架构选择"codegraph 原生 kernel 为主、WASM 仅作回退且放 worker"获得了实测支撑。
