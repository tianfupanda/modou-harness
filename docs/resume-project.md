# 墨斗 Modou — 简历项目素材

> 用途：求职简历 / 面试讲述。**不属于设计文档系列**，不参与 `check-consistency` / `verify-design-doc` 校验（两者只扫 `docs/0\d-*.md`）。
> 所有数字均为本机复跑实测，复跑命令见 §6。仓库 git 历史为 2026-11-28 起，简历时间跨度按实际填写。

---

## 1. 简历条目（可直接粘贴）

**墨斗 Modou — AI 编程 Agent Harness｜个人开源项目（TypeScript / Node 22）**
`github.com/tianfupanda/modou-harness`

> 独立完成从架构设计、模块实现、评测体系到 CI 的完整闭环：约 1.4 万行（源码 5.4k / 测试 3.9k / 工具与评测 5.1k），300 单测 + 206 项机器门禁全绿。

### 总体设计：四层架构，每层可被单独证伪

```
CLI Shell (TUI / 非交互 JSON / 退出码 / 信号)
      │
Session Runtime ── Turn Loop · 预算 · 中断恢复 · 事件总线
      │                    │
   ┌──┴────────┬───────────┴────────┐
Context     Tool Layer         Org Runtime
Engine      (fs/shell/git/     (角色 · DAG · 租约
(分层/压缩/   test/graph/task)    · 门禁 · 交接)
 去重/缓存)       │                  │
   └──────────┬──┴──────────────────┘
        Graph Service ── Workspace ── Evidence Store
        (进程内 codegraph)  (git worktree)  (SQLite)
```

**四条贯穿全局的架构决策**（每条都能反向排除一种方案）：

| 决策 | 排除掉的方案 | 换来什么 |
|---|---|---|
| **单进程**：图谱、索引、子 Agent 全是模块不是服务 | MCP 子进程 / 独立索引进程 | 首轮即可用、省一套 runtime、图谱连接天然共享、内存低一个数量级 |
| **图谱优先**：检索默认走图，文本是降级路径且被计数 | grep + Read 平权 | 检索成为可度量、可审计的默认路径，而非"需要 prompt 才想起来的工具" |
| **契约即门禁**：Agent 交接是带 schema 的产物（设计稿/patch/证据包） | 自然语言"我改好了" | 协作可机器校验，成本可归因 |
| **验证独立**：写代码的 Agent 不能给自己签字 | 自评 / 自述完成 | 通过与否由外部复跑决定 |

### 技术方案：五个核心子系统

**1. 代码图谱（进程内嵌入 + 输出预算）**
封装 codegraph 为 `GraphService`，动态 `import()` 懒加载保持启动路径干净；8 个符号级工具（query/node/callers/explore/trace/impact/read/search）各有字符硬顶（4K/2K/1.5K…）。返回 **`GraphEnvelope`**：除文本外还带 `coverage`（resolved/unresolved/dynamicHops）、`freshness`、`budget` —— 盲区显式建模而非假装没有。源码片段与 `Read` 逐字节同构（`<n>\t<line>`），避免二次读取把省下的 token 还回去。

**2. 组织内核（确定性，与模型解耦）**
`TaskCard` = 目标 + 可执行验收命令 + 写域 glob + 依赖；`Lease(paths, owner, ttl)` 按最长前缀匹配，重叠即冲突；门禁固定四段 `self-test → verify → review → integrate`，`reworkCount > 3` 触发熔断；并行调度按**写域无重叠**贪心分批，批内并行、批间串行。整套逻辑零模型依赖，可纯单测钉死——模型只决定"谁来执行"，接在最薄的一层。

**3. 长任务续跑（只信磁盘，不押注进程内存）**
`state.json` 原子替换（tmp + rename）、`events.jsonl` 追加 + fdatasync、torn-tail 截断、flock 保证单 writer；`epoch` 单调递增，旧 epoch 写入一律拒绝；resume 用 **input/env/output 三 hash 幂等重放**；`StopPolicy` 同类失败连续 3 次即停。检查点用**影子 ref**（临时 `GIT_INDEX_FILE` + `git read-tree` + `refs/modou/<run>/<seq>`），48 次快照后 HEAD、暂存区、hook 副作用为零，且自动排除 `.run/`、`.codegraph/`、`.modou/`（日志可能含 token、索引库 40MB+）。

**4. 上下文引擎（不押注压缩器）**
分层 L0 系统 / L1 组织 / L2 任务 / L3 检索 / L4 轨迹，稳定前缀利于 prompt cache。关键反直觉决策：**不指望"压缩器保留重要的东西"，而是把目标/约束/接口/坑四类事实存进 `state.json`，每轮重建 ≤300 token 注入块注入 system 侧**。预算不足时按 `goal > constraint > pitfall > interface` 优先级裁剪（而非顺序截断，那会在预算紧张时随机丢掉某一类），并为"有事实未列出"的告警预留位置——否则告警会被一起挤掉，变成模型不知情地继续干活。

**5. 验证运行时（把"绿"拆成可判定的证据）**
干净 worktree + 相同 lockfile 复跑；快照隔离（测试文件与 `scripts/` 还原基线，改测试直接判 fail）；不只判 `exit 0`——**解析用例数**，挡住空测试集、`--passWithNoTests`、skip 三类假绿；`env -i` + 白名单禁 SKIP/CI 逃逸；bubblewrap 沙箱。再往上加一层 **`discrimination` 判定**：基线红→改后绿才是 `discriminating`，基线本就绿则返回 `blind`，明示"测试绿不构成缺陷已修的证明"。

