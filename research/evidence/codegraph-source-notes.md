# codegraph 源码与原始文档笔记（证据附注）

> 采集时间：2026-11-28。对象：`colbymchenry/codegraph`（GitHub，79,006★ / 5,271 forks / MIT / TypeScript）。
> 本文件只记录**从源码、schema、上游 docs 与 npm 元数据直接读到的事实**，用于支撑 03 章的结论；不含二手转述。
> 原始素材：npm tarball 解包 + 仓库 `src/`、`src/db/schema.sql`、`docs/design/*`、`docs/benchmarks/*`。

## 1. 发布物与运行时门槛

- npm 包 `@colbymchenry/codegraph@1.6.5`；`unpackedSize` 1,798,870 B，348 个文件，6 个平台可选二进制依赖；带 SLSA provenance 与 SHA512 integrity。
- `package.json` engines：Node `>=20 <25`；**库内嵌入需要 Node 22.5+**（依赖 `node:sqlite`）。开发需 ≥22.12。
- 构建必须把 `schema.sql` 与 wasm 复制进 `dist/`（否则运行期找不到）。

## 2. 数据模型（`src/db/schema.sql`）

| 表 | 关键列 | 说明 |
|---|---|---|
| `schema_versions` | version, applied_at | 升级闸门；不匹配必须重建 |
| `nodes` | id, kind, name, qualified_name, file_path, language, start_line, end_line, docstring, signature, visibility, is_exported, is_async, type_parameters, return_type, updated_at | 符号表；行号区间是 Read 等价的基础 |
| `edges` | id AUTOINCREMENT, source, target, kind, metadata, line, col, provenance | 唯一索引 `(source,target,kind,IFNULL(line,-1),IFNULL(col,-1))` |
| `files` | path, content_hash, language, size, modified_at, indexed_at, node_count, errors, generated | 增量同步的 Merkle 单元 |
| `unresolved_refs` | status(pending/failed), reference_name, name_tail, candidates | 覆盖度与补边的输入 |
| `name_segment_vocab` | segment | 名称分段词表（搜索/模糊匹配） |

另有 FTS5 虚表用于符号全文检索。

## 3. 公开 API（`src/index.ts` 与 `dist/index.d.ts`）

- 生命周期：`CodeGraph.init/open(root)`、`indexAll({onProgress,signal,verbose,paths})`、`indexFiles`、`sync`、`watch`、`unwatch`、`getIndexState(): 'indexing'|'complete'|'partial'|'failed'|null`、`isIndexStale()`、`getStats()`、`releaseMemory()`、`close()`。
- 查询：`searchNodes(query, options?)`、`getCallers(nodeId, maxDepth=1)`、`getCallees`、`getImpactRadius(nodeId, maxDepth=3, options?)`、`buildContext(task, {maxNodes, includeCode, format})`。
- 图遍历：`getNode/getNodesByIds/getOutgoingEdgesFrom/getIncomingEdgesTo/getFanIn/getFanOut/getTopDependedOn/getFileDependentCounts`。
- 其他导出：`DatabaseConnection`、`QueryBuilder`、`getDatabasePath`、`initGrammars/loadGrammarsForLanguages`、`FileLock`、`MemoryMonitor`、`FileWatcher`、`MCPServer`；默认导出 `CodeGraph`。

## 4. 引擎与回退（`src/lazy-engine.ts`、`src/extraction/kernel/loader.ts`）

- `engine()` 惰性 `require('./engine')`；`FileWatcher`/`MCPServer` 用 `defineProperty` getter 延迟加载——**未用到图能力时不付加载成本**。
- Rust kernel 是可选 `.node`：搜索顺序 `CODEGRAPH_KERNEL_PATH` → `<pkg>/kernel/codegraph-kernel.node` → `<pkg>/codegraph-kernel/prebuilds/<platform>-<arch>/`；失败返回 `null` 并**静默回退 WASM**；kill switch `CODEGRAPH_KERNEL=0`；`KERNEL_ABI_VERSION` 校验；`KernelBuffers{meta,nodes,edges,refs,arena}` 一次边界穿越。

## 5. MCP 行为（`src/mcp/server-instructions.ts`，11,353 B）

- 默认只暴露 **一个** `codegraph_explore`；其余 node/search/callers/callees/impact/files/status 仍存在但 unlisted，用 `CODEGRAPH_MCP_TOOLS` 打开。
- `initialize` 时注入 system prompt：Read 等价格式、反模式（勿 grep 复核、勿先 Read、勿委派读文件子代理）、stale banner 处理、`CODEGRAPH_EXPLORE_DEDUP=1` 去重。
- 自述限制：索引滞后约 1s、解析 best-effort、不做正确性校验。

## 6. explore 预算与自适应（`docs/benchmarks/explore-budget-allocation.md`、`adaptive-explore-sizing.md`）

- `maxOutputChars` 硬顶 25K；469 文件小仓库 tier=18,000 字符、每文件上限 3,800、默认 5 个文件。
- funnel：17 grouped → 10 score floor(≥3) → 7 relevance gate(graph ≥0.0193) → 5 输出；区分 delivered 与 allocated。
- 自适应尺寸默认开启，逃逸开关 `CODEGRAPH_ADAPTIVE_EXPLORE=0`；曾因 sibling-heavy 流程 read-back 回退而 refine。
- 诊断：`CODEGRAPH_EXPLORE_DEBUG=1|stderr|json|<path>`。

## 7. 上游用 A/B 否决的设计（`docs/design/agent-codegraph-adoption.md`）

- Read-deny hook 方案：工具调用约 2×、9–10 轮、200–239s，agent 用 `Bash python3` 绕开 Read 限制 → **否决**。
- 结论：杠杆是「达到 Read 等价（同字节行号格式）+ 覆盖率 + 充分性」，不是"新加一个工具"；MCP server 首轮 pending 会让 agent 整轮用不上图。

## 8. 性能与效果原始数字

- README 复测（7 仓库、Claude Code headless、4 runs median、2026-08）：88% 更少工具调用、53% 更快、62% 更少 token、44% 更便宜、7/7 仓库文件读取为 0；同一组实验的**残余上下文多约 80%**（VS Code 67k vs 18k tokens）。
- `docs/benchmarks/codegraph-ab-matrix.md`：37 cell、每臂 1 run（复跑脚本 `scripts/agent-eval/run-all.sh`）；with 臂 reads 159→38（−76%）、greps 72→22（−69%）、成本 $15.4 vs $13.8、均值 38s vs 48s；with 臂 0 Bash / 0 子代理，without 臂另 52 globs + 37 shell find/grep + 1 子代理。
- `call-sequence-analysis.md`：trace 工具采用率 3/37；body-inlining trace 实验最佳（turns 6.8、37s、最便宜）。
- 索引：Swift 编译器 27k 文件约 100s；改一个文件 resync ~4s；2 核/6GB 的 Linux kernel 70k 文件 <12min；watcher 300ms debounce；lazy-engine 约 90% 惰性。

## 9. 未从上游获得、必须自证的部分

- "端到端连通率"、dynamic dispatch 覆盖率、Framework Pack 有效性：上游有 playbook（`dynamic-dispatch-coverage-playbook.md`，92KB）但没有公开的跨框架数字，本方案用 `modou graph coverage` + gold 任务自测。
- 残余上下文治理：上游承认 +80% 但未给治本方案，03 章的内容寻址账本 + 引用占位 + 折叠属本方案设计，需 A/B 验证。
