# 37 里程碑执行器：让 LongRun 真的能跑任务

> 状态：**已实现并端到端验证**（2026-12-01）。
> 复跑：`modou run long <task.json>`、`node --test test/executor.test.ts`

## 1. 为什么必须先做这个

准备跑阶段 1（配对试点）时，开跑前的第一项检查就卡住了：

```
$ grep -c "streamMessage\|Session" src/longrun.ts
0
```

**LongRun 完全不调模型。** 它只做三件事：判授权门 → 跑验收命令 → 判退出码。

而设计 §7.2 写的是：

> 臂：A = 现有 kernel；B = kernel + longrun。同题同快照配对。

如果 B 臂的 longrun 不驱动 agent，那 B 臂根本没有「跑任务」这一步——配对不成立。
跑出来的数据会是「空臂 vs 有臂」，结论必然荒谬。

**所以阶段 1 的阻塞不是成本，是实验对象不存在。** 这比样本量问题优先级高得多。

## 2. 缺的是什么：`intent`

读设计 §5.1 才看清里程碑契约长这样：

```yaml
milestones:
  - id: m1
    intent: 复现并定位          # ← 这一步要做什么
    accept: ["pnpm test -- filter", "node scripts/repro.mjs"]
    budget: { tokens: 180000, minutes: 40 }
```

而当时的 `RunState.milestones` 只有 `{id, accept, status}`——**没有 `intent`**。

没有 `intent`，执行器不知道要干什么。这是一个真实的数据模型缺口，
不是"忘了接线"。

## 3. 实现

### 3.1 数据模型

```ts
// journal.ts：RunState.milestones
{ id: string; intent?: string; accept: string[]; status; budget? }

// longrun.ts：LongRunOptions.milestones 同步
```

`intent` 可选，为了兼容旧 run 的 `state.json`（没有时读出来是 undefined）。

### 3.2 执行器作为可选注入

```ts
export type MilestoneExecutor = (args: {
  stepId: string; intent: string; accept: string[]; goal: string;
}) => Promise<{ ok: boolean; summary?: string; error?: string; tokens?: number }>;
```

**不给 `executor` 时退化为纯验收**——这是 36 章之前的行为，也是合法用法
（人工改完代码只想验一下）。不强迫所有调用方都接模型。

### 3.3 `step()` 里的三个顺序决策

```
缓存命中？ → 是，直接返回（不花 token 重跑）
   ↓ 否
执行器存在且里程碑有 intent？ → 执行
   ↓ 成功
授权门检查 → 验收（runGate）
```

每个决策都有理由：

| 决策 | 理由 | 反例后果 |
|---|---|---|
| 执行放在缓存判断之后 | 缓存的步骤不该重复花 token | 重放 10 次就烧 10 倍 token |
| 没 intent 时**直接失败** | 不能"跳过执行直接验收" | 调用方会以为 agent 跑过了，实际什么都没做 |
| 执行失败**不跑验收** | 代码都没改对，验收结果是噪声 | "执行失败"被伪装成"测试失败"，归因完全错 |

第三条尤其重要。实测验证过：把失败分支改成继续跑验收，
`执行器: 执行失败时不跑验收` 那个测试立刻红。

### 3.4 执行器工厂

```ts
// orchestrate.ts
export function makeMilestoneExecutor(cfg, ctx, events?): MilestoneExecutor
```

它把一个 intent 包装成 prompt 交给单 agent `Session`：

