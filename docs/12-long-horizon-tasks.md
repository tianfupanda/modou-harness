# 12 长任务执行能力（8–32 小时自主任务，跨天续跑）

> 图：[12-run-state.dot](../diagrams/12-run-state.dot)（状态机）、[12-context-layers.dot](../diagrams/12-context-layers.dot)（上下文分层）、[12-resume-sequence.puml](../diagrams/12-resume-sequence.puml)（跨进程续跑时序）
> 状态：**设计稿（v0.1，2026-11-29）**。本次只做方案，不含实现；实现归 M6（08 章）。
> 证据：[evidence/12-longrun-power.md](../research/evidence/12-longrun-power.md)（功效）、[evidence/11-measured-budgets.md](../research/evidence/11-measured-budgets.md)（本机实测预算）、[evidence/10-graph-vs-grep-results.md](../research/evidence/10-graph-vs-grep-results.md) §10（盲跑基线）。

## 0. 结论先行

1. 长任务的瓶颈不是“模型不会写代码”，而是四类可测量失败：**上下文腐烂**（NoLiMa：32K 时 11 个模型跌破短上下文基线的 50%，GPT-4o 99.3%→69.7%）、**目标漂移**（本机 DSH 源码：`activation` 进程内、从不持久化，恢复后 goal 处于 disarmed）、**崩溃即丢状态**（DSH 后台作业注册表只在内存）、**没有客观完成判据**（靠人工 review 打分会引入主观性）。
2. 因此能力 = 4 个机制：**检查点 + 幂等重放**、**里程碑可执行验收**、**上下文分层与压缩**、**止损 + 预算**。不是新 agent 框架，也不需要多机分布式。
3. 新代码预算 **600 行 + 350 行测试**，不新增依赖，复用现有 session / jsonl / compaction / graph（02 章）。基线 7,700 行不变，M6 单独列预算。
4. 跨天续跑的前提是**状态只在磁盘**：`kill -9` 后由另一进程接管；hash 不一致就拒绝续跑，不猜。
5. 先证伪再扩量：阶段 0 是确定性机制测试（无 LLM），阶段 1 是配对试点（连续指标），阶段 2 才是 8h 二元成功率（需 291/臂，未跑）。**在阶段 2 数据出现前，不宣称“长任务成功率提升”。**

## 1. 范围与非目标（已与用户确认）

| 维度 | 本方案的定义 | 依据 |
|---|---|---|
| 任务时长 | 8–32 小时自主执行（人类专家等效工时） | 用户拍板：跨天/跨会话续跑 |
| 成功判据 | 每个里程碑的验收命令 exit 0；全部通过后产出可合并 diff | 用户拍板：里程碑可验证 + 最终 PR 可合并 |
| 副作用 | 允许本地 commit / 分支；push / PR / issue 需显式授权门，默认拒绝 | 用户拍板：本地自由、外部授权 |
| 运行形态 | 单机、单仓库、单进程为主；子代理可选但非必需 | 01 章平台约束（单进程、不 fork 上游） |
| 非目标 | 不做多机调度、不做“无人值守提 PR”、不做模型训练/微调、不承诺成功率数字 | 原则 6（不写未来功能）与 07 章预注册要求 |

## 2. 顶尖专家会做、但需求里没写的 10 件事

