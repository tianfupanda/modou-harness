# 45 跨进程续跑：`run resume` 之前根本不续跑

> 状态：**已实现并端到端验证**（2026-12-03）。
> 复跑：`node --test test/longrun.test.ts`、`/tmp/resume-e2e.mjs` 的等价场景
> 代码：`src/longrun.ts` 的 `continueRemaining()`、`src/cli.ts` 的 `--continue`

## 1. 发现：`run resume` 什么都不做

准备「用续跑能力衡量 longrun」时，第一件事是读现有的 `run resume` 实现：

```ts
const { run, replayed } = LongRun.resume(cwd, runId);
process.stdout.write(`已续跑 run ${runId}：重放 ${replayed} 个已完成步骤（不重复执行）\n`);
run.finish();          // ← 直接退出
return 0;
```

**它只重放事件，然后 `finish()`。一个里程碑都不执行。**

同时 `step()` 也从不更新 `state.milestones[].status`——`state.json` 里所有里程碑
永远是 `pending`（`grep writeStateAtomic src/longrun.ts` 只有 resume 那一处）。

后果：**longrun 的核心价值（跨天续跑）从来没被实现过**，
而 39–44 章的所有实验都在用「任务完成率」衡量一个不存在的功能。

这也解释了为什么那些实验全都是零效应——不是机制无效，是**被测的东西没接通**。

## 2. 改了什么（约 70 行）

### 2.1 `step()` 写回 status

```ts
this.done.set(stepId, { inputHash, envHash: eHash });
this.markMilestone(stepId, 'done');    // ← 新增
```

`markMilestone()` 原子写回 `state.json`。两条规则：

- **`failed` 不复活**：已经是 failed 的里程碑不会被改回 done（与 `TaskGraph.refresh()` 同一规则）
- **只对验收失败标 failed**：授权门拒绝、执行器异常不标——那些可以在修好环境后重试，
  标 failed 会让它永久不可续跑

### 2.2 `continueRemaining()`

```ts
async continueRemaining(executor?): Promise<{ ran, skipped, failed }>
```

四条规则（每条都有反例后果）：

| 规则 | 为什么 |
|---|---|
| 里程碑从 `state.json` 读，不由调用方传 | 续跑的定义就是「**另一个进程**从磁盘接着跑」 |
| 只跑 `status === 'pending'` | done 跳过（省 token），failed 不再跑（见下） |
| **失败即停，不跳过** | 里程碑之间有真实依赖，跳过会产出级联失败且掩盖真问题 |
| 每轮**重新读** state | 万一进程在两步之间又崩了，下次 resume 能看到最新状态 |

### 2.3 CLI：`--continue`

```bash
modou run resume <id>              # 只重放（只读，不花 token）——保持原语义
modou run resume <id> --continue   # 重放后继续跑完剩余里程碑
```

**为什么加 flag 而不是改默认**：现有 `resume` 是「检查状态」的语义，有人靠它做诊断
（不花 token）。改默认会破坏那个用法。

## 3. 端到端验证（真实 kill -9）

```
进程 A：跑到 m2 后 SIGKILL
崩溃后 state: m1=done m2=done m3=pending m4=pending
    ↓
进程 B：LongRun.resume('rr') → continueRemaining()
重放: 2 | 续跑执行: ["m3","m4"] | 跳过: ["m1","m2","m3","m4"] | 失败: null
续跑后 state: m1=done m2=done m3=done m4=done
全部完成: true
```

**关键：m3、m4 被执行，m1、m2 没有被重跑。** 这才是跨天续跑。

`skipped` 里包含 m3/m4 是对的——它们跑完后状态变成 done，
最后一轮重算时确实「被跳过」了。语义没错，但容易误读，测试里锁住了「不许有重复项」。

### 3.1 真模型 + CLI 端到端

单测用的是注入的假执行器，CLI 接的才是真模型。这条必须实跑，不能只靠单测。

