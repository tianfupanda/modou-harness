# 25 功能核对：声称 vs 可观测证据

> 状态：**已完成一轮系统核对**（2026-11-30）。起因见 §1。
> 这不是新功能，是"检查已声称的东西是否真的在跑"。

## 1. 为什么做这件事（比加新功能更有价值）

补 `store` 模块时发现：**`Session` 里的 `ContentLedger` 创建逻辑在早前文件系统损坏时静默丢失了。**

后果：去重（03 §7 的残余上下文治理）和 R2 反模式计数**一直在空转**，
而我在多轮汇报里都说过"已实现"。

这类丢失的特征：
- 不报错、不崩溃、测试照样绿（因为没有断言覆盖"实际运行路径"）
- 只是让功能静默失效

**同一轮里又发现第二例**：`ledgerStats()` 和 CLI 的 `ledger` 字段也丢了，
导致 `--json` 输出的 `ledger` 恒为 `null`——下游无法判断治理有没有生效。

所以先做核对，而不是继续加功能。

## 2. 核对方法（可复用）

对每条设计声称，定义一个**可观测手段**，然后跑真实路径看痕迹：

| 手段类型 | 例子 |
|---|---|
| `--json` 输出字段 | `ledger.antiPatterns`、`verify.ok` |
| 落库表内容 | `.modou/modou.db` 的 `coverage_gaps` |
| stderr 日志 | `skill: 发现 N 个` |
| 抛出的错误码 | `OUT_OF_SCOPE`、`SAME_FAILURE_STREAK` |
| 文件存在性 | `STATE.md`、`.modou/runs/*.json` |

**关键：条件不满足时的"空值"不是缺陷。** 核对时踩到两次误判：

1. `evidence.verify` 为 `null` → 因为那次运行没加 `--verify`，本就该是 undefined
2. `skill: 发现` 无输出 → 因为测试目录下没有 `.modou/skills`

差一点把"我的核对方法错了"误报成"功能丢了"。**先确认条件，再判定缺陷。**

## 3. 核对结果

| # | 声称 | 可观测证据 | 结论 |
|---|---|---|---|
| 1 | R1 Read 等价（`n\tline`） | `1\texport function add...` | ✅ |
| 2 | R2 禁止 grep 复核计数 | `antiPatterns: {grep_after_graph: 1}` | ✅ |
| 3 | R4 coverage 真实信号 | `190 unresolved / 59 dynamicHops` 落库 | ✅ |
| 4 | R5 预算硬顶 | `CAPS = {explore:4000, query:2000, node:1500, trace:4000, impact:6000, read:8000, search:4000}` | ✅ |
| 5 | R6 新鲜度 | `freshness: fresh` | ✅ |
| 6 | 内容寻址去重 | `sentFragments: 1`；孤立测试 400→66 字符 | ✅ 逻辑与接线都对 |
| 7 | coverage_gap 落库 | `coverage_gaps` 表有行，重开后仍在 | ✅ |
| 8 | 证据包含 verify | `{ok:true, reason:"1 个用例通过", baseline_source:"git"}` | ✅ |
| 9 | skill 装载 | `skill: 发现 1 个，骨架 29 token，正文 0 个` | ✅ |
| 10 | 组织写域守卫 | `OUT_OF_SCOPE: 越界写入 src/bad.ts` | ✅ |
| 11 | 止损（同类 3 次） | `SAME_FAILURE_STREAK` + `STATE.md` 已写 | ✅ |

**11/11 项确认在真实路径上生效**（其中 2 项先修复了静默丢失）。

## 4. 本轮修复的 3 处静默丢失

| 位置 | 丢失了什么 | 影响 |
|---|---|---|
| `session.ts` | `ContentLedger` 创建 | 去重 + R2 计数完全空转 |
| `session.ts` | `ledgerStats()` 方法 | 无出口可查 |
| `cli.ts` | `--json` 的 `ledger` 字段 | 下游读到 `null`，无法判断生效与否 |

## 5. 为什么这些丢失能存活这么久

**测试没有覆盖"实际运行路径"。** 单测里直接 `new ContentLedger()` 测去重逻辑，
全部通过；但 Session 根本不创建 ledger，所以生产路径是空的。

**改进方向（未做）**：给"接线"加断言——不是测组件行为，而是测
"CLI 跑完一次任务后，`--json` 的 ledger 字段非 null 且含预期键"。
这类断言才抓得住接线丢失。

现有 `test/store.test.ts` 的「接线: 越线才落库」是一个雏形，
但只覆盖 store 一侧，没覆盖 Session→CLI 全链路。

## 5.1 第二轮核对：三个功能"有库无入口"

按同样方法核对组织并行 / Lead 规划 / 长任务重放，发现的不是"痕迹缺失"，
而是更根本的问题：**这三个功能都没有 CLI 入口。**

