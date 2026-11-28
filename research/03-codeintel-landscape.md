# 03 · 代码智能与代码图谱选型（Code Intelligence Landscape）

> 抓取日期 **2026-11-28**（Asia/Shanghai）。star / license / 最近提交均来自当日实际抓取的 GitHub API 或 HTML 页面（缓存 `research/stars-codeintel.json`，抓取时间戳 2026-11-28T12:52Z）。
> 本地实测环境：Linux 6.6.0 x86_64、Intel Core Ultra 7 155H（22 线程）、30 GiB RAM、Node **v24.20.0**。
> 分工：`colbymchenry/codegraph`（79,007★ / MIT / TypeScript / Rust kernel + SQLite FTS5 + MCP）由主代理负责深挖，本文只在「它缺什么、用什么补」处引用，不重复评估其内部实现。

---

## 0. 裁决先行（TL;DR）

| 层 | 采用 | 明确不采用 | 一句话理由 |
|---|---|---|---|
| 图存储/查询 | **进程内 SQLite 单文件** + 物化边表 + 递归 CTE（必要时 JS 侧 BFS） | Neo4j / DuckDB / 图数据库服务 | 零外部进程、零网络、可随仓库打包；code-graph-rag 已用 `~/.cgr/graph.sqlite` + 自研 Cypher→SQL 层在真实项目跑通；本机 10 万符号/32 万边下 1–3 跳查询 **0.13–0.63 ms**、库仅 **19.2 MB**（§13.6） |
| 语法解析 | **tree-sitter WASM**（6–10 个 grammar；原生 napi 在 Node 24 实测不可用，见 §13.5） | 自研 parser / 全语言铺开 | 增量解析、错误恢复、grammar 生态最大；全语言铺开是维护陷阱 |
| 结构化搜索/改写 | **ast-grep**（可选，sidecar 二进制） | semgrep 内嵌 | ast-grep MIT + 单二进制；semgrep OSS 是 LGPL-2.1 且需 Python 运行时 |
| 精确语义（类型/重载/接口实现） | **可选 sidecar**：TS 用 tsc/ts-morph；Java/C#/Go/Rust 用 **SCIP indexer 离线导入** | Glean / Kythe / CodeQL / stack-graphs | 前三者部署重、语言覆盖内部优先；stack-graphs 已被 GitHub 归档 |
| 全文/模糊检索 | **SQLite FTS5**（+ 自建 trigram 表） | Elasticsearch / zoekt 常驻 | FTS5 已在 SQLite 内，零额外进程；zoekt 适合超大 monorepo 的专用服务 |
| 向量检索 | **默认不装**；实验特性用 sqlite-vec | LanceDB 作为默认依赖 | sqlite-vec 纯 C、单扩展；但 pre-v1 有破坏性变更风险 |
| 增量计算 | **Merkle 树 + 内容哈希**（自研，Node crypto） | salsa（Rust 专用） | Cursor 已公开同款方案（50k 文件哈希仅 3.2MB）；salsa 是 Rust 生态绑定 |

**一句话结论**：这台 harness 需要的是「**语法级图 + 全文检索 + 可选精确层**」的三级结构，不是「再建一个 Sourcegraph」。第二套图索引的收益远小于它的新鲜度维护成本（见 §5）。

---

## 1. A · star 排序证据表（抓取 2026-11-28）

按 star 降序。形态：**库** = 可被 Node 进程内调用；**CLI** = 需子进程；**MCP** = 以 MCP server 形态提供；**服务** = 需常驻服务端。

| repo | stars | 最近提交 | license | 主语言 | 形态 | 一句话价值 |
|---|---:|---|---|---|---|---|
| colbymchenry/codegraph | 79,007 | 2026-11-28 | MIT | TypeScript | CLI+MCP | 主索引（主代理深挖） |
| Aider-AI/aider | 50,290 | 未核实 | 未核实 | Python | CLI | repo-map：tree-sitter 图 + token 预算的经典实现 |
| abhigyanpatwari/GitNexus | 48,945 | 未核实 | **PolyForm Noncommercial 1.0.0** | TypeScript | MCP+CLI | 零服务端图引擎；**非商业开源，不可内嵌** |
| duckdb/duckdb | 43,450 | 2026-11-28 | MIT | C++ | 库 | 列式 OLAP，非图/在线查询 |
| swc-project/swc | 34,223 | 2026-11-26 | Apache-2.0 | Rust | 库(napi) | TS/JS 原生 parser，速度基准 |
| oraios/serena | 31,778 | 2026-11-27 | **GPL-3.0-or-later**（API 显示 NOASSERTION，pyproject 明确） | Python | MCP+CLI | LSP 语义检索/编辑，40+ 语言 |
| tree-sitter/tree-sitter | 27,610 | 2026-11-28 | MIT | Rust | 库(C/WASM/napi) | 增量解析事实标准 |
| Wilfred/difftastic | 26,283 | 2026-11-19 | MIT | Rust | CLI | tree-sitter 结构化 diff |
| biomejs/biome | 26,239 | 2026-11-28 | Apache-2.0 | Rust | CLI | 格式化/lint（非图） |
| oxc-project/oxc | 23,651 | 2026-11-28 | MIT | Rust | 库(napi) | JS/TS 高性能 parser + 语义分析 |
| semgrep/semgrep | 18,031 | 2026-11-27 | **LGPL-2.1** | C/Python | CLI | 模式化静态分析，30+ 语言 |
| neo4j/neo4j | 17,504 | 2026-11-23 | **GPL-3.0** | Java | 服务 | 图数据库服务端，重且许可不合 |
| rust-lang/rust-analyzer | 17,021 | 2026-11-28 | Apache-2.0 | Rust | 库/服务 | salsa 增量内核 + 精确 Rust 语义 |
| ast-grep/ast-grep | 16,754 | 2026-11-28 | MIT | Rust | CLI+库 | 结构化搜索/改写，13 内置语言 |
| CoatiSoftware/Sourcetrail | 16,453 | 未核实 | 未核实 | C++ | 桌面 | **已停止维护**——图谱类工具的反面教材 |
| lancedb/lancedb | 11,999 | 2026-11-28 | Apache-2.0 | Rust | 库 | 嵌入式向量库 |
| sqlite/sqlite（官方镜像） | 11,173 | 2026-11-28 | NOASSERTION（SQLite 为 Public Domain） | C | 库 | 图+全文+向量的共同底座 |
| github/codeql | 10,428 | 2026-11-27 | **仓库 MIT，CLI 走 GitHub CodeQL Terms** | CodeQL | CLI | 语义查询强，但引擎非 OSI、商用需授权 |
| sourcegraph/sourcegraph-public-snapshot | 10,275 | 未核实 | 未核实 | Go | 服务 | 已归档快照，证明「服务端索引」成本 |
| asg017/sqlite-vec | 8,288 | 2026-05-18 | Apache-2.0 | C | 库 | SQLite 向量扩展，pre-v1 |
| vitali87/code-graph-rag | 5,451 | 2026-11-28 | MIT | Python | 库+MCP | SQLite 存图 + Cypher 兼容层的实证 |
| apache/age | 4,957 | 2026-11-23 | Apache-2.0 | C | 扩展 | PostgreSQL 图扩展（需 PG） |
| sourcebot-dev/sourcebot | 4,042 | 2026-11-25 | MIT | Python | 服务 | 自托管代码搜索（对标 Sourcegraph） |
| kuzudb/kuzu | 4,020 | 2025-10-10 | MIT | C++ | 库 | **已归档**，迁往新项目 |
| sourcegraph/cody-public-snapshot | 3,796 | 未核实 | 未核实 | TypeScript | 服务 | Cody 上下文（含 Code Graph）公开快照 |
| joernio/joern | 3,673 | 2026-11-28 | Apache-2.0 | Scala | CLI | code property graph，面向漏洞 |
| salsa-rs/salsa | 3,048 | 2026-11-28 | Apache-2.0 | Rust | 库 | 红绿增量计算框架 |
| kythe/kythe | 2,171 | 2026-09-18 | Apache-2.0 | Go | 服务 | Google 系 xrefs 生态，重 |
| sourcegraph/zoekt | 2,100 | 2026-11-27 | Apache-2.0 | Go | 服务 | trigram 代码搜索 |
| LadybugDB/ladybug | 1,960 | 未核实 | MIT（Copyright Kùzu Inc.） | C++/Rust | 库 | Kuzu 继任者，嵌入式 Cypher 图库 |
| facebookincubator/Glean | 1,446 | 2026-11-28 | BSD（API 显示 NOASSERTION） | Hack | 服务 | Angle 查询 + RocksDB，Meta 内部优先 |
| kantord/SeaGOAT | 1,320 | 2026-11-23 | MIT | Python | CLI | 本地语义搜索 |
| johnhuang316/code-index-mcp | 1,004 | 2026-07-27 | MIT | Python | MCP | 轻量符号索引 MCP |
| scip-code/scip | 907 | 2026-11-28 | Apache-2.0 | Go | 规范+库 | 精确索引 protobuf 协议（已从 sourcegraph 组织迁出） |
| github/stack-graphs | 876 | 2025-09-09 | Apache-2.0 | Rust | 库 | **archived**：GitHub 官方放弃 |
| tree-sitter/tree-sitter-graph | 350 | 2024-12-11 | Apache-2.0 | Rust | 库 | 用 query 建图，停更 |
| blarApp/blarify | 233 | 2026-08-17 | MIT | Python | 库 | LSP/SCIP 建图，含 SCIP vs LSP 数字 |
| microsoft/lsif-node | 201 | 2026-11-26 | MIT | TypeScript | 库 | LSIF（已被 SCIP 取代） |