| # | 动作 | 为什么必须做 | 本方案落点 |
|---|---|---|---|
| 1 | 先统计失败分布，再设计机制 | 不知道失败长什么样，机制就是拍脑袋 | `events.jsonl` 落 `failure_class`，M6 第 1 周先跑 20 次失败样本 |
| 2 | 把任务切成 ≤40min 的里程碑，每个都写验收命令 | 8h→12 个、32h→48 个里程碑（40min/个）；没有验收就没有“进展” | §5.1 契约；§7.1 门禁 |
| 3 | 状态写盘 + 幂等重放 + hash 冻结 | resume 会重复副作用（push/commit/写文件），这是长任务最常见的隐形损坏 | §5.3；DSH 的 `truncateTornTail` 是同类问题的实证 |
| 4 | 把 `kill -9` 当常规测试而非异常测试 | 跨天任务的崩溃是常态；只在正常路径测 resume 等于没测 | §7.1 阶段 0：10 次 kill 注入 |
| 5 | 保护“目标”不被压缩掉 | 压缩按 token 触发，最先被删的往往是目标与约束 | §5.4：每轮派生 ≤300 token 注入块（system prompt context，不落盘），不押注压缩器保留什么 |
| 6 | 给压缩设召回指标 | 压缩后“看起来还在”，实际关键事实已丢 | §7.1：20 条关键事实召回 ≥95% |
| 7 | 失败分类 + 止损 | 同类失败重试是 token 黑洞；DSH 默认 `blockedAfterConsecutiveRounds=3` | §5.6：同类 3 次或预算耗尽即停 |
| 8 | 预算三分与硬上限 | 12/24/48 个里程碑会放大预算漂移 | §5.7：60/30/10 + 单里程碑硬顶 |
| 9 | 外部副作用授权门 | 长任务最容易“顺手 push” | §5.8：默认断网 + R2 拒绝，出网需一次性 capability |
| 10 | 预注册 + 隐藏测试 + 第三方复跑 | 否则所有数字都能事后解释 | §7 预注册；§8 外部证明 |

## 3. 原始素材（不是二手整理）

| 素材 | 我们实际读到的 | 用于本方案的哪条设计 |
|---|---|---|
| DSH 源码 `dsh-compaction-basic/src/config.ts` | `DEFAULT_THRESHOLD_RATIO = 0.8`（:20）、`DEFAULT_RETAIN_RATIO = 0.16`（:23）、`headroomTokens ?? 65_536`（:75）；`resolveCompactSpec`（:153-217，公式在 :191-197）：`threshold=min(0.8W, W−R−H)`、`retain=0.16(W−R)` | §5.4 压缩触发与保留比例采用这组已上线公式（修正了“按 65,536 乘”的误读） |
| DSH `dsh-goal/src/types.ts:97` | `/** Process-local continuation eligibility; never persisted. */ readonly activation` | §5.2：目标状态必须自己落盘，不能依赖 activation |
| DSH `dsh-tool-goal/src/index.ts:39` | `blockedAfterConsecutiveRounds ... .default(3)` | §5.6 止损阈值 3（与生态默认一致） |
| DSH `dsh-jobs-local/src/index.ts:2-5` | “keeps every job … in memory” | §5.3：长任务不能把状态放在作业注册表 |
| DSH `dsh-session-persistence-jsonl/src/index.ts:944-947` | `truncateTornTail` + “recovered from a torn tail; incomplete tail bytes were discarded” | §5.3 尾部截断处理（真实实现，不是设想） |
| METR, *Clarifying limitations of time horizon*（2026-01-22） | Opus 4.5 的 50% 时间视野 **≈4h49m**，95%CI **1h49m–20h25m**；“time horizon is not the length of time AIs can work independently”；误差棒历史约 2× | §1 任务时长定义与 §9 R16：8h 已越过 50% 点 |
| METR RCT（arXiv:2507.09089） | 16 名资深开发者、246 个任务：允许 AI 后完成时间 **+19%**（开发者事前预测 −24%、事后自评 −20%） | §9：机制不必然提效，必须 A/B |
| NoLiMa（arXiv:2502.05167） | 32K 时 **11 个模型**跌破短上下文基线 50%；GPT-4o 99.3%→69.7% | §0/§5.4：长上下文不等于可回忆 |
| Agentless（arXiv:2407.01489） | SWE-bench Lite **32.00%（96 修复）、$0.70**，优于当时的开源 agent | §5 最小实现：复杂脚手架不是必要条件 |
| Anthropic, *Effective context engineering*（2025-09-29） | “attention budget”、上下文是有限资源、边际收益递减；CLAUDE.md 前置 + glob/grep 即时检索的混合策略 | §5.4 分层：常驻只放目标/约束，代码即时取 |
| Terminal-Bench 2.0 / harbor（README） | `harbor run -d terminal-bench@2.0` 可在容器内跑长任务评测 | §7.3/§8：外部评测入口 |
| 本仓库 evidence/11 | 60,845 行索引 5.32–5.71s、峰值 **1,016MB**、库 **8.2–8.6×** 源码字节；进程内 p95 0.006–0.043ms；cap 4K 时 12 题读入 48,000 字符 | §5.4 检索预算；§5.7 索引/内存预算 |
| 本仓库 evidence/10 §10.3 | 盲跑 A′ 106,079 vs B′ 74,176 字符 = **−30.1%**，配对几何均值 0.766、CI [0.437,1.410]，调用次数未降 | §5.4：省 token 靠单次输出更小，不靠少调用 |

## 4. 失败模式 → 机制映射

| # | 失败模式 | 可观测信号 | 机制 | 验证方式 |
|---|---|---|---|---|
| F1 | 上下文腐烂/压缩丢目标 | 里程碑重复劳动、目标漂移 | M4 分层 + 每轮注入块 | 20 事实召回 ≥95% |
| F2 | 崩溃丢状态 | 重启后重复执行、diff 不一致 | M2 事件日志 + 检查点 | kill -9 ×10 |
| F3 | 重放重复副作用 | 重复 commit/push | M3 幂等（step_id+hash） | 重放后 diff 一致率 100% |
| F4 | 假进展（自评通过） | 验收器退出码 0 但测试没跑 | M5 验收器子进程 | 门禁必须给 exit code 与日志 hash |
| F5 | 同类失败重试黑洞 | token 曲线陡增、同错误重复 | M7 止损 | 同类 3 次即停 |
| F6 | 预算失控 | 单里程碑超时/超 token | M6 预算账本 | 硬顶触发即停 |
| F7 | 外部副作用越界 | 未授权 push/PR | M8 授权门 | 默认 deny + 单测 |
| F8 | 续跑靠猜 | 状态不一致仍继续 | M9 resume 校验 | 三种不一致必须拒绝 |

## 5. 机制规格（最小实现）

### 5.1 任务契约 `task.md`

```yaml
goal: 修复 issue #123 的并发写丢失
constraints: [不改公共 API, 不新增依赖]
milestones:
  - id: m1
    intent: 复现并定位
    accept: ["pnpm test -- filter", "node scripts/repro.mjs"]   # 必须 exit 0
    budget: { tokens: 180000, minutes: 40 }
```

规则：① 每个里程碑必须有 `accept`（可执行命令，不接受自然语言）；② 无 `accept` 的里程碑在解析期直接报错；③ 里程碑数 3–5 起步，随任务时长线性扩展到 12/24/48。

### 5.2 磁盘布局（状态只在磁盘）

```text
.run/<run-id>/
  lock            # flock：同名 run 只允许一个 writer；进程死即释放
  state.json      # 目标/约束/里程碑状态/预算余额/当前 ref/epoch；tmp+rename 原子替换
  events.jsonl    # 只追加、每条 fdatasync：{seq, ts, step_id, kind, input_hash, output_hash, env_hash, side_effects, failure_class}
  notes/STATE.md  # ≤2KB：人工可读笔记（可选，不承担保真职责）
  artifacts/      # 验收输出、测试报告（按 seq 命名）
```

- **真相源是 `state.json` + `events.jsonl`，不是 git**。shadow ref 只存代码快照；`artifacts/` 与 `.run/` 不入 git。
- commit 不碰 HEAD / 用户暂存区 / index，也不跑 hook：`GIT_INDEX_FILE=<tmp>` → `git read-tree` + `git add -A -- . ':(exclude).run' ':(exclude).modou' ':(exclude).codegraph' ':(exclude)node_modules'` → `git write-tree` → `git commit-tree`（固定 author/committer/date，message 尾 `Modou-Step:<run>/<seq>`）→ `git update-ref refs/modou/<run>/<seq>`。
- 快照过滤：单文件 >8MB 或命中密钥模式（`*.pem`、`.env*`、`id_*`）→ 记 `snapshot_skipped` 并跳过，不阻断执行。
- `.run/`、`.codegraph/`、`.modou/` 与 `refs/modou/*` 由 harness 独占（04 章租约）；不改用户 HEAD、不产生被跟踪的新文件。

### 5.3 事件、幂等与尾部截断

- 每步执行前写 `intent` 事件，执行后写 `result` 事件；两者同 `step_id`。
- 跳过必须**双 hash 同时命中**：`input_hash`（目标文件 + 命令 + 契约片段）与 `env_hash`（lockfile sha256、node/python/工具版本、git HEAD、`git status --porcelain`、生成目录存在性、env 白名单值）。任一不同 → 不跳过，记 `invalidated_by` 后重跑。
  - 只看“改动文件集合”会在最需要它的场景误判：`npm ci`/构建产物落在 gitignored 目录、Node 20→22 而 lockfile 未变，集合都可能不变。
- `output_hash` = 改动文件集合的 hash（含未跟踪文件；排除 `.run/ .codegraph/ node_modules`）；它只用于比对结果，不单独作为跳过依据。
- 副作用步骤必须**可重放等价**：固定 author/committer/date，message 尾 `Modou-Step:<run>/<step>`。`resume` 先按 trailer 探测：命中 → 补写 `result`，不重复提交；未命中 → 才执行。
- 进程被杀导致最后一行截断：**丢弃最后不完整行并告警**，与 DSH jsonl 的 `truncateTornTail` 行为一致（真实实现，非自创）。写失败（ENOSPC/EIO）不得当作 torn tail 截掉：直接 exit 5 并保留原文件。
- 任何 `side_effects` 非空（commit/push）的步骤，重放前必须校验 ref 指向预期 commit，否则拒绝。

### 5.4 上下文分层与压缩

| 层 | 内容 | 预算 | 来源 |
|---|---|---|---|
| 热 | 当前 diff、失败测试输出、最近 3 条事件 | 不定，随时可丢 | 运行时 |
| 温 | 每轮派生注入块：目标/约束/当前里程碑 accept/未决 | ≤300 token/轮 | 从 `state.json` 派生，经 system prompt context 注入（不落盘） |
| 冷 | 代码与历史，经图检索按需取 | 单次 query ≤2,000 / node ≤1,500 / explore ≤4,000 字符 | 03 §6.1:98-101（前两项）；03 §6.1 + evidence/11 §4:50（explore 4,000） |
| 触发 | `threshold = min(0.8×W, W−R−H)` | W=模型上下文窗口、R=输出预留、H=headroom | DSH `config.ts:20/23/75`、`resolveCompactSpec()`（:153-217） |
| 保留 | `retain = 0.16×(W−R)` | DSH 默认保留近期消息；目标/约束**由注入块兜底**，不押注压缩器保留什么 | 同上（保留按 messageBudget 计，**不是**按 max 计） |
| 示例 | W=128,000、R=8,000、H=65,536 → threshold **54,464**、retain **19,200** | 65,536 的默认 headroom 在 128K 窗口下是紧约束 | 同上，算术验算 |

注意：`headroomTokens` 默认 65,536，且同时充当 `maxTokens` 的默认值；它**不是**上下文窗口。不能按“0.8×65,536=52,429”算阈值——那样会把触发点算低；正确做法是乘 `contextWindow`，再与 `W−R−H` 取小。

不做“全量摘要重写”：只压缩工具输出与旧轮次，目标与约束原文常驻（否则 F1 必然发生）。
注入块每轮重建、不写盘，因此不进 token 账本的“历史”部分，也不破坏 06 章要求的稳定前缀（放在保留历史之后，属于每轮可变的 context 段）。STATE.md 降级为人工笔记，不再是保真手段。
冷层另设 run 级总预算（实现 03 §6.2 R5 的“每任务有图检索总预算”）：契约字段 `retrieval_budget_chars` 必填；默认值等 M6 第 1 周用阶段 1 实测中位数 ×2 回填，**在此之前不预填假数字**。压缩后的重检索豁免一次/里程碑，不计入 anti-pattern。

### 5.5 验收器（唯一的“通过”来源）

- 子进程执行 `accept` 命令，`timeout` 与预算一致；**exit code 是必要不充分条件**，不认模型自评。
- ① **快照隔离**：在临时 worktree 里跑，测试文件与 `scripts/` 还原到 run 起点 commit；run 期间被改过的测试文件 → 直接 fail 并记 `gate_tampered`（agent 可写测试是 F4 的根因）。accept 脚本本身由契约作者提供并只读挂载，不允许 agent 改写。
- ② **用例计数**：解析 reporter summary（vitest/jest/pytest/go test），用例数 ≥ 基线且 0 skip / 0 todo；解析不到计数 → fail。`--passWithNoTests`、空测试集、`exit 0` 的假测试一律不算通过。
- ③ **干净环境**：`env -i` + 白名单（PATH/HOME/CI=false），禁 `SKIP`/`CI`/`NODE_ENV` 逃逸。
- 记录：命令、耗时、exit code、stdout/stderr 前 4KB、artifact hash、解析到的用例数。
- 同一条 `accept` 命令在里程碑内重复执行结果不一致 → 判为 flaky，写入 `failure_class=flaky` 并止损（不许重试掩盖）。

### 5.6 失败分类与止损

- `failure_class = hash(阶段, 错误类型, 归一化 stderr 前 200 字符)`（去数字/路径/时间）。
- 同一 class 连续 **3** 次（DSH 默认值）或单里程碑预算耗尽 → `stop`：写 `STATE.md`（含“已证伪假设”与“下一步建议”），进程退出码 3。
- 不同 class 允许继续；但同类总次数 >5 → 也停（长任务里“换着花样错”同样是信号）。

### 5.7 预算

- 四档硬顶：token、墙钟、外部调用次数、磁盘（`.run` 默认 5GB；写前检查余量，ENOSPC 前主动 stop）。任一触发即停。
- 墙钟同时记 wall clock 与单调钟；两者差 >60s（NTP 回拨/休眠）→ 记 `clock_skew` 事件，里程碑计时以单调钟为准。
- 总预算按 **60/30/10** 分配到“主路径 / 修复与重试 / 收尾（测试、文档、diff 整理）”；单里程碑不得超过其配额。
- 账本每步 append 一条 `usage` 事件；`modou run status` 打印剩余额度。

### 5.8 授权门

| 风险级 | 操作 | 默认 |
|---|---|---|
| R0 | 读文件、检索、跑测试（无网络） | 允许 |
| R1 | 工作区写、本地 commit、本地分支 | 允许（受 04 章写作用域约束） |
| R2 | push、开 PR、写 issue、装包、改 CI 配置 | **拒绝**，需 `--approve net:<host>` 或交互确认 |
| R3 | 删除远端分支、force push、改仓库设置 | 永不自动，必须人工 |

判定按**能力**不按二进制名：`git`/`npm`/`node`/`python` 都能出网，按名字做白名单（02:231 的现有口径）挡不住 `git push`、`gh pr create`、`npm run <script>`、`node -e`。

- 所有工具子进程默认 `bwrap --unshare-net`（02 章已有 bwrap 前提）→ 只能做 R0/R1。
- 出网必须在单独的 `--approve net:<host>` 子进程里执行：approval 层签发一次性 capability（run/step/host 三元组），子进程结束即失效。
- 路径拒绝表（`.github/workflows/**`、`.env*`、`.git/config`、`**/secrets/**`）由 edit/write 工具在执行前检查 → R2。
- argv 解析只用于 UX 提示（提前告诉用户“这条要授权”），不作为安全边界。

实现复用 DSH 的 approval policy 语义（`ask | never`，`dsh-user-approval/src/index.ts:171`）：交互式默认 `ask`（R0/R1 不弹窗），无人值守/CI 默认 `never` 且只允许 R0/R1；无论哪种，R2 都需一次性 capability，不靠弹窗放行。

### 5.9 `resume`