```
现状: export function f1() { return 1; }

第一次  modou run long m1only.json     → 加 f2，m1=done
然后往 state.json 加一条 m2=pending（模拟"任务有 2 步但只跑了 1 步"）
        modou run resume cs1 --continue
        → 已续跑 run cs1：重放 1 个已完成步骤（不重复执行）
        → 执行 1 个里程碑：m2

结果: export function f1() / f2() / f3()    ← f3 是续跑加的
      state: m1=done m2=done
```

**`f3` 只可能来自 `resume --continue`**，因为第一次 run 的里程碑列表里没有 m2。
这是比「打印了什么」更硬的证据：代码真的被改了。

## 4. 验收标准（写死，全部满足）

| # | 标准 | 结果 |
|---|---|---|
| 1 | kill -9 后 resume --continue，剩余里程碑全部跑完 | ✅ 见 §3 |
| 2 | 已完成的里程碑不重复执行 | ✅ `replayed: 2`，只跑 m3/m4 |
| 3 | 失败即停：m2 失败后 m3 不执行 | ✅ 测试覆盖 |
| 4 | `failed` 的里程碑不能被后续 resume 复活 | ✅ 测试覆盖 |
| 5 | 无 `--continue` 时行为不变（只重放，不花 token） | ✅ 保持原语义 |

## 5. 测试（6 例新增，已验证能失败）

| 用例 | 断言 |
|---|---|
| step 成功后 status 写回 | `m1=done`，不是 pending |
| 只跑 pending，跳过 done | `ran === ['m2']` |
| 失败即停 | m2 失败后 `ran` 里没有 m3 |
| 无 intent 直接 failed | 不猜、不跳过 |
| failed 不复活 | 第二次 resume 时 `ran === []` |
| skipped 无重复 | `Set(skipped).size === skipped.length` |

**已验证会 FAIL**：把 `markMilestone(stepId, 'done')` 注释掉，
前两条立刻红（20 pass / 2 fail）。

## 6. 过程中修的一个 bug

第一版 `skipped` 在循环里**累加**，实测输出：

```
跳过: ["m1","m2","m1","m2","m3","m1","m2","m3","m4"]
```

每轮把已完成的重新 push 一遍。修法：每轮先 `skipped.length = 0` 再重算。
已加测试锁住。

## 7. 这对之前 39–44 章的结论意味着什么

**那些实验测的是「longrun 机制能否提升任务完成率」，而不是「续跑能否工作」。**

- 43/44 章证明了：注入块和 runGate 都不提升完成率（这个是有效的结论）
- 但它们**从未测到续跑**——因为续跑没实现

所以现在正确的说法是：

> **longrun 的价值不在「让 agent 做得更好」，在「崩溃后能接着做」。**
> 前者已被 3 次实验否证（39/40/43/44），后者到 45 章才第一次能跑。

## 8. 诚实的局限

1. **只验证了「能续跑」，没验证「续跑省多少」**。要测成本节省需要配对实验
   （同一个 8 小时任务：一次跑完 vs 中途崩 3 次续跑）。现在的端到端只用了
   4 个假里程碑，每次 accept 都是同一行测试。
2. ~~`--continue` 的真模型路径没端到端跑过~~ → **已实跑**（见 §3.1）。
3. **没有「续跑预算」**。如果剩余里程碑要花 200 万 token，`--continue` 不会先告诉你。
4. **`state.json` 与事件日志可能不一致**：`markMilestone` 失败被 catch 掉了
   （写在注释里：状态写不进去比崩溃更轻）。极端情况下 status 落后于事件日志。

## 9. 复跑

```bash
node --test test/longrun.test.ts        # 22 例，含 6 个续跑用例

# 真模型续跑（需先有一次被中断的 run）
modou run long task.json      # 中途 Ctrl-C 或 kill
modou run resume <id> --continue
```

## 10. 除你我之外，谁能证明

| 证据源 | 证明什么 |
|---|---|
| `.run/<id>/state.json` | 每个里程碑的 status 落盘，可直接 cat 查看 |
| `.run/<id>/events.jsonl` | 每次执行的审计流，含 `cached (双 hash 命中)` 标记 |
| `test/longrun.test.ts` 的 22 例 | 续跑语义有测试，且验证过能失败 |
| 真实 SIGKILL 的端到端输出 | 不是模拟，是进程真的被杀 |