> 说明：API 限流时用 HTML `"stargazerCount":(\d+)` 兜底；Aider/GitNexus/Sourcetrail/Sourcegraph/Cody/LadybugDB 六项来自 HTML 抓取，其中 license 与最近提交标注「未核实」的项目**不要**在方案里当作事实引用。

---

## 2. B · 技术对比表

### 2.1 语法/索引层

| 方案 | 索引速度（证据） | 内存 | 语言覆盖 | 查询能力 | 增量更新 | LLM 接口 | 许可 | 适用结论 |
|---|---|---|---|---|---|---|---|---|
| **tree-sitter** | 本机实测见 §13；官方定位 "fast enough to parse on every keystroke" | 每 grammar 一个 wasm 实例，见 §13 | grammar 生态最大（tree-sitter-grammars 组织 88 个仓库） | 只能做 S-表达式 query（语法级） | **原生增量**：`Tree.edit` + 旧树重解析 | 需自建；无 MCP | MIT | **默认采用** |
| **ast-grep** | Rust 实现，CLI 单二进制；内置 13 语言 | 单进程 ~几十 MB | C/C++/Dart/Go/HTML/Java/Kotlin/Python/Ruby/Rust/TS/TSX/YAML + 自定义 | 结构化 pattern + YAML 规则 + 重写 | 无（每次重扫） | CLI/JSON | MIT | 可选：结构化搜索与批量改写 |
| **semgrep** | Python 运行时 + 规则引擎，启动数百 ms～数秒 | 高 | 30+ | 语义 pattern + 数据流（部分） | 无 | CLI/JSON | LGPL-2.1 | 拒绝内嵌；仅安全扫描场景外挂 |
| **SCIP** | 比 LSIF 小约 **8×**、处理快 **3×**（官方博客）；CI 上有 10× 提速案例 | 由各 indexer 决定 | scip-java/python/typescript/go/clang/ruby/dotnet 等 | 精确 def/ref/impl/hover | 批量重生成 | 文件格式（protobuf） | Apache-2.0 | **可选精确层** |
| **LSIF** | 比 SCIP 大 ~4×（gzip）/5×（未压缩）；被 Sourcegraph 4.6 起弃读 | — | 同上代 | 同上 | 批量 | 文件格式 | MIT | 拒绝（已被取代） |
| **stack-graphs** | 无 benchmark；GitHub 已归档 | — | 少数 | name resolution | 设计上增量 | 无 | Apache-2.0 | 拒绝（archived） |
| **Glean** | Meta 规模验证，但需 RocksDB 服务 | 高（服务端） | 完整：C/C++/Hack/Haskell/JS/Python；其余靠 SCIP/LSIF | **Angle** 声明式查询（强） | 增量事实写入 | 无原生 MCP | BSD | 拒绝（部署重、indexer 未全开源） |
| **Kythe** | 无公开 benchmark；生态老化 | 高 | Java/C++/Go/TS 等 | 图 schema + xrefs 服务 | 有 | 无 | Apache-2.0 | 拒绝 |
| **CodeQL** | 数据库构建慢（分钟级） | 高 | 主流语言 | QL 语义查询（安全分析最强） | 全量重建 | CLI | 仓库 MIT / 引擎专有 | 拒绝（许可） |
| **serena（LSP）** | 依赖各语言 LSP 启动（秒级） | 每语言 server 常驻 | 40+ | LSP 语义（定义/引用/符号/编辑） | 由 LSP 负责 | **MCP** | GPL-3.0+ | 可选 sidecar（注意 GPL） |
| **ctags** | 极快（C，线性扫描） | 极低 | 100+ | 仅 tags 定义 | 重扫 | 无 | 未核实 | 可选：廉价的符号表兜底 |
| **tsc / ts-morph** | tsc 全量类型检查慢（分钟级），ts-morph 按需 | tsc 常驻 200–500MB 量级 | TS/JS | **类型精确**的 call hierarchy、rename | tsc --incremental | 库 | Apache-2.0 | 可选：TS 精确层 |
| **oxc / swc** | 本机实测见 §13（原生 NAPI，最快） | 中 | JS/TS/JSX | AST + 部分语义 | 单文件 | 库 | MIT/Apache-2.0 | 可选：JS/TS 专用快速前端 |

### 2.2 图存储/检索层

| 方案 | 形态 | 查询语言 | 性能/内存 | 增量 | 许可 | 结论 |
|---|---|---|---|---|---|---|
| **SQLite（表 + 递归 CTE）** | 进程内库 | SQL + CTE | 与图规模线性；单文件；缓存可调（`cache_size`） | 事务级增量 | Public Domain | **默认** |
| SQLite **FTS5** | 虚拟表 | MATCH + bm25()/snippet() | 倒排索引，毫秒级 | 触发器/手动 | Public Domain | **默认** |
| **sqlite-vec** | 扩展（vec0 虚表） | KNN SQL | 纯 C，"fast enough"；pre-v1 破坏性变更 | 重建 | Apache-2.0 | 可选（实验） |
| **LanceDB** | 嵌入式（Rust） | SDK | 列式，适合大向量集 | 追加 | Apache-2.0 | 可选 |
| **DuckDB** | 嵌入式 OLAP | SQL | 列式扫描快，**非图**；递归 CTE 支持但无邻接索引 | 追加/重写 | MIT | 拒绝（在线图查询） |
| **LadybugDB（原 Kuzu）** | 嵌入式图库 | Cypher | 列式 + CSR 邻接，快；需原生库/WASM 绑定 | 事务 | MIT | 备选（若图查询成为瓶颈） |
| **Neo4j** | JVM 服务 | Cypher | 功能最全，内存/运维最重 | 事务 | GPL-3.0 | 拒绝 |
| **zoekt** | Go 服务 | 自定义 | trigram 极快 | 增量 | Apache-2.0 | 超大仓库备选 |

---

## 3. C · 推荐架构：进程内（in-process）为主，sidecar 只做精确层

### 3.1 三种拓扑的取舍