```
# 当前里程碑：m1
## 总目标
<goal>
## 这一步要做什么
<intent>
## 完成标准（由外部验收器执行，你不需要自己跑）
- `node --test test/*.test.js`
只做这一步需要做的事。不要顺手改无关代码，不要提前做后面里程碑的工作。
```

**刻意不做的两件事**：

1. **不让组织层参与**——里程碑是串行的，并行是 M3 的事。混进来会让阶段 1 的
   A/B 配对多一个变量。
2. **执行器不跑验收**——验收只有一个来源（`runGate`）。执行器自己验会产生
   两个"通过"来源，正是 04 §7 G4 要防的。

## 4. 新增 CLI 入口：`modou run long <task.json>`

之前只有 `run <plan.json>`（组织层）和 `run resume <id>`（续跑），**没有"跑长任务"**。
这和 25 章查出的 `plan`/`run`/`resume` 有库无入口是同一类问题。

```
modou run long task.json

=== 里程碑 m1: src.js 的 add 返回了减法，改成加法
[file_read] [shell] [file_edit] [test] [shell] [finish]
→ 通过
完成 1/1 个里程碑
```

### 4.1 端到端实测

| 项 | 结果 |
|---|---|
| agent 工具调用 | 6 次（读→查→改→测→验→finish） |
| 代码变化 | `return a - b` → `return a + b` |
| 测试 | 0 pass → **1 pass** |
| 检查点 | `refs/modou/long-mx4skv93/0` 已建 |
| 用户 HEAD | **未移动**（`git log` 仍是 init） |
| 事件日志 | 含 `executor: <intent>`、`executor ok=true tokens=...` |

## 5. 过程中修掉的一个老 bug 复发

第一次跑 `run long` 报：

```
读取 plan 失败：EISDIR: illegal operation on a directory, read
```

原因：所有子命令都用 `process.argv.slice(3)` 取参数，但 **`-C /tmp/x` 占两个位置**，
于是 `slice(3)` 从 `/tmp/x` 开始，`positional[0]` 变成了路径而不是 `long`。

这**不是新 bug**——25 §5.1 记过同一个根因（当时表现为 `ENOENT: open 'run'`）。
当时的修法是"统一改成 slice(3)"，但那只是把偏移调对了一次，根因还在。

这次改成按名字定位：

```ts
function afterSubcommand(argv: string[], sub: string): string[] {
  const i = argv.indexOf(sub);
  return i >= 0 ? argv.slice(i + 1) : [];
}
```

并加了一条测试**直接锁住这个模式**：不只是"能不能跑"，而是断言 `run` 分发
没有再用 `slice(3)`。

## 6. 测试（7 + 2 例，均已验证能失败）

`test/executor.test.ts`：

| 用例 | 断言 |
|---|---|
| 有 intent 时被调用 | 执行器收到 `stepId/intent/goal/accept` 四个参数 |
| **没有 intent 时直接失败** | 连执行器都不该被调用 |
| **执行失败时不跑验收** | 错误信息必须是"执行失败"不是"测试失败" |
| 执行成功但代码没改对 | 验收判失败（不吃自述） |
| 不给 executor | 退化为纯验收 |
| 事件留痕 | `executor: <intent>`、`tokens=N` |
| 工厂真的 `new Session` | 不是空壳；且不自己跑验收 |

`test/cli-commands.test.ts` 新增 2 例：`--help` 列出 `run long`、
`run` 分发不用 `slice(3)`。

**已验证会 FAIL**：
- 把失败分支改成"继续跑验收" → 第三条测试红
- 把 `afterSubcommand` 改回 `slice(3)` → CLI 那条红

## 7. 这解开了什么，还没解开什么

### 解开

阶段 1 的 A/B 配对的**前提**成立了：现在 B 臂（kernel + longrun）真的会跑任务。

### 还没解开

阶段 1 还缺两样：

1. **任务集**：需要一批 30–60 分钟的真实任务。28 章用的是 3.7 分钟的任务，
   差一个量级。
2. **预算**：按 28 章实测（223 秒/任务、38k token/任务），n=57 对 ≈
   **7.1 小时 / 437 万 token**。

以及一个**设计层面的疑问**：`sdLog=1.087` 是从 12 个配对样本估的方差，
用它定 n=57，方差估计本身的不确定性没有传递到 n 上。这是二阶不确定性，
按最保守做法应该用方差上界再算一次。

## 8. 诚实的局限

1. **没有做预算控制。** `LongRunOptions.budget` 目前只是记录，执行器不会因为
   超预算而停。设计 §5.7 的"预算三分与硬上限"没实现。
2. **里程碑串行，没有并行。** 这是刻意的（见 §3.4），但也意味着 12 个里程碑
   的任务墙钟是线性的。
3. **执行器异常与执行失败的归类相同。** 现在都走 `failureClass(stepId, error)`，
   底层 bug 和模型没做对会在止损里混在一起。
4. **没测 `run long` 的 resume 路径。** `run resume` 目前只重放事件、不执行，
   而 `run long` 中途失败后如何续跑，还没有端到端验证。

## 9. 复跑

```bash
node --test test/executor.test.ts        # 7 例
node --test test/cli-commands.test.ts    # 9 例

# 真模型端到端（需要一个 git 仓库 + 一个失败的测试）
modou run long task.json
```

## 10. 除你我之外，谁能证明

| 证据源 | 证明什么 |
|---|---|
| `test/executor.test.ts` 的 7 例 | 接线存在且行为符合设计；已验证能失败 |
| `.run/<id>/events.jsonl` | `executor: <intent>` 与 token 消耗是落盘的，可事后核 |
| `refs/modou/<run>/<seq>` | 检查点由 git 保证，不靠自述 |
| 用户仓库的 `git log` | HEAD 未动是可独立核实的 |