```
grep -n "runOrg|planTasks|LongRun" src/cli.ts   → 全部无命中
```

它们只在测试和评测脚本里被调用。**对用户来说这三个功能不存在**，
而文档写着"已实现"——"已实现"指的是"代码存在且单测通过"，不是"能用"。

02 §13 与 12 §11 要求的是 `modou run` / `modou plan` / `modou run resume`。

### 补的入口（端到端验证，不只是加函数）

| 命令 | 端到端结果 |
|---|---|
| `modou plan "<goal>"` | 真模型产出合法任务卡；验收命令里的 `cd /abs/path` 被剥离 |
| `modou run <plan.json>` | 两任务各走 implementer+verifier，`verify: true`；代码独立复核修对、测试 2/2 |
| `modou run resume <id>` | 重放 1 个已完成步骤，不重复执行 |

### 过程中修的 3 个真 bug

1. **验收命令带绝对路径 `cd`**：模型会把 `cd /tmp/p1 && npm test` 写进 acceptance，
   换个目录/机器必然失败。已改为在提示词里说明"命令在仓库根执行"，
   并在后处理里剥掉 `cd <abs> &&` 前缀。
2. **`-C <dir>` 的值被当成位置参数**：`modou run -C /tmp/p2 plan.json` 报
   `EISDIR: illegal operation on a directory`。已改为跳过带值选项。
3. **`process.argv.slice(2)` 起点错误**：切片后第一个元素是子命令名（`run`），
   被当成 plan 路径 → `ENOENT: open 'run'`。统一改为 `slice(3)`。

### 新增 test/cli-commands.test.ts（7 例）

只测"用户能不能用"：`--help` 是否列出命令、缺参数是否退出码 2、
位置参数解析是否跳过 `-C` 的值、源码里是否真的接入了 cmd 分发。

**已验证能抓住"加函数不接线"**：删掉 `case 'run'` 后 4 个用例立刻红。

## 5.2 一类反复出现的故障：内容静默倒退

同一个现象在本次会话里出现了**三次**：

| # | 丢失内容 | 怎么发现的 |
|---|---|---|
| 1 | `Session` 的 `ContentLedger` 创建 | 补 store 时读到 `ctx.ledger` 是 undefined |
| 2 | `ledgerStats()` 方法 | 跑 `--json` 发现 `ledger` 恒 null |
| 3 | `m1-real-eval` 的 7 个已验证任务卡（退回成 2 个无覆盖旧任务） | 加 `--rounds` 后跑一次，发现全部 skip |

**共同点：都不报错、语法合法、单测也能过。** 只在跑真实路径时才暴露。

### 防御（按可靠性排序）

| 层次 | 手段 | 覆盖 #1 | #2 | #3 |
|---|---|:--:|:--:|:--:|
| 单测 | `test/wiring.test.ts` / `test/cli-commands.test.ts` | ✅ | ✅ | — |
| lint | `lint-harness.mjs` 的清单一致性规则 | — | — | ✅ |
| 人工 | 跑真实路径核对（25 §2） | ✅ | ✅ | ✅ |

新增的 lint 规则（第 13 条）：**`m1-real-eval` 的任务集必须与 `research/evidence/22-mutants.json` 一致**，
且数量 ≥7。已验证会 FAIL：把任一任务 id 换成未验证的旧 id 立刻报错。

### 为什么这类故障特别危险

它让"已修复"变成一次性的。代码看起来对、测试绿、文档写着已完成，
但实际运行路径是空的。**只有"跑一次真实路径"能发现**——这也是 25 §2 那套核对方法
比单测更有效的原因。

## 6. 局限

1. **只核对了 11 项**。docs 里还有更多声称（组织并行、Lead 规划、skill 预算、长任务幂等），
   其中组织相关的靠单测覆盖，但**没有端到端痕迹核对**。
2. **核对是手工的**，没有固化成脚本。若要防复发，应做成 `npm run audit`
   （每项一个可执行断言），但那需要先定义"什么算痕迹"，容易变成形式主义。
3. **条件判断容易出错**（§2 的两个误判）。核对者必须先确认前置条件。

## 7. 复跑方法

```bash
# R2 / 去重
node src/cli.ts -C <repo> -p "先用 modou_query 查 X，再用 modou_search 搜一遍" --json
#   → 看 results[0].ledger.antiPatterns

# coverage_gap 落库
node src/cli.ts -C <repo> -p "查一个未解析引用很多的符号" --json
node -e "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync('.modou/modou.db').prepare('SELECT * FROM coverage_gaps').all())"

# 写域守卫（单测）
node --test test/unit.test.ts   # 组织守卫: 写域外的 file_edit 被拒

# 止损
node --test test/longrun.test.ts  # 同类失败连续 3 次触发止损
```