```text
modou run resume --run-id <id>
  0. flock(.run/<id>/lock)；拿不到 → 直接报“另一个进程在跑”，不做并发写
  1. 读 state.json + events.jsonl；校验 seq 连续；ENOSPC 半行不截断（exit 5）
  2. 校验 shadow ref 与 state.current_ref 一致；不一致 → 拒绝并打印 diff 摘要
  3. epoch = 旧 epoch+1 写回 state 并记 epoch 事件；旧 epoch 的写入一律拒绝（04 章租约）
  4. 重放：双 hash 命中且 trailer 命中 → 跳过；只见到 intent → 重跑；副作用步按 trailer 补 result
  5. 继续前重建注入块并重算预算余额
```
拒绝场景：lock 被占、ref 不一致、`state.json` 缺失、events `seq` 不连续、clock_skew 未确认——都**不猜**，直接失败并留下诊断包。

## 6. 最小实现预算（600 行 + 350 行测试）

| 模块 | 行数 | 内容 | 复用 |
|---|---|---|---|
| `longrun/contract.ts` | 85 | 解析 task.md、校验 accept 必填、里程碑数上限、起点快照 commit | 无（YAML 用已有解析器或 40 行子集） |
| `longrun/journal.ts` | 90 | events 追加、fdatasync、torn-tail 截断、seq 校验 | 参考 DSH jsonl 实现 |
| `longrun/checkpoint.ts` | 70 | temp index / commit-tree / update-ref、排除表、`env_hash` | 现有 git 工具 |
| `longrun/replay.ts` | 80 | 双 hash 跳过、trailer 探测、ref 校验、拒绝路径 | journal |
| `longrun/gate.ts` | 75 | 临时 worktree、用例计数解析、env 白名单、artifact 记录 | 现有 shell 工具 |
| `longrun/stop.ts` | 50 | 失败分类、同类计数、止损写 STATE | 无 |
| `longrun/budget.ts` | 55 | 四档硬顶、60/30/10、clock skew、usage 事件 | token 账本（06 章） |
| `longrun/approval.ts` | 55 | 能力判定（net/path）、R0–R3、一次性 capability | approval 语义 |
| `longrun/resume.ts` | 40 | lock/epoch、串联 0–5 步、注入块重建 | 以上模块 |
| 合计 | **600** | 520 骨架 + 80 行加固（env_hash、trailer、快照 worktree、锁/fsync、net capability） | |

不做的事（明确写出来，防止范围蔓延）：不做分布式调度、不做自动 PR 机器人、不做“里程碑自动生成器”（先手写契约）、不做 UI。

## 7. 验证方案（预注册，可判错）

### 7.1 阶段 0：机制级（无 LLM，确定性，1 周内可完成）

| 测试 | 方法 | 判定 |
|---|---|---|
| 崩溃恢复 | 对同一 run 注入 `kill -9` 10 次（不同步点），每次 resume | 10/10 恢复；`git diff` 与无崩溃基线**逐字节一致**；重复副作用 0 |
| 尾部截断 | 人为截断 `events.jsonl` 最后一行 | resume 成功且不重复执行已完成 step |
| 幂等重放 | 重放全部 events | `state.json` 与 `git` 一致率 100% |
| 压缩召回 | 注入 20 条关键事实（目标/约束/接口/坑），压缩后测验 | 召回 ≥95%（≥19/20） |
| 止损 | 构造同类失败 3 次 | 退出码 3，STATE.md 含失败签名 |
| 授权门 | 模拟 push / `node -e` 出网 | 默认拒绝（`--unshare-net` 下连接失败）；`--approve net:<host>` 后才可达 |
| 验收器假绿 | 空测试集、`--passWithNoTests`、run 中改测试、accept 脚本 `exit 0` | 四种都判 fail；日志含 `gate_tampered` 或“用例数 < 基线” |
| 影子 ref 隔离 | 48 次检查点后检查用户仓库 | HEAD/暂存区/index/hook 副作用为零；`.run/`、`.codegraph/` 未入快照；重复 resume 不产生第二个 commit |

这些测试不需要模型，失败即代码错，**不允许用“模型不稳定”解释**。

### 7.2 阶段 1：配对试点（30–60min 任务，连续指标）

- 臂：A = 现有 kernel；B = kernel + longrun。同题同快照配对。
- 主指标：每任务读入 token（连续）；n≥57 对可检 1.5×（evidence/11 §6）。
- 成功率只作方向（12 题无判定力，见 evidence/12 §2）。
- 目的：确认机制不引入回归（token、墙钟、成功率三项都不劣化）。