| 维度 | 进程内（选定） | sidecar 子进程 | 外部服务 |
|---|---|---|---|
| 典型代表 | codegraph（SQLite+MCP 但可进程内调用）、code-graph-rag | serena/LSP、ast-grep CLI、SCIP indexer | Sourcegraph、Glean、Neo4j、Greptile 云端 |
| 冷启动 | 毫秒级（Node + SQLite 打开） | 秒级（每语言 server 启动） | 网络 RTT + 鉴权 |
| 内存 | 单进程可控预算 | 各 sidecar 独立堆，易失控 | 服务端，客户机轻 |
| 故障隔离 | 差（进程内异常可拖垮 agent） | 好 | 最好 |
| 离线可用 | 是 | 是 | 否 |
| 语言精确性 | 低（语法级） | **高**（LSP/编译器前端） | 高 |
| 部署成本 | 一个 npm 包 | 每语言一个二进制 | 运维/账单 |
| 证据 | code-graph-rag 用 SQLite 跑通多语言图查询 | serena 用 LSP 覆盖 40+ 语言 | Sourcegraph 45k 仓库级别靠服务端 |

### 3.2 选定拓扑（单进程 + 两个可选 sidecar）

```
┌───────────────────────────── Node 主进程（单进程，无网络） ─────────────────────────────┐
│  agent loop ──► tool layer（code_find / code_context / code_impact / code_trace …）      │
│                    │                                                                     │
│                    ├─► GraphStore（SQLite 单文件 index.db）                              │
│                    │     symbols / refs / edges / files / tests / fts5                   │
│                    ├─► ParserPool（worker_threads × N）                                   │
│                    │     每 worker：tree-sitter WASM parser + 单个 grammar 实例            │
│                    └─► Indexer（Merkle 增量：sha256 文件哈希 → 目录递归哈希）               │
│                                                                                           │
│  可选 sidecar（默认关闭，按需拉起）：                                                       │
│    ├─ tsc/ts-morph（TS 类型精确 call hierarchy）                                          │
│    ├─ SCIP indexer（Java/C#/Go/Rust 批量精确索引，离线导入）                                │
│    └─ ast-grep（结构化搜索/改写）                                                          │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

理由（每条都可证伪）：
1. **零网络**是硬约束（模型只走 OpenAI 兼容协议，索引不该再引入一个云依赖）；Cursor/Augment 的云索引价值在跨仓库复用，单机 harness 拿不到。
2. **SQLite 足够**：code-graph-rag 在真实项目里用 `graph.sqlite` + Cypher 兼容层提供服务，说明「SQLite 图」不是玩具；且 SQLite 同时提供 FTS5（省一个检索引擎）。
3. **worker_threads 分摊解析**：tree-sitter 解析是 CPU 密集且可并行；SQLite 侧用「单写者 + 多读者（WAL）」或「主进程独占写、worker 只读副本」两种模式（见 §12.2 限制）。
4. **精确层后置**：LSP/SCIP 只在「影响面误报会直接导致 agent 改错文件」的场景启用，避免为 5% 的场景付 100% 的常驻成本。

### 3.3 内存预算（单进程）

| 项 | 预算 | 依据 |
|---|---|---|
| Node 基线 | ~40–60 MB | 空进程实测 |
| tree-sitter wasm runtime + 1 grammar | 见 §13 实测 | ts grammar wasm 文件 2.3 MB |
| 10 个 grammar | 见 §13 实测 | 每 grammar 独立 wasm 实例 |
| SQLite page cache | 建议显式设 `PRAGMA cache_size=-32000`（32MB） | node:sqlite 默认仅 2MB、better-sqlite3 默认 16MB（编译选项实测差异） |
| FTS5 索引 | 约为正文 30–60%（经验值，未实测） | — |
| 图（10 万符号 / 50 万边） | 目标 < 150 MB | 需 dogfooding 实测 |

---

## 4. D · codegraph 的覆盖盲区与补位优先级

| # | 盲区 | 具体表现 | 补位手段 | 优先级 | 代价 |
|---|---|---|---|---|---|
| 1 | **动态分派/虚调用** | JS 原型链、Python duck typing、Java 接口多实现、回调注册 → 静态只有「字符串/属性名」 | ① 名称+类型注解启发式 ② TS 侧用 tsc call hierarchy ③ 运行时/测试覆盖率反推真实边 | **P0**（JS/TS 项目影响面误报主因） | 中：tsc 常驻内存 |
| 2 | **跨语言边界** | TS↔Rust/WASM、Python↔C、gRPC/proto、GraphQL、SQL schema | 解析契约文件（.proto/.graphql/.sql/OpenAPI/Prisma）生成跨语言边 | **P0**（多语言 monorepo 的 impact 会断链） | 低：纯文本解析 |
| 3 | **类型精确性** | 泛型、重载、类型推断、条件类型 → tree-sitter 只看名字 | SCIP 导入（Java/C#/Go/Rust）；TS 用 tsc | P1 | 高：indexer 二进制 + 构建环境 |
| 4 | **非代码文件** | YAML/JSON/TOML 配置、Terraform/K8s、Dockerfile、CI、迁移脚本 | ast-grep 自定义语言 + 自建轻量 schema；把这些文件当「一等公民节点」 | **P0**（部署/运维类任务大量涉及其它） | 低 |
| 5 | **包/构建边界** | monorepo workspace 依赖方向、tsconfig paths、条件导出、版本约束 | 解析 package.json/tsconfig/workspace 文件建 package 级边 | **P0** | 极低 |
| 6 | **生成代码/vendor** | node_modules、dist、protobuf 生成物污染图 | 忽略规则 + 「生成文件」标记 + 折叠到生成器节点 | P0 | 低 |
| 7 | **运行期真实调用** | feature flag、反射、事件总线字符串、DI 容器 | 覆盖率/lcov 反向映射（执行过的 file:line）；trace 导入 | P2 | 中：需测试运行 |
| 8 | **测试↔代码映射** | codegraph 有 impact，但「哪些测试覆盖这段」通常缺失 | lcov/istanbul 反向映射 + 命名/目录约定 + co-change 历史 | **P0**（测试选择的前提） | 低～中 |

**排序结论**：先补 5/6/8（便宜且决定 impact 质量），再补 1/4（贵但直接决定误报），最后 2/3/7。补 2 只需要契约文件解析，性价比高于补 3。

---

## 5. E · 是否值得引入第二索引？（裁决：不值得）

**结论：不引入第二套图索引；只允许两类「第二数据面」——(a) FTS5/向量检索，(b) 可离线导入的 SCIP 精确层。**

| 选项 | 收益 | 代价 | 裁决 |
|---|---|---|---|
| 第二套图（Neo4j/LadybugDB 全量） | Cypher 表达力、可变长路径快 | 双写一致性、两套 schema、内存×2、部署/许可、增量双份维护 | **拒绝** |
| SCIP 离线导入 | 类型精确 def/ref/impl，impact 误报显著下降 | 每语言 indexer、需构建环境、版本漂移、索引体积（比 LSIF 小 8×） | **条件接受**（P1，按仓库子集） |
| 向量检索 | 模糊语义召回（"哪里处理重试"） | embedding 成本/隐私、chunk 策略、召回归一化 | **条件接受**（P2，实验开关） |
| 全文 FTS5 | 名称/字符串/注释召回，毫秒级 | 无 | **默认接受**（不是「第二索引」，是同一 DB 的第二张表） |

**触发条件（写进 ADR，可执行）**：
- 当「影响面 top-20 的人工抽检误报率 > 25%」且项目语言 ∈ {Java, C#, Go, Rust} → 为该语言接 SCIP。
- 当「agent 任务里 20% 以上的检索失败是『不知道叫什么』」→ 开向量检索实验。
- 任何情况下**不**引入第二套图数据库：SQLite 的递归查询在 depth ≤ 6、边数 ≤ 10^6 量级时 p95 仍在毫秒级（需 dogfooding 验证，见 §13）。

---

## 6. F · 「测试选择 / 影响面分析」如何落地

### 6.1 数据表（SQLite DDL 草案）

```sql
CREATE TABLE files (
  id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, lang TEXT, hash TEXT NOT NULL,
  mtime INTEGER, size INTEGER, gen INTEGER NOT NULL DEFAULT 0, generated INTEGER DEFAULT 0
);
CREATE TABLE symbols (
  id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(id),
  name TEXT NOT NULL, qname TEXT, kind TEXT,        -- function/class/method/type/var
  start_line INTEGER, end_line INTEGER, start_col INTEGER, end_col INTEGER,
  scope_id INTEGER REFERENCES symbols(id), sig TEXT, doc TEXT
);
CREATE TABLE edges (                                -- 物化边，双向各一条索引
  src INTEGER NOT NULL, dst INTEGER NOT NULL,       -- src/dst 为 symbol.id
  kind TEXT NOT NULL,                               -- call/import/extends/implements/reads/writes/contains/test
  confidence REAL NOT NULL DEFAULT 1.0,             -- 1.0 静态确定；<1 启发式
  method TEXT NOT NULL,                             -- tree-sitter/tsc/scip/coverage/heuristic
  PRIMARY KEY (src, dst, kind)
);
CREATE INDEX edges_dst ON edges(dst, kind);
CREATE TABLE tests (id INTEGER PRIMARY KEY, file_id INTEGER, framework TEXT, name TEXT);
CREATE TABLE test_covers (                          -- lcov/istanbul 反向映射（最强证据）
  test_id INTEGER NOT NULL, file_id INTEGER NOT NULL, line INTEGER NOT NULL, hits INTEGER,
  source TEXT NOT NULL, PRIMARY KEY (test_id, file_id, line)
);
CREATE VIRTUAL TABLE symbols_fts USING fts5(name, qname, doc, body, tokenize='unicode61');
```

### 6.2 影响面查询（递归 CTE + 环保护）

```sql
WITH RECURSIVE impact(id, depth, conf, path) AS (
  SELECT s.id, 0, 1.0, ',' || s.id || ','
  FROM symbols s JOIN files f ON f.id = s.file_id
  WHERE f.path IN (:changed_files)                 -- 或按 changed line range 过滤
  UNION ALL
  SELECT e.src, i.depth + 1, i.conf * e.confidence, i.path || e.src || ','
  FROM impact i JOIN edges e ON e.dst = i.id
  WHERE i.depth < :max_depth                       -- 默认 4，最大 6
    AND instr(i.path, ',' || e.src || ',') = 0     -- 防环
)
SELECT s.qname, MIN(i.depth) AS depth, MAX(i.conf) AS conf
FROM impact i JOIN symbols s ON s.id = i.id
GROUP BY s.id ORDER BY depth ASC, conf DESC LIMIT :budget;
```

工程注意：路径字符串 `path` 在稠密图上会膨胀，depth > 4 时改为「临时 visited 表 + 每层 INSERT OR IGNORE」，或直接在 JS 里用 prepared statement 做 BFS（可控内存、可提前截断）。**这是选 SQLite 而非图库后必须自己承担的一段代码**（约 100–200 行）。

### 6.3 测试选择算法（按证据强度排序）

1. **覆盖率反查（最强）**：`changed lines → test_covers → test`。每次 CI 产出 lcov 即可零成本获得。
2. **反向依赖闭包**：`changed file → import 反向 → 测试文件`（edges.kind='import'，depth ≤ 3）。
3. **命名/目录约定**：`foo.ts → foo.test.ts / foo.spec.ts / tests/foo_*.py`（便宜的 heuristic，加 0.6 置信度）。
4. **co-change 历史**：`git log --name-only` 统计「过去 N 次改动中与 changed 文件同现的测试文件」。
5. **失败测试优先**：最近失败（CI/Sentry）且与受影响符号有覆盖关系的测试，排最前。

输出结构（给 agent 的，而不是给人看的）：

```json
{
  "changed": ["src/db/connector.ts:120-168"],
  "affected": {"symbols": 37, "files": 9, "tests": 6, "confidence": {"static": 31, "heuristic": 6}},
  "tests": [
    {"path": "tests/db/connector.test.ts", "reason": "covers 3 changed lines", "evidence": "coverage", "score": 0.98},
    {"path": "tests/integration/pool.test.ts", "reason": "imports affected module", "evidence": "import-graph", "score": 0.71}
  ],
  "unknowns": ["dynamic dispatch via registry.get(name) — 2 sites", "codegen output not indexed"],
  "truncated": false
}
```

### 6.4 可验证指标（必须有基线才能说「有效」）

| 指标 | 定义 | 采集方式 | 目标 |
|---|---|---|---|
| **Test Recall@K** | 对历史 commit，选中测试 ⊇ CI 实际失败测试（K=20） | git 历史回放 + CI 记录 | ≥ 0.9（JS/TS 单仓） |
| Escaped defect rate | 未被选中的测试后来捕获的缺陷数 / 总缺陷 | 长期跟踪 | 与全量跑无显著差异 |
| CI 时间节省 | 全量 vs 选中测试耗时 | CI 计时 | ≥ 50% |
| Impact precision | 人工抽检 affected top-20 中真实相关比例 | 抽样评审 | ≥ 75% |
| Impact recall | 真实受影响文件中被捕获比例 | 历史 bugfix commit 反推 | ≥ 90%（depth ≤ 4） |
| 查询延迟 | code_impact p50/p95 | 内置计时 | p95 < 150 ms（10 万符号） |

> 反面证据提醒：Windsurf/Cognition 公开称 agent 轨迹 **>60% 的首轮** 花在「找上下文」，且他们的解法是 RL 训练的检索小模型（SWE-grep）而非图索引（[cognition.com/blog/swe-grep](https://cognition.com/blog/swe-grep)）。→ 影响面/测试选择必须**内建到工具返回里**，而不是指望 agent 主动多轮探索。

---

## 7. G · 图谱如何真实进入 agent 的每一步（接口设计）

> 核心矛盾：图索引的价值不在于「有一张图」，而在于**让 agent 少做一轮探索**。Windsurf/Cognition 公开数据：agent 轨迹 **>60% 的首轮** 花在检索上下文（[swe-grep](https://cognition.com/blog/swe-grep)）。因此接口必须做到「一次调用 = 一个可用的证据块」。

### 7.1 工具面（9 个，进程内函数；对外可选 MCP 包装）

| 工具 | 输入 | 输出（关键字段） | 默认预算 |
|---|---|---|---|
| `code_search` | query, lang?, kind?, limit | items[{path, range, symbol, kind, score, why}] | 20 条 / 1200 tok |
| `code_context` | symbol_id 或 path:line | def + callers + callees + imports + tests + 1-hop 邻居 | 1500 tok |
| `code_impact` | changed:{files,lines,symbols}, depth≤6, with_tests | affected 分级 + unknowns + 测试建议 | 2000 tok |
| `code_trace` | from, to, max_paths≤5 | 路径列表（每条带边类型/置信度） | 800 tok |
| `code_select_tests` | changed, top_k | 测试排序 + 证据类型 + score | 800 tok |
| `code_rename` | symbol, new_name, preview=true | edits[{path,range,new_text,confidence}] + unresolved | 无（预览） |
| `grep_ast` | ast-grep pattern, lang, rewrite? | 结构化匹配/重写 diff | 20 条 |
| `read_slice` | file, start, end, expect_sha256? | content + sha256 + evidence_id | 400 行 |
| `index_status` | — | dirty_files, last_index_ts, coverage_gaps, langs | 200 tok |

设计要点：
- **所有工具返回同一个 envelope**（见下），agent 只需学一种解析方式；
- `read_slice` 是 Read 的**等价替代**：图工具返回的片段自带 `sha256`，agent 可以「信任并直接引用」，不必再 Read 一遍；
- `index_status` 让 agent 知道「索引是否新鲜」，避免基于陈旧图做决定。

### 7.2 统一返回封套（envelope）

```json
{
  "evidence_id": "ev_01HQ8Z...",
  "trust": "static | heuristic | dynamic",
  "items": [
    {"path": "src/db/connector.ts", "range": [120, 168], "sha256": "9f2c...",
     "symbol": "DbConnector.connect", "score": 0.94,
     "why": "caller of changed symbol (edge inferred by tree-sitter)", "dup_of": null}
  ],
  "budget": {"tokens_used": 1180, "truncated": true, "total_matches": 214, "returned": 12},
  "sufficiency": {
    "found_definition": true,
    "callers_enumerated": "partial",          // full | partial | unknown
    "unresolved_refs": 3,                       // 动态分派/外部符号
    "coverage_gaps": ["dynamic dispatch: registry.get(name)", "generated code not indexed"]
  },
  "next": [{"tool": "code_impact", "args": {"changed": {"files": ["src/db/connector.ts"]}, "depth": 3}}]
}
```

### 7.3 充分性判定（禁止「静默截断」）

三个机器可判定的信号，任一为真则不允许 agent 认为「已完成」：
1. `found_definition == false`（连定义都没找到 → 必须 fallback grep）；
2. `callers_enumerated != "full"`（入边枚举不完整 → 影响面不可信，必须标注）；
3. `unresolved_refs > 0` 且与问题相关（动态分派/反射/字符串调用 → 必须提示 unknowns）。

对应策略：`sufficiency` 不足时工具**主动返回 next 建议**（而不是让 agent 自己猜）；agent 的 system prompt 写明「若 sufficiency 未满足，禁止给出『已全部修改』结论」。

### 7.4 去重与预算

| 机制 | 规则 |
|---|---|
| 会话级 SeenSet | key = `path:start:end:sha256`；跨工具共享（search/context/read_slice/grep_ast） |
| 语义去重 | 同一 symbol 的多个匹配合并为 1 条，保留最高 score 与最少行范围 |
| 单次预算 | ≤ 1500 tokens；超限返回 top-N + `truncated: true` + `total_matches` |
| 单轮预算 | ≤ 8k tokens（含 read_slice 补齐）；超出时强制收敛到 1 个文件/1 个问题 |
| 任务总预算 | ≤ 40k tokens；超限写「未完成原因+下一步」而非继续磨 |
| 延迟目标 | p95 < 150 ms（10 万符号图，SQLite 单文件） |
| 缓存 | `(path, mtime, sha)` LRU，命中即返回同一 evidence_id |

### 7.5 每步决策协议（agent loop 内嵌）

```text
每轮：
  1) 判断任务类型：
     - 符号/影响面类（"这个函数谁在用"）→ graph-first（code_context / code_impact）
     - 字符串/报错类（"搜 'ECONNREFUSED'"）→ grep-first（FTS5 + ripgrep），命中后再上 graph
     - bugfix 类 → test-first（code_select_tests → code_impact → code_context）
  2) 调 1 个工具，检查 envelope.sufficiency
  3) 充分 → 直接给结论并附 evidence_id（禁止再 Read 全文件）
     不充分 → 按 next 建议收窄（文件/符号/语言过滤），或 fallback 到 grep
  4) 每 3 次工具调用做一次「预算检查」：tokens_used 累计 > 8k 则收敛
