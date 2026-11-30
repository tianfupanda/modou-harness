# 06 性能与资源预算：把"快和省"变成可测的硬指标

> 图：预算包络以 §3 表为准（不单独出静态图，避免维护成本）；分层见 `diagrams/02-architecture.dot`
> 原则：**先定预算，再写代码**；每个模块有内存/时延/依赖上限，超了必须砍功能，不是加机器。

## 1. 为什么专门有一章

用户要求"高性能、资源占用少、内存低、效率高"。这类要求如果只写在原则里，实现时必然被"先跑通再说"吞掉。所以本章把要求变成：
1. **可测指标**（怎么量、量什么、在什么硬件上）；
2. **预算分配**（每个模块能花多少）；
3. **超预算的处置**（砍什么、降级什么）；
4. **回归门禁**（CI 里挡住性能退化）。

## 2. 测量口径（先统一，再谈数字）

- **硬件基线**：Intel Core Ultra 7 155H / 22 线程 / 30GiB / Linux 6.6（本机）；另记录一台 4 核 8GB 低配机作为"低配红线"。
- **仓库样本**：S = 1 万行 TS（约 300 文件）；M = 10 万行（约 2,000 文件）；L = 100 万行（约 15,000 文件，取真实 OSS 仓库）。
- **测量工具**：`hyperfine`（冷/热启动）、`/usr/bin/time -v`（峰值 RSS）、`node --cpu-prof`、`heaptrack`、`perf stat`、`strace -c`、SQLite `EXPLAIN QUERY PLAN`、自建 `modou doctor --bench`。
- **统计口径**：每项 ≥5 次，报中位数与 p95；冷启动前清 page cache（`echo 3 > /proc/sys/vm/drop_caches`，需 root，CI 用容器）。
- **测量点必须写清**：同一个“图查询”在三个测量点相差两个数量级——进程内 SQLite 微秒级、工具往返（含 JSON 格式化）、CLI 端到端（含进程启动；参照 codegraph CLI 实测 ~90 ms 地板）。目标与报表必须注明测量点，禁止把三层混成一个 p95（evidence/11 §2–§3）。
- **本机实测语料**：dataforge-studio 裁剪副本 462 文件 / 60,845 行 / 2,450,443 字节源码；所有“10 万行”结论都是按行数线性外推，必须标注“外推”（evidence/11 §1）。
- **禁止**：用"感觉快了"、用单次跑分、用不同机器对比、用未 pin 版本的依赖对比。

## 3. 指标与目标

### 3.1 启动与交互时延

| 指标 | 目标（基线机） | 低配红线（4C/8G） | 测量点（必填） |
|---|---|---|---|
| `modou --version` 冷启动 | ≤ 80 ms p95 | M1 回填 | hyperfine；Node 空启动实测 19.8 ms 是地板（evidence/11 §3） |
| `modou run` 到首个模型请求发出 | ≤ 1.2 s | M1 回填 | 打点 |
| 图查询 · 进程内（SQLite 只读，warm） | ≤ 10 ms p95 | M1 回填 | 进程内循环 200–300 次；实测 name 0.006 / 1-hop 0.043 / FTS 0.036 ms（evidence/11 §2） |
| 图查询 · 工具往返（含 JSON 格式化，不含模型） | ≤ 50 ms p95 | M1 回填 | 工具调用前后打点；进程内为 µs 级，余量留给序列化与截断（evidence/11 §2–§3） |
| 图查询 · CLI 端到端（含进程启动） | ≤ 400 ms p95 | M1 回填 | spawnSync warm n=10；实测 query 210 ms、explore 387 ms、status 297 ms；其中 ~90 ms 是 codegraph CLI 进程启动地板（evidence/11 §3） |
| 索引后首次可用（S 仓库） | ≤ 2 s | M1 回填 | 打点 |
| TUI/流式首字（非图查询，p50） | ≤ 200 ms（沿用设计预算，M1 校准） | M1 回填 | 打点 |

> explore / trace / impact / query 一律按上面三档分点报告，不再为单条命令各设一个 p95；旧的多套混用 p95 口径作废（evidence/11 §2–§3）。表中“M1 回填”的低配红线原来没有实测依据，M1 在 4C/8G 机上实测后补。

### 3.2 索引吞吐与新鲜度

| 指标 | 目标 | 依据 |
|---|---|---|
| 全量索引 S（1 万行/300 文件） | ≤ 2 s | tree-sitter WASM 单文件 ~2–5 ms |
| 全量索引 M（10 万行/2,000 文件） | ≤ 15 s | 本机 60,845 行实测 5.32–5.71 s，10 万行为线性外推（evidence/11 §1）；并行 2 worker |
| 全量索引 L（100 万行/15,000 文件） | ≤ 180 s | 对齐 codegraph 公开量级（70k 文件 <12 min，2C/6G） |
| 单文件增量（watch） | ≤ 100 ms | codegraph watcher 300 ms debounce |
| 全仓增量（git pull 后） | ≤ 5 s（M） | 内容哈希比对 |
| 索引期间 agent 可用 | 是（后台索引 + 部分结果 + stale 标记） | 不允许"索引完才能用" |