### 7.3 阶段 2：8h 任务集（预注册，未跑）

- 臂：A/B 同上；主指标 = 里程碑全通过率（二元）。
- **p0 不是已知量**：先用阶段 1 的 20 次失败样本估 p0（失败率=1−p0），再查下表定 n（Δ=10pp、α=.05 双侧、功效 .80，非配对）：

| p0 | .20 | .30 | .35 | .50 |
|---|---|---|---|---|
| n/臂 | 291 | 354 | 373 | 385 |

- 若用配对 McNemar，p01=0.10/p10=0.20 → **249 对**（精确检验）。初稿 230/150/380 来自漏掉方差项的简化设计式，不是蒙特卡洛结论，详见 evidence/12 §2。
- 判定：Δ 的 95%CI 下界 >0 才进入下一轮；上界 <10pp 且点估计 ≤0 → 判“机制无效”。另在 n=97 设一次 futility look：对照臂实测通过率 >90% 或 <5% 即停（天花板/地板效应，样本量再大也判不出）。
- 成本量级：单里程碑 180k token × 12 里程碑 = **2.16M token/run**；291/臂 × 2 = 582 run ≈ **12.6 亿 token**、约 4,656 run-hours（06 章上限 3 并行 ≈ 65 天）。**排不进 M6 的 3 周**：阶段 2 作为 M6 之后的独立实验，用独立预算与排期，不在 M6 内承诺。

### 7.4 判错条件（写死）

1. 阶段 0 任一测试失败 → 方案不成立（先修代码，不跑模型）。
2. 阶段 1 读入 token 的配对几何均值 >1.10（即变差 >10%）→ 机制有回归，回退。
3. 阶段 2 Δ 的 95%CI 下界 ≤0，或上界 <10pp 且点估计 ≤0 → 判定无效，不推广。
4. 阶段 2 的 n=97 futility look 触发（对照臂 >90% 或 <5%）→ 停止，不用“再跑跑看”解释。

### 7.5 最容易自欺的 5 个地方

| 自欺 | 识别方法 |
|---|---|
| 用合成任务当真实任务 | 任务来源审计：真实已合并 PR 占比 ≥50%，单列 messy 子集 |
| oracle 泄漏（测试/答案在上下文里） | 隐藏测试 + transcript grep `accept` 关键字 + 删除测试后重跑消融 |
| 只测短任务 | 必须给出 success–时长曲线（30min/2h/8h 三档），缺 8h 格即无效 |
| 天花板效应 | 对照臂通过率 >90% 的格子无效；改用更难子集或 80% 视野 |
| 用 token 节省冒充成功率提升 | 成功率是 gate，token 只是次要指标；成功率不显著即判错 |
| 验收器其实是 agent 自己写的 | 跑“删测试/加 skip/空测试集”三种消融，必须全 fail；accept 脚本来自只读快照 |

## 8. 除了我们，谁能证明结果正确

| 证明源 | 证明什么 | 证明力 |
|---|---|---|
| 公开榜单（Terminal-Bench 2.0 / SWE-bench 官方 harness） | 与外部同台可比 | 中：绝对值受 scaffold 影响，排名可参考 |
| 第三方复跑（具名独立执行者、另一 provider） | 结果不依赖我们的上下文 | 强：本项目已在 12 题上验证可行（evidence/10 §10.3） |
| 预注册 + 分析脚本入库 | 防 p-hacking、防事后改判据 | 强（流程层） |
| CI + 签名日志 + 容器 digest | 结果可复现、被测物锁定 | 中强：证明“跑的是这个”，不证明“结论对” |
| hash 冻结（git tag + sha256 / Zenodo DOI） | 发布物不可篡改 | 强（供应链层） |
| 红队/同行评审 | 找出未考虑的失败模式 | 中 |

本方案自身可被否证的最小证据包：`state.json` + `events.jsonl` + `artifacts/` + CI 日志 + 预注册文件（判定阈值在跑之前写死）。