```

### 7.6 接口形态：进程内 vs MCP

- **默认进程内**（TypeScript 函数调用）：零序列化开销、类型安全、可与 SeenSet/预算共享状态；这是单进程 harness 的最大优势（对比外部 MCP server 每次调用都要 JSON-RPC + 网络/管道）。
- **对外暴露 MCP 包装**（可选）：参考 GitNexus 用 **HTTP MCP** 让多个 agent 共享一个 server（[GitNexus](https://github.com/abhigyanpatwari/GitNexus)）、Augment 把 Context Engine 做成 MCP server 给 Claude Code/Cursor/Zed（[augmentcode.com](https://www.augmentcode.com/blog/context-engine-mcp-now-live)）。
- **不要**把核心查询放在 sidecar 后面（serena 模式）：每语言 LSP 常驻内存 + 启动秒级，不符合「低内存单进程」目标。

---

## 8. H · 8–12 类高价值用法 + 可验证指标

| # | 用法 | 依赖的图能力 | 可验证指标 | 公开证据 |
|---|---|---|---|---|
| 1 | **callers/callees 一跳查询** | 调用边 | 每次任务工具调用数 ↓、p95 延迟、答案正确率 | codegraph 自述 "88% fewer tool calls"（自published，需复现） |
| 2 | **传递影响面（depth 2–6）** | 反向可达 | impact precision/recall（§6.4） | CodeRabbit "Security Blast Radius" 定义 changed/upstream/downstream/impacted（[docs](https://docs.coderabbit.ai/security/blast-radius)） |
| 3 | **测试选择** | 覆盖率反向映射 + import 图 | Test Recall@K、CI 时间节省、escaped defect | Greptile 用图做「失败测试诊断」（[blog](https://www.greptile.com/blog/greptile-2)） |
| 4 | **变更风险评分（PR review）** | 影响面 + 边类型计数 | 与人工 review 标记的一致率、高风险漏报率 | CodeRabbit blast radius；Greptile PR review |
| 5 | **跨文件安全重命名/重构** | 精确 def/ref | 引用更新完整率（必须 100% 或显式 unresolved）、编译/测试通过率 | GitNexus 有语义 rename（预览+应用）能力 |
| 6 | **上下文打包（repo map）** | 符号+边+token 预算 | 任务成功率、token/任务、上下文命中率 | Aider repo-map；codegraph 自述 "62% fewer tokens" |
| 7 | **反模式/一致性检查** | 同类实现的结构模式 | review comment 采纳率、反模式检出数 | Greptile 举例：新增 DB connector 与既有实现不一致 |
| 8 | **onboarding / 架构文档生成** | 模块级边 + 入口点 | 人工评分、问题回答准确率 | Greptile 生成 wiki |
| 9 | **失败测试/告警根因定位** | 失败测试 → 覆盖 → 受影响符号 | top-1/top-3 命中率 | Greptile 接 Sentry 告警 |
| 10 | **依赖/供应链与许可审计** | import 图 + package 元数据 | 覆盖率、误报率 | Sourcegraph 类搜索；package 边自建 |
| 11 | **架构漂移/边界违规检测** | package 级边 + 分层规则 | 违规数、修复率 | 无直接公开产品证据 → 标注「内部实践，需自证」 |
| 12 | **安全数据流（taint）** | CPG/数据流 | CVE recall、误报率 | CodeQL / Joern 成熟，但**代价高**，不作为默认 |

**取舍**：1/2/3/5/6 是「默认开启」的五类（直接决定 agent 效率）；4/7/8/9 是「review 场景」；10/11 是「治理场景」；12 明确**不做**（引入 CodeQL/Joern 的成本远超收益）。

---

## 9. I · 语言/框架覆盖风险

### 9.1 分级策略

| 级别 | 语言 | 能力承诺 | 风险 |
|---|---|---|---|
| **T1** | TypeScript / TSX / JavaScript / Python / Go / Rust / Java | 符号 + 调用边 + import + 影响面 + 测试映射 | 动态分派（TS/Python）仍需 heuristic |
| **T2** | C# / Kotlin / Swift / Ruby / PHP / C / C++ | 符号 + import + 启发式调用（置信度 ≤0.6） | C/C++ 宏/模板导致大量误报；Ruby/PHP 动态调用 |
| **T3** | Vue / Svelte / Astro / Liquid / Solidity / Terraform / Nix / SQL / YAML | 仅语法/FTS + 结构化模式（ast-grep） | 嵌入式语言需 injection 解析，否则符号丢失 |
| **T4** | 其余 | 仅 FTS5 文本检索 | 不承诺图能力 |

### 9.2 tree-sitter 的硬限制（影响设计，不是「优化项」）

1. **语法 ≠ 语义**：无类型、无重载解析、无作用域绑定 → 同名函数会串边，必须用 confidence + 文件名/import 约束降噪。
2. **WASM grammar ABI 与运行时版本强绑定**：本机实测 `web-tree-sitter@0.27.2` + `tree-sitter-wasms@0.1.13` **加载失败**（`getDylinkMetadata` 抛错），降到 `0.25.10` 后正常。→ **必须锁定版本组合并加 CI smoke test**，不能跟随 latest。
3. **grammar 体积**（实测，见 §13）：cpp 4.45 MB、c_sharp 3.79 MB、tsx 2.30 MB、typescript 2.23 MB、rust 0.78 MB、python 0.45 MB、java 0.41 MB、go 0.23 MB；`tree-sitter-wasms` 整包 36 个 grammar 约 50 MB → **不能全量打包**，按需下载/懒加载。
4. **大文件内存峰值**：实测解析 811 KB TS 文件时 RSS 峰值 **771–1338 MB**（稳态仅 164 MB）——wasm 线性内存不归还 OS。必须「分片解析 + worker 隔离 + 周期性 worker 重启 + 单文件上限（建议 2 MB）」。
5. **嵌入式语言**（Vue/Svelte/Astro）：需 grammar injection，否则 script/style 内部符号对主语法不可见。

### 9.3 框架/生态特定风险

- **monorepo**：路径别名（tsconfig paths）、workspace 依赖、条件导出 → 必须解析构建配置，否则跨包边断。
- **生成代码**：protobuf/graphql-codegen/ORM 生成物会淹没图 → 必须 generated 标记 + 折叠。
- **测试框架**：Jest/Vitest/Pytest/Go test 的测试发现规则不同 → 测试节点发现需按框架适配。
- **配置/基础设施**：Terraform/K8s/Dockerfile/CI 不是代码，但 agent 任务常涉及 → 用 ast-grep 自定义语言 + 文件名规则覆盖。

---

## 10. J · 推荐接入清单（三档）

### 10.1 默认必装

| 组件 | 理由 | 代价 |
|---|---|---|
| **tree-sitter WASM + 6–8 个 grammar** | 唯一成熟的增量语法解析方案；原生 napi 在 Node 24 实测失败（§13.5） | 依赖 50MB（全量）/ 单 grammar 0.2–4.5MB；**wasm 必须锁版本组合** |
| **SQLite（better-sqlite3，保留 node:sqlite 驱动接口）** | 图+全文同一文件；better-sqlite3 默认 16MB cache、性能基准略优；node:sqlite 零依赖但 cache 默认 2MB、Stability 1.2 RC | 原生模块 ~2–5MB（含 prebuilt）；连接不可跨线程，需单写者 |
| **FTS5**（SQLite 内建） | 名称/字符串/注释召回，零额外进程 | 无 |
| **Merkle 增量索引器**（自研，node:crypto sha256） | 只重解析变更子树；Cursor 公开同款（50k 文件 3.2MB 哈希） | ~200 行代码 |
| **文件监听**（fs.watch 或 chokidar） | 保存即索引（codegraph 用 300ms 防抖） | 低 |

### 10.2 可选（按需开启，默认关闭）

| 组件 | 触发条件 | 代价 |
|---|---|---|
| **tsc / ts-morph** | TS 影响面误报率高，需类型精确 call hierarchy | 常驻 200–500MB；启动秒级 |
| **SCIP indexer**（Java/C#/Go/Rust） | T1 语言中 impact 误报 > 25% | 每语言二进制 + 构建环境；离线批量 |
| **ast-grep** | 需要结构化搜索/批量改写 | Rust 单二进制（sidecar）或 napi 绑定 |
| **universal-ctags**（7,326★） | 需要极廉价的符号表兜底 | 单二进制，极低内存 |
| **sqlite-vec** | 「不知道叫什么」的语义召回需求 | 扩展 + embedding 成本；pre-v1 |
| **LanceDB** | 向量规模 > 百万 | 额外依赖 |
| **serena（LSP sidecar）** | 需要 40+ 语言的语义能力且能接受 GPL | 每语言 server 常驻内存 |
| **difftastic** | PR 展示需要结构化 diff | 单二进制 |

### 10.3 明确不接入（拒绝清单）

| 组件 | 拒绝理由 |
|---|---|
| **Neo4j** | JVM 服务端 + GPL-3.0；单机 harness 无法承担运维与许可 |
| **Kuzu** | **官方已归档**（2025-10-10），继任 LadybugDB 需原生绑定 |
| **Glean / Kythe** | 部署重、语言覆盖内部优先（Glean 的 Java/Kotlin/C# indexer 未开源） |
| **CodeQL** | 仓库 MIT 但引擎走专有条款，商用需 GitHub Advanced Security |
| **stack-graphs** | **GitHub 已归档**（2025-09-09） |
| **GitNexus** | PolyForm Noncommercial 1.0.0，禁止商业内嵌（但其工具设计可借鉴） |
| **semgrep OSS 内嵌** | LGPL-2.1 + Python 运行时；仅可作外部 CLI |
| **DuckDB 作在线图查询** | 列式 OLAP，无邻接索引/图遍历优化 |
| **salsa 直接移植** | Rust 专属；Node 侧用「内容哈希 + 脏集」等价实现即可 |

### 10.4 集成成本汇总（与本 harness 约束对齐）

| 约束 | 结论 |
|---|---|
| TypeScript/Node 进程内 | 全部默认件均为进程内（SQLite 同步调用 + tree-sitter 同步解析） |
| 仅 OpenAI 兼容协议 | 索引层零网络；embedding 若启用也走同一协议（可选） |
| 低内存 | 单 worker 解析 + 分片 + 单 grammar 懒加载；显式 cache_size；单文件 2MB 上限 |
| 单进程 | 无 sidecar 时内存可控；sidecar 全部默认关闭 |
| 无网络 | 全离线可用（grammar 随包或本地缓存） |

---

## 11. K · 风险与反面证据

### 11.1 维护性风险（历史事实）

| 项目 | 事实 | 教训 |
|---|---|---|
| github/stack-graphs | archived 2025-09-09，README 明示 "no longer supported or updated by GitHub" | 押「语法层」（tree-sitter）而非「图产品」 |
| kuzudb/kuzu | archived 2025-10-10，迁往新项目；继任 LadybugDB | 嵌入式图库生态仍在洗牌 |
| CoatiSoftware/Sourcetrail | 16,453★ 但已停止维护 | star 数 ≠ 可持续性 |
| tree-sitter/tree-sitter-graph | 最近提交 2024-12-11 | 周边工具生命周期短 |
| tree-sitter-wasms | 0.1.13 落后于运行时（实测 ABI 不兼容） | 第三方 prebuilt 有滞后风险 |

### 11.2 许可证风险

| 项目 | 许可 | 风险 |
|---|---|---|
| GitNexus | **PolyForm Noncommercial 1.0.0** | 商业产品不可内嵌/分发 |
| serena | **GPL-3.0-or-later** | 内嵌即传染；只能独立进程/CLI 调用并评估边界 |
| semgrep | **LGPL-2.1** | 动态链接边界需法务确认 |
| Neo4j Community | **GPL-3.0** | 同上 |
| CodeQL | 仓库 MIT + **引擎专有条款** | 商用需授权 |
| SQLite | Public Domain | 无风险 |
| tree-sitter / ast-grep / SCIP / LadybugDB | MIT / MIT / Apache-2.0 / MIT | 低风险 |

### 11.3 被高估的项目 / 反面证据

1. **「有图就赢」被高估**：Windsurf/Devin 的 Fast Context 明确走「RL 小模型多轮检索」而非图索引，SWE-grep-mini 输出 >2,800 tok/s（Haiku 4.5 的 20×）。→ 图是**精确性工具**，不是**召回工具**；两者要组合。
2. **Augment Context Engine 的数字**（+80% 质量等）来自厂商自published，第三方评估明确标注「无独立复现」；"2x faster" 未核实。
3. **codegraph 的基准**（88% fewer calls / 62% fewer tokens）同样是自published（2026-08-05 复测），必须在本仓库复现后才可引用为结论。
4. **Glean/Kythe 的 star 数会误导**：它们是 Meta/Google 内部工程的产物，外部采用度低、部署成本极高。
5. **agentic grep/read 基线很强**：对「字符串/报错/单文件」类任务，grep+Read 往往比图查询更直接 → 图工具必须**只在符号/影响面类任务上强制**，否则是负优化。

### 11.4 工程/供应链风险

- **prebuilt wasm ABI 漂移**（已实测踩坑）→ 锁 `web-tree-sitter` 与 grammar 版本，CI 跑 smoke test（加载 6 个 grammar + 解析 1 个样本）。
- **内存峰值不可控**：wasm 线性内存不归还 OS，长会话会持续增长 → worker 定期重启（如每 500 文件或 RSS > 400MB）。
- **SQLite 写并发**：连接不可跨线程；node:sqlite THREADSAFE=1（serialized）vs better-sqlite3 THREADSAFE=2（multi-thread）→ 单写者 + WAL 读并发是唯一稳妥方案。
- **索引陈旧**：必须暴露 `index_status` 与文件 mtime/hash 校验；agent 引用 evidence 时带 sha256，防止基于旧内容改代码。
- **node:sqlite 稳定性**：Stability 1.2 - Release candidate（v25.7.0 起），非 stable → 生产默认 better-sqlite3，保留驱动抽象。

---

## 12. L · 验证 4 问

### 12.1 顶尖专家会多做哪些「没被要求」的事

1. **在真实 monorepo 上做 A/B**：WITH/WITHOUT 图工具跑同一批历史 PR（复现 codegraph 的 `claude -p` 方法），而不是只看单次 demo。
2. **量化误报而不是只量化加速**：impact top-20 人工抽检 precision，以及「agent 因错误影响面改错文件」的次数。
3. **测内存上限与长会话衰减**：RSS 随时间曲线、worker 重启策略、wasm 内存泄漏。
4. **git 历史回放验证测试选择**：用过去 200 个 commit 的 CI 失败记录算 Recall@K（这是唯一能证明「测试选择有效」的方法）。
5. **许可证与供应链审计**：把每个依赖的 license 跑一遍 scancode，特别是 GPL/LGPL/PolyForm。
6. **锁版本 + smoke test**：prebuilt grammar ABI、SQLite 版本、Node 版本三元组。
7. **建立「图 vs grep」任务路由表**：什么任务强制走图，什么任务禁止走图（否则图工具会拖慢简单任务）。

### 12.2 他们会从哪些原始素材入手

- 仓库自身的 `git log` / PR / CI 记录（影响面与测试选择的 ground truth）；
- `lcov` / `istanbul` / `go test -coverprofile` 覆盖率产物（测试映射的最强证据）；
- tree-sitter grammar 源码与 `node-types.json`（判断语法覆盖）；
- SCIP 输出的 protobuf（精确索引体积/字段）；
- Sourcegraph/Cursor/Greptile/Augment 的工程博客（唯一公开的规模数据）；
- SWE-bench 类评测集与自家历史 PR（任务成功率基线）。

### 12.3 用什么具体方法和工具

| 目的 | 方法/工具 |
|---|---|
| 解析吞吐/内存 | 本文 §13 的 Node 脚本（`--expose-gc` + `process.memoryUsage` + 3 次 warm） |
| SQLite 性能 | Evolu 的 sqlite-comparison 基准（wa-sqlite 16 workloads） |
| 图查询延迟 | 自建 10 万符号合成图 + 递归 CTE vs JS BFS 对比 |
| 影响面质量 | 历史 commit 回放 + 人工抽检 20 例 |
| 测试选择 | Recall@K（K=20）+ CI 时间对比 |
| 内存泄漏 | `--CPU-prof` / `--heap-prof` + 长时间运行 RSS 曲线 |
| 许可证 | `scancode-toolkit` |

### 12.4 除你我之外，还有谁能证明结论正确

1. **开源维护者**：tree-sitter、LadybugDB、SQLite、ast-grep 的 issue/benchmark 记录；
2. **Sourcegraph / Cursor / Greptile / Cognition 工程团队**：他们公开的数字是目前唯一可对照的工业证据；
3. **独立复现者**：本仓库的 `research/stars-codeintel.json` 与 §13 脚本可被任何人重跑（同机同版本应得到 ±20% 以内结果）；
4. **CI 日志**：测试选择与影响面的真实收益只能由长期 CI 数据证明；
5. **法务/合规**：许可证结论需由法务确认（本文只做技术标注）。

---

## 13. M · 本机实测数字（2026-11-28，Node v24.20.0）

### 13.1 tree-sitter WASM（web-tree-sitter 0.25.10 + tree-sitter-wasms 0.1.13）

| 指标 | 数值 | 备注 |
|---|---|---|
| `Parser.init()` | **9.7–11.8 ms** | wasm 运行时初始化 |
| grammar 加载（typescript） | **6.6–7.4 ms** | 2.23 MB wasm |
| 加载 6 个 grammar | 38 ms 总、平均 4 ms | ts/js/python/rust/go/java |
| 解析吞吐（62 KB / 811 KB / 3.26 MB 合成 TS） | 17.2 / 236.5 / 929 ms（warm；首轮 32 / 280 / 1100 ms） | **≈3.3–3.5 MB/s 稳定** |
| **增量重解析** | **10.87 ms**（插入 65 字节） vs 同源全量 191.4 ms → **17.6×** | 证明「保存即索引」收益真实 |
| 语法 query（2001 函数声明） | 77.1 ms | `(function_declaration name: (identifier) @fn)` |
| 语法 query（12,600 成员调用） | 81.3 ms | `(call_expression function: (member_expression ...))` |
| 冷启动（node boot + init + 1 grammar） | ≈45–55 ms | 由分阶段耗时 + Node 启动推算 |
| **内存（关键风险）** | Parser.init 后 RSS **51.6 MB**；加载 1 grammar **59.2 MB**；解析 62 KB 文件后 **133.3 MB**；解析 811 KB 文件过程中 **峰值 771–1338 MB**（3 轮，每轮 delete+gc），结束后回落 **163.6 MB** | wasm 线性内存增长不归还 OS，峰值远高于稳态 |
| 失败组合 | `0.27.2` + `tree-sitter-wasms@0.1.13` → `getDylinkMetadata` 抛错 | **必须锁版本 + CI smoke test** |

> 内存测法：`node --expose-gc`，每轮 `parse → tree.delete() → global.gc()`，读 `process.memoryUsage().rss`。峰值抖动大（同机重复测量 771/1338 MB 两轮），结论是「**峰值不可依赖、必须按 worker 隔离并周期性重启**」，不是「某确定值」。

### 13.2 原生 JS/TS 解析器对比（同一 811 KB TS 文件）

| 解析器 | 时间（warm） | 吞吐 | 备注 |
|---|---|---|---|
| tree-sitter WASM（0.25.10） | 236.5 ms | 3.3 MB/s | 语法级，增量友好 |
| @swc/core 1.16.22 `parseSync` | 193.6 ms | 4.1 MB/s | 原生 napi，AST 兼容 Babel |
| oxc-parser 0.160.0 `parseSync` | **54.5 ms** | **14.5 MB/s** | 最快；但仅 JS/TS |

**结论**：JS/TS 用 oxc 做「快速全量 AST 扫描」比 tree-sitter WASM 快 **~4.3×**（对标 swc 快 3.6×），但 tree-sitter 的增量重解析（17.6×）在「保存即索引」场景不可替代。→ JS/TS 可选 oxc 做首建全量，tree-sitter 做增量。

### 13.3 SQLite 驱动基准（引自 Evolu sqlite-comparison，2026-10-27，Node 24.22.0，Apple M5）

| 指标 | better-sqlite3 13.0.3 | node:sqlite | 结论 |
|---|---|---|---|
| wa-sqlite 16 workloads 总计 | 637 ms | 646 ms | 差 1.4% |
| 100 SELECTs 无索引 | 44.0 ms | 50.7 ms | node:sqlite 慢 15% |
| 25000 INSERTs in txn | 16.5 ms | 15.4 ms | node:sqlite 略快 |
| DEFAULT_CACHE_SIZE | **-16000（16MB）** | **-2000（2MB）** | node:sqlite 需显式调 cache_size |
| THREADSAFE | 2（multi-thread） | 1（serialized） | 都不可跨线程共享连接 |
| FTS5 | 有 | 有（ENABLE_FTS5） | 都可用 |

### 13.4 WASM grammar 体积（实测，MB）

typescript 2.23 / tsx 2.30 / cpp 4.45 / c_sharp 3.79 / rust 0.78 / python 0.45 / java 0.41 / javascript 0.62 / go 0.23；`tree-sitter-wasms` 全 36 个 grammar 目录 ~50 MB。

### 13.5 tree-sitter 原生 napi 在 Node 24 下的实测失败（→ 默认走 WASM 的直接依据）

| 项 | 实测结果（2026-11-28，Node v24.20.0，linux x64） |
|---|---|
| 组合 | `tree-sitter@0.21.1` + `tree-sitter-typescript@0.23.2`（后者 peerDependencies 锁 `tree-sitter ^0.21.0`） |
| 启动 | 加载 runtime + grammar **14.4 ms**；加载后 RSS **53.5 MB** |
| 32 KB 文件解析 | 6.21 / 5.95 / 6.12 ms → **5.1 MB/s**（比 WASM 3.3 MB/s 快 **1.5×**）；解析后 RSS **59.4 MB**（远低于 WASM 同规模 133 MB） |
| **致命缺陷** | **输入超过 32,767 个 UTF-16 码元即抛 `Error: Invalid argument`**；二分确认 32,767 通过、32,768 失败（2^15−1，疑似绑定内 16-bit 长度限制）。真实 TS/JS 文件普遍 >32 KB → 实际不可用 |
| 升级路径 | `tree-sitter@0.25.0` 与 grammar 0.23.2 peer 冲突，需 `--legacy-peer-deps`；强装后**源码编译失败**：`v8config.h:13:2: error: #error "C++20 or later required."`（binding.gyp 未传 `-std=c++20`，无 Node 24 prebuild） |