### 工程设计手法

- **硬性 LOC 预算写进 CI**：12 个模块逐个设预算（合计 7,700 行），超 ±15% 必须评审——把"别过度设计"变成可执行的约束而非口号。
- **每个抽象必须有两个真实调用点，否则内联**：去重模块 97 行、Skill 运行时 252 行（预算 300）都是按最小实现写的；刻意没做"多 Implementer 并行"直到串行版被证明有价值。
- **性能问题定位到根因再动手**：启动 p95 83→26ms 不是优化 import，而是实测出"入口是 `.ts` 就必然付 25–35ms 类型剥离开销"，于是新增 ~50 行 `bin/modou.mjs` 快速入口，只对 `--help/--version` 短路，其余子命令才动态加载。
- **功能状态三档口径**：库已实现 / CLI 已接入 / 端到端验证过，只有第三档才允许对外说"能用"——这条是被自己踩坑（`plan/run` 有库无 CLI 入口，用户根本用不了，文档却写"已实现"）后固化成检查项的。

### 结果（支撑性，一行一个）

真实仓库 7 任务 × 3 轮 **21/21**（Wilson 95% 下界 0.845）；图 precision **0.95** / recall **1.00**（以 tsc 为真值，n=60）；变异测试判别力 **8/8**；启动 p95 **26ms**、10 万行索引 **6.7s**、峰值 **737MB**；组织臂成本 **0.82×**；4C/8G 低配三项全过；GitHub Actions 四 job 真实跑通。

**技术栈**：TypeScript、Node 22（内置 SQLite / SSE 流式）、tree-sitter、codegraph、git worktree 与影子 ref、bubblewrap、GitHub Actions、CycloneDX SBOM。

---

## 2. 一句话压缩版（版面紧张时用）

> **墨斗 Modou｜个人开源 AI 编程 Harness**：单进程四层架构——进程内代码图谱做默认检索面、确定性组织内核（DAG / 写域租约 / 门禁 / 熔断）约束多 Agent、磁盘状态 + 双 hash 幂等重放支撑长任务续跑、验证层区分"测试通过"与"缺陷已修"。约 1.4 万行，300 测试全绿，真实仓库 21/21。

---

## 3. 面试时的三个技术切口

1. **"我为什么不押注压缩器"** —— 常规做法是调压缩策略保住目标；我的做法是把目标/约束从"会被压缩的历史"里彻底拿出来，每轮从磁盘重建。副作用是**召回变成确定性可测的**（字符串包含，不需要模型判定"记不记得"）。
2. **"确定性内核 / 模型外环"的分层** —— 多 Agent 的价值主张是写域隔离 + 独立验证，这两条恰好完全可确定性验证；角色 prompt 写得再漂亮也没法证明有效，所以先做内核、后接模型。
3. **"绿不是证据"** —— 门禁 `ok: true` 把"测试过了"和"问题解决了"混成一个，在测试没覆盖根因时必然分叉。拆成 `discriminating / blind / unknown` 三态，是在没有证据时拒绝声称有证据。

---

## 4. 诚实边界（面试被追问时的口径）

| 别说什么 | 该说什么 | 依据 |
|---|---|---|
| "多 Agent 稳定提升成功率" | 能力边界实验 n=3：B 臂 3/3 vs A 臂 2/3，Fisher p≈1.0，**统计上无法区分** | `docs/42-capability-probe.md` |
| "组织并行更快" | 实测墙钟 **1.25×（更慢）**，据此把设计稿"≤0.8×"目标判为错的 | `docs/18`、`docs/19` |
| "任务解决率 X%" | 只能报 21/21 与 Wilson 下界 0.845；样本是 7 个任务、单仓库 | `docs/28` |
| "端到端全通了" | 按三档口径逐项说，Architect/Reviewer/Integrator 未实现 | `docs/26` |
| "被第三方独立复跑过" | **没有**；无外部执行者、未投稿公开榜单 | `docs/26 §2.5` |

---

## 5. 数据溯源表（每条数字对应一手来源）

| 数字 | 出处 |
|---|---|
| 300 单测 / 206 门禁 / 变异 8/8 | `npm test`、`npm run check`、`node tools/verify-mutants.mjs` 本机输出 |
| 图 precision 0.95 / recall 1.00 | `node tools/graph-correctness.mjs . --sample 60`（tsc 为真值） |
| 21/21、Wilson 0.845 | `docs/28-real-repo-repeat.md`、`research/evidence/28-real-3rounds.json` |
| 启动 24–26ms、索引 6.7s / 737MB | `docs/23-m5-release.md` §1、§4 |
| 组织臂 0.82×、墙钟 1.25× | `docs/18-org-arm.md` |
| 并行墙钟 6.1× | `docs/19-parallel-and-lead.md` |
| 4C/8G 三项全过 | `docs/24-sbom-lowspec.md` §2 |
| 1.4 万行 | `wc -l src/*.ts test/*.ts tools/*.mjs bin/*.mjs` |

---

## 6. 别人怎么复核这些数字

```bash
npm run check            # typecheck + 300 测试 + 206 项 lint/一致性/设计文档检查
node tools/verify-mutants.mjs                              # 变异判别力 8/8
node tools/graph-correctness.mjs . --sample 60             # 图 precision/recall
node tools/bench.mjs                                       # 启动与索引性能
node tools/lowspec-bench.mjs                               # 4C/8G cgroup 低配
npm run test:real                                          # 真实仓库任务评测（需模型凭据）
```

上述命令全部**不依赖本文件**：数字由脚本产出，任何人可重算。