### 3.3 内存（RSS）

| 场景 | 目标 | 说明 |
|---|---|---|
| 空进程（`--version`） | ≤ 70 MB | 取 §4 模块预算 cli 30 + session/store 40 之和，两表自洽（evidence/11 §7） |
| 会话空闲（S 仓库，无索引） | ≤ 120 MB | 含 provider/TUI |
| 索引 S 峰值 | ≤ 180 MB | 按 60,845 行 1,016 MB 等比例外推（外推，evidence/11 §1） |
| 索引 M 峰值 | ≤ 1.5 GB | 本机 60,845 行实测 1,016 MB；10 万行外推约 1.7 GB，1.5 GB 需优化达成（外推，evidence/11 §1） |
| 索引 L 峰值 | 不设单进程上限（同比例外推已超单机合理 RSS） | 强制分批索引 + 关闭 FTS5 重建 + 减少 grammar（evidence/11 §1） |
| 长会话（50 轮，含图谱） | ≤ 500 MB 且**不随轮数线性增长** | 关键：内容寻址账本 + 折叠 + releaseMemory |
| 工具输出硬顶 | explore ≤4,000 字符；query ≤2,000；node ≤1,500；trace ≤4,000；impact ≤6,000 | cap 4K 时 12 题读入 48,000 字符（无上限 295,629），判对 9/12（evidence/11 §4） |
| 依赖体积 | 主包 ≤25 MB；平台二进制安装时按需下载，不进主包 | 平台包实测 300 MB / 1,653 文件（evidence/10 §1） |

### 3.4 CPU 与并发

| 指标 | 目标 |
|---|---|
| 空闲 CPU | ≈ 0%（无轮询；watcher 用 inotify） |
| 索引 CPU | ≤ 2 核（默认 worker = min(4, cores/4)） |
| 单轮 agent CPU（不含模型等待） | ≤ 300 ms |
| 并行子 agent | ≤ 3（可用 `org.max_parallel` 调，但默认 3） |
| 事件循环阻塞 | 单次同步任务 ≤ 16 ms（长任务进 worker） |

### 3.5 Token 与成本效率

| 指标 | 目标（相对无图谱基线） | 依据 |
|---|---|---|
| **每任务读入 token（主指标）** | **−30%（方向性）**；门禁 ≥−25% 且配对 95%CI 上界 <1.0（n≥57 题/臂） | 本机盲跑配对 A/B：106,079 → 74,176 字符 = −30.1%（n=12、单仓库）；几何均值 0.766、95%CI [0.437,1.410]、sdLog 1.087（evidence/10 §10.3）；样本量见 evidence/11 §6 |
| 每任务成本 | 不单独承诺；仅作 token 的等比推论 | 成本未直接测，无逐任务账单（evidence/11 §6） |
| 残余上下文 | ≤ 1.3× 基线 | 上游实测 +80% 是主要反效果，必须治理 |
| 文件读取次数 / grep 次数 / 工具调用次数 | **取消**（不再作为指标） | 调用次数 20–23（grep）vs 26（图）无下降；机制是单次输出体量变小（evidence/10 §10.3） |

> 口径说明：不再用“上游数字 × 打折系数”推导目标（上游 A/B 由工具作者执行、单次 run、仓库偏中小）；主指标改列本机盲跑配对实测，上游数字只作机制参考。

> 实测补充（2026-11-28）：若走自研 tree-sitter WASM 回退，解析内存峰值 771–1338 MB（稳态 163.6 MB），**必须 worker 隔离并周期性重启**；codegraph 原生 Rust kernel 不在此列。索引 M 的 1.5 GB 预算按"原生 kernel + 2 worker"给；L 规模必须分批，若回退 WASM 还需下调仓库规模（evidence/11 §1）。

## 3.6 Prompt cache 效率（成本的第一杠杆）

- OpenAI 兼容缓存通常要求前缀 ≥1024 token，且前 1024 token 逐字节一致；同一 key 超过约 15 req/min 会出现部分 miss。
- 因此系统提示、工具 schema、角色卡必须是**稳定前缀**：固定顺序、无时间戳、无随机 id、无动态文件列表；动态内容一律放末尾。
- 多 agent fan-out 共享相同前缀，并在 5 秒内并发发出以命中缓存；子 agent 继承父 agent 的缓存前缀。
- 指标：cache-hit token / 总输入 token ≥ 70%（稳定会话）；缓存命中率回归纳入 CI 成本门禁。

## 4. 预算分配（模块级）