**裁决**：默认 **WASM**（`web-tree-sitter@0.25.10` + `tree-sitter-wasms@0.1.13`，版本锁死）：零编译、init 9.7–11.8 ms、grammar 6.6–7.4 ms、3.3–3.5 MB/s、增量 17.6×，代价是内存峰值高（§13.1，需 worker 隔离 + 周期重启）。原生 napi 仅在「Node ≤22 且能锁住 grammar peer 范围」时作为可选加速（约 1.5× 吞吐、约 1/2 内存），**不作为默认路径**，也不要为它引入 node-gyp/C++20 工具链依赖。

### 13.6 SQLite 递归 CTE 图查询实测（node:sqlite 3.53.4，10 万符号 / 32 万边）

**构造**（脚本 `/tmp/graphbench/g2.cjs`）：10,000 文件、100,000 符号、**319,996** 条 call/import 边（85% 前向 DAG 边 + 15% 回边制造环），每符号出度 3；索引 `edges(dst,kind)`、`edges(src,kind)`、`symbols(file_id)`；`PRAGMA cache_size=-32000`。

| 查询 | 中位耗时 | 返回行数 | 备注 |
|---|---:|---:|---|
| 建库（10 万符号 + 32 万边，单事务） | **218 ms** | — | 建库含 insert，不含索引 |
| DB 文件大小（含索引） | **19.2 MB** | — | 10 万符号量级的索引非常小 |
| 热点符号（119 个直接调用者）反向闭包 depth=1 | **0.13 ms** | 120 | `edges(dst)` 索引命中 |
| 反向闭包 depth=2 / depth=3 | **0.28 / 0.63 ms** | 204 / 436 | `UNION` 去重 + `d<3` 截断 |
| 正向（callees）闭包 depth=3 | **0.04 ms** | 39 | — |
| 单文件影响面（该文件符号 ← depth≤3 调用者 → distinct 文件数） | **0.22 ms** | — | §6.2 查询的简化版 |
| 批量 20 个文件影响面（逐文件 prepared statement） | **2.38 ms** | — | ≈0.12 ms/文件 |
| FTS5 建索引（10 万符号名） | **70 ms** | — | — |
| FTS5 查询 `sym12*` LIMIT 20 | **0.09 ms** | 20 | — |
| **物化 closure 表（depth≤3）作为对比** | 建表 **2.26 s**、**3.9M 行**、DB 涨到 **133.6 MB**（+114 MB，≈7×） | — | 查询 `0.0 ms`，相对递归 CTE 的 0.63 ms 无实际收益 |