## 9. 风险

| # | 风险 | 量化依据 | 缓解 |
|---|---|---|---|
| R16 | 模型上限决定长任务成功率，机制边际效应可能 <10pp | METR：Opus 4.5 50% 视野 4h49m（8h 已越过）；METR RCT：AI 组反而 +19% 完成时间 | 阶段 2 的判错阈值就是为此设的；不达标就停 |
| R17 | 授权门被 shell 绕过（`git push` 在 shell 里） | 01 章单进程约束；02:231 的二进制白名单挡不住 `git push`/`node -e` | 能力判定：`bwrap --unshare-net` 默认断网，出网需一次性 capability（§5.8）；argv 解析只作 UX |
| R18 | 仓库被外部改动导致 ref 不一致 | 无 | resume 拒绝并诊断；不自动 merge |
| R19 | 里程碑切分不当 → 假进展 | 无 | 每个里程碑必须有可执行 accept；无测试的任务单列“无门禁”风险 |
| R20 | 成本失控 | evidence/11 §6：二元判定需数百次运行；阶段 2 约 12.6 亿 token | 硬顶 + 60/30/10 + 阶段门；阶段 2 独立排期，不进 M6 |
| R21 | 影子 ref 污染用户仓库或重复 commit | 48 次快照 × 每步 git；`git add -A` 会带入 `.run/`（日志可能含 token）与 41–43MB 索引库（evidence/11 §1） | temp index + `commit-tree` + 路径排除 + 确定性 commit/trailer 探测（§5.2/§5.3） |
| R22 | 验收器假绿（自写测试/0 用例/flaky） | 空测试集与 `--passWithNoTests` 都 exit 0；agent 可写测试 | 快照 worktree + 用例计数 + `env -i`（§5.5）；阶段 0 四种消融必须全 fail |
| R23 | 阶段 2 判据依赖 p0，功效可能不足 | p0=.50 时 291/臂功效仅 68%；p0=.35 时 70%；MDE 11.6pp>10pp | p0 灵敏度表 + n=97 futility look（§7.3） |

## 10. 未验证与开放问题（诚实清单）

1. **8h 任务实测 0 次**：所有样本量是计算值，不是观测值。
2. 压缩召回 ≥95% 只是验收标准，尚未建 20 事实集。
3. 里程碑 `accept` 覆盖率：无测试的仓库（脚本/文档类）如何验收未定。
4. 授权门的能力级拦截（bwrap `--unshare-net` + 一次性 capability）未做原型（R17）；`--unshare-net` 与单进程不 fork 的兼容性未测。
5. 跨仓库泛化未测（现有证据全部来自 1 个仓库、n=12）。
6. 长任务下的子代理是否必要未验证：Agentless 的 32.00%/$0.70 说明复杂脚手架不是必要条件，本方案默认单 agent。
7. 压缩注入块（≤300 token）的信息量未验证：未建 12/24/48 里程碑下的目标漂移实验，F1 目前只有设计论证。
8. 阶段 2 的 p0 未知、预算与排期未定：12.6 亿 token 是量级估算，M6 内不跑；需 p0 估计与独立预算批准。

## 11. 与既有文档的接口

- 02 章：新增 `longrun` 模块（**600 行**，独立于 7,700 行基线）；`cli` 增加 `modou run start|status|resume` 三个子命令。
- 03 章：检索面 8 个工具是冷层唯一入口；explore 硬顶 4,000 字符（evidence/11 §4）；run 级检索总预算见 §5.4。
- 04 章：`.run/**` 与 `refs/modou/*` 由 harness 独占，resume 单调递增 epoch；旧 epoch 写入拒绝并告警（§5.9）。
- 06 章：索引/内存预算沿用（10 万行 ≤15s、峰值 ≤1.5GB）；启动路径改为从 checkpoint seq 之后增量读 journal，`modou run status` 首屏 ≤1.2s 目标不变。
- 07 章：预注册与隐藏测试口径沿用；长任务实验登记为 E-L1（阶段 1）/ E-L2（阶段 2）。
- 08 章：M6（3 周）。
- 09 章：R16–R23。