| 模块 | 内存预算 | 启动成本 | 依赖预算 | 关键约束 |
|---|---|---|---|---|
| cli/TUI | 30 MB | ≤ 30 ms | 0 重依赖（不用 ink 之类大包） | 懒加载子命令 |
| session/store | 40 MB | ≤ 20 ms | node:sqlite（内置） | WAL、prepared statements |
| model/provider | 20 MB | ≤ 10 ms | fetch（内置） | 流式，不缓存全文 |
| context | 60 MB | — | 0 | 账本用 hash 索引，不存全文 |
| graph | 250 MB（M） | ≤ 50 ms | codegraph（pin） | 只读连接、releaseMemory |
| tools | 30 MB | ≤ 20 ms | 少量 | 输出硬顶、流式截断 |
| org | 20 MB | — | 0 | 同进程协程，不 fork |
| skills | 10 MB | ≤ 10 ms | 0 | 按需读文件 |
| verify | 20 MB | — | 0 | 子进程跑测试，输出截断 |
| store/observe | 20 MB | ≤ 10 ms | 0 | 批量写、异步 flush |

合计目标：M 仓库会话 ≤ 500 MB（表中十项之和 30+40+20+60+250+30+20+10+20+20 = 500 MB，evidence/11 §7），其中图谱（graph 250 MB）占一半。

M6 `longrun` 额外 **≤25 MB**（journal 从 checkpoint 之后增量读，不整文件载入；注入块每轮重建），不计入 500 MB 会话预算；`modou run status` 首屏 ≤1.2 s，跑测试/验收在子进程，不占主进程堆。

## 5. 低内存与低时延的具体手法

1. **单进程 + worker_threads**：不 fork 子进程跑索引；worker 只做 CPU 密集解析，主线程保持响应。
2. **SQLite 调优**：`PRAGMA journal_mode=WAL; synchronous=NORMAL; cache_size=-32000; mmap_size=268435456; temp_store=MEMORY`；避免 ORM。
3. **流式处理**：文件读取按行流式、工具输出按行截断；禁止把整个仓库/整份日志读进内存。
4. **懒加载**：grammar 按语言首次使用时加载（codegraph 的 lazy-engine 同理，约 90% 惰性）；可选二进制缺失时回退 WASM。
5. **内容寻址去重**：同一 `content_hash` 的源码只保留一份；重复发送用引用占位。
6. **释放**：每轮结束 `graph.releaseMemory()`；关闭游标；清空大数组；避免闭包持有 session。
7. **不缓存模型全文**：只留摘要 + tool_calls + 证据路径；原始响应落 jsonl，按需读。
8. **依赖预算**：每个新依赖必须在 PR 里写"为什么内置实现不够"，且解包体积 ≤ 2 MB；CI 检查 `npm ls --all` 数量与体积。
9. **启动裁剪**：`--version/--help` 不加载 provider/graph；子命令按需 import。
10. **GC/堆**：默认不调 `--max-old-space-size`；长会话 RSS 接近 500 MB 预算时触发一次主动 `global.gc`（`--expose-gc` 可选）并记录。

## 6. 超预算的处置顺序（提前写死，避免临时拍脑袋）

1. 降级：关闭可选能力（FTS5 重建、向量、精确层 sidecar、MCP）。
2. 缩减：减少 grammar 数、减少默认 explore 预算、减少并行数。
3. 异步：把阻塞操作移出关键路径（后台索引、延迟 flush）。
4. 换实现：换更小的库/去掉抽象层。
5. 砍功能：最后才砍；砍之前记录 ADR。

**不允许**：靠加机器、靠"用户机器都很好"、靠隐藏的性能退化。

## 7. 性能门禁（CI）

| 门禁 | 阈值 | 动作 |
|---|---|---|
| 启动时延 | 回归 > 20% | 阻断合并 |
| 索引吞吐 | 回归 > 20% | 阻断 |
| 峰值 RSS（M 仓库） | > 1.5 GB | 阻断（本机 60,845 行实测 1,016 MB，evidence/11 §1） |
| 索引库体积 | > 10× 源码字节 | 阻断（实测 8.2–8.6×，evidence/11 §1） |
| 图查询 p95 · 进程内 | > 10 ms | 阻断 |
| 图查询 p95 · 工具往返 | > 50 ms | 阻断 |
| 图查询 p95 · CLI 端到端 | > 400 ms | 阻断（含进程启动地板，evidence/11 §3） |
| 依赖体积 | 增加 > 2 MB | 需评审 |
| 工具输出超限 | 任何工具返回 > 硬顶 | 阻断（说明截断失效） |
| 长会话内存斜率 | 50 轮增长 > 50 MB | 阻断 |

## 8. 基准脚本（M0 就要有）

`scripts/bench/run.sh` 输出 JSON：`{commit, machine, repo, cold_start_ms, first_token_ms, index_s, index_peak_rss_mb, index_db_mb, explore_p50/p95_ms{inproc,tool,cli}, impact_p95_ms{inproc,tool,cli}, session_rss_50turns_mb, tool_calls, tokens, cost}`（延迟必须按三档分点记录，evidence/11 §2–§3），进 `bench/results/<date>/` 并纳入 git，形成可对比的历史曲线。

> 没有基线数字的"高性能"是修辞；本章的验收标准是"`modou doctor --bench` 能跑出与本文目标表对照的数字"。