**结论**：在最常用的 1–3 跳影响面查询上，SQLite 是**亚毫秒级**，不需要图库服务；真正会痛的是「深递归 + 稠密环」（§6.2 给了 visited 表 / JS BFS 降级与 depth 上限）。**物化传递闭包是纯负担**（磁盘 7×、构建 2.3 s），除非要做跨仓库全局影响面，否则不要建。

> 局限：合成图偏 DAG、度分布均匀；真实代码图入度呈幂律、路径更长，耗时会退化 2–10×。这些数字应当作**下界**使用，最终以 dogfooding 一个真实 monorepo 的 p95 为准。

---

## 14. N · URL 清单

### 规范/文档
- tree-sitter README：https://github.com/tree-sitter/tree-sitter
- tree-sitter grammars 组织：https://github.com/tree-sitter-grammars
- SCIP：https://github.com/sourcegraph/scip （现 https://github.com/scip-code/scip）
- SCIP 公告（8× smaller / 3× faster）：https://sourcegraph.com/blog/announcing-scip
- LSIF→SCIP 迁移（destructive/irreversible）：https://7.1.sourcegraph.com/admin/how-to/lsif-scip-migration.md
- LSIF：https://github.com/microsoft/lsif-node
- stack-graphs（archived）：https://github.com/github/stack-graphs
- Glean：https://github.com/facebookincubator/Glean
- Kythe：https://github.com/kythe/kythe
- CodeQL：https://github.com/github/codeql ；许可说明 https://codeql.github.com/docs/codeql-overview/codeql-license/（本次 404，未核实）
- ast-grep 语言表：https://ast-grep.github.io/reference/languages.html
- semgrep：https://github.com/semgrep/semgrep
- serena：https://github.com/oraios/serena
- code-graph-rag：https://github.com/vitali87/code-graph-rag
- GitNexus：https://github.com/abhigyanpatwari/GitNexus
- Kuzu（archived）：https://github.com/kuzudb/kuzu
- LadybugDB：https://github.com/LadybugDB/ladybug
- Neo4j：https://github.com/neo4j/neo4j
- sqlite-vec：https://github.com/asg017/sqlite-vec
- LanceDB：https://github.com/lancedb/lancedb
- DuckDB：https://github.com/duckdb/duckdb
- salsa book：https://github.com/salsa-rs/salsa/blob/master/book/src/overview.md
- difftastic：https://github.com/Wilfred/difftastic
- zoekt：https://github.com/sourcegraph/zoekt
- joern：https://github.com/joernio/joern
- SQLite WITH/递归 CTE：https://sqlite.org/lang_with.html
- SQLite FTS5：https://sqlite.org/fts5.html
- Node.js sqlite 文档：https://nodejs.org/api/sqlite.html
- better-sqlite3：https://github.com/WiseLibs/better-sqlite3

### 工业证据
- Cursor 索引（Merkle/92%/3.2MB）：https://cursor.com/blog/secure-codebase-indexing
- Sourcegraph Cody 上下文（含 Code Graph）：https://sourcegraph.com/docs/cody/core-concepts/context.md
- Greptile codegraph：https://www.greptile.com/blog/greptile-2
- CodeRabbit blast radius：https://docs.coderabbit.ai/security/blast-radius
- Augment Context Engine MCP：https://www.augmentcode.com/blog/context-engine-mcp-now-live
- Windsurf Fast Context：https://docs.windsurf.com/context-awareness/fast-context
- Cognition SWE-grep：https://cognition.com/blog/swe-grep
- Evolu SQLite 基准：https://github.com/evoluhq/evolu/tree/main/bench/sqlite-comparison
- codegraph（主代理深挖）：https://github.com/colbymchenry/codegraph

### 本地产物
- 抓取缓存：`research/stars-codeintel.json`
- 基准脚本（均非仓库产物，需时重跑）：
  - tree-sitter WASM：`/tmp/tsbench/clean.mjs`、`bench-wasm.mjs`、`mem.mjs`；语料生成 `gen.mjs`
  - 原生 napi / oxc / swc：`/tmp/tsbench/native-32k.cjs`、`bench-native.mjs`
  - SQLite 图查询：`/tmp/graphbench/g2.cjs`（建库）、`/tmp/graphbench/g3.cjs`（热点符号反查）
  - SQLite 驱动基准来源：https://github.com/evoluhq/evolu/tree/main/bench/sqlite-comparison （results-2026-10-27/node-darwin-arm64.md）
  - node:sqlite 文档：https://nodejs.org/api/sqlite.html

