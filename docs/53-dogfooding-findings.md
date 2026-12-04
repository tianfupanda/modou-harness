# 53 用 modou 开发 modou 官网：四个真问题

> 状态：**四个问题全部修复**（2026-12-04）。每条都做了红绿双向验证：
> 改坏 → 检查变红；改回 → 变绿。见 §10。
> 场景：用 `modou run long` 给 modou 自己建官网（`site/`，748 行，2 个里程碑全过）。
> 这是本仓库第一次**拿自己当工具用**，也就是 dogfooding。

## 1. 为什么这次才有发现

前 52 章都是「测 modou」，所有测试都在**受控环境**里跑：
评测脚本自己准备仓库、自己调 `-p`、自己读 JSON。

这次是**真实使用**：我要一个官网，于是写任务卡、跑 `run long`、看产出。
用法不同，暴露的问题也不同——下面四条全都没被 342 例测试覆盖。

## 2. 问题一：`run long` 不产出证据包

### 现象

`sess.run()` 完成后，`.modou/runs/` 里**没有**这次里程碑的证据包。

对比：`modou -p` 路径会写证据包（`cli.ts:261-263`），而 `run long` 走的
`makeMilestoneExecutor` 完全不碰 `buildEvidence`。

### 证据

```bash
$ grep -rn "buildEvidence" src/*.ts | grep -v "^src/evidence.ts"
src/cli.ts:261        ← 只有 -p 路径
$ grep -n "buildEvidence" src/orchestrate.ts
（无命中）
```

### 影响

26 章定义的「第三档 = 端到端验证过，有 `research/evidence/*` 证据」在
`run long` 上**不成立**。跑完只有 `events.jsonl` 里一行
`executor ok=true tokens=66307`，没有 agent 说了什么、改了什么、工具调用轨迹。

**这与「只有第三档能说能用」的口径直接冲突**：`run long` 现在最多算第二档。

### 为什么测试没发现

测试断言的是「里程碑是否通过」，不是「有没有留下证据」。
又是 25 章那个模式：**功能在跑，但出口缺失**。

## 3. 问题二：`run long` 不建 store，统计全丢

### 现象

```bash
$ modou stats          # 看不到这次 run 的任何数据
```

### 证据

```bash
$ sed -n '/── run long <task.json> ──/,/LongRun.start/p' src/cli.ts | grep -c "Store"
0
```

`-p` 路径会 `Store.open()` 并把 store 传给 `ctx`（`cli.ts:202-207`），
`run long` 的 `ctx` 里**没有 store**。

于是 `session.ts:261` 的 `this.store?.recordToolCall(...)` 因为 `store` 是 undefined 而静默跳过：

- `tool_calls` 表：空
- `turns` 表：空
- `coverage_gaps` 表：空

### 影响

120,528 token 的消耗、agent 用了哪些工具、图查询覆盖率——**一条都没落库**。
`modou stats` 对这个 run 完全失明。

**这与 03 §8.3 的"闭环"设计冲突**：数据要能被人看到，看不到等于没记。

## 4. 问题三：同名 runId 会静默覆盖上一次

### 现象（我自己踩的）

我改了三次任务卡，用同一个 `runId: "site-build2"` 跑了三次：

| 时间 | 日志 | 结果 |
|---|---|---|
| 10:53 | `/tmp/site2.log` | m1 失败（验收命令不匹配） |
| 11:03 | `/tmp/site3.log` | m1 失败（重定向导致解析不到） |
| 11:19 | `/tmp/site4.log` | **2/2 全过** |

但 `.run/site-build2/` 里**只剩最后一次**：

```bash
$ head -1 .run/site-build2/events.jsonl
{"seq":1,"ts":"2026-12-04T03:15:00.516Z",...}   ← seq 从 1 开始 = 被覆盖过
```

**前两次的失败轨迹、检查点、时间线全没了。**

### 根因

```ts
static create(root, runId, goal, milestones, budget): RunDir {
  const rd = RunDir.at(root, runId);
  mkdirSync(rd.dir, { recursive: true });
  const state: RunState = { runId, goal, ... };
  rd.writeStateAtomic(state);      // ← 直接覆盖，不检查是否存在
  return rd;
}
```

`mkdirSync(recursive: true)` 在目录已存在时**不报错**，`writeStateAtomic` 直接覆盖。

### 为什么这特别糟

1. **失败的轨迹最值钱**。成功的 run 可以重跑，失败的诊断信息丢了就没了。
   而覆盖恰好发生在「我改了点东西再试一次」这个最需要对比前后差异的场景。
2. **静默**。没有任何警告。我直到查事件日志时发现 `seq: 1` 才意识到前两次没了。
3. **与 45 章的续跑语义冲突**：`resume` 明确要求「从磁盘接着跑」，
   但 `create` 会把磁盘上的东西抹掉——两个操作的语义是矛盾的。

## 5. 问题四：验收命令必须能产出「用例计数」

### 现象

我第一条任务卡的验收是 `test -f site/index.html`（文件存在性检查），
`run long` 判失败：

```
→ 失败：无法解析用例计数（可能是空测试集或非标准 reporter）
```

### 根因

`longrun.step()` 走 `runGate`，而 `runGate` **强制要求 stdout 里有可解析的用例计数**
（`verify.ts:400`）——那是 12 §5.5 防「空测试集假绿」的设计。

问题在于：**它对非测试类验收命令不适用**。文件存在性、链接完整性、schema 校验
这些都没有"用例数"。

### 我踩的三个变体

| 写法 | 结果 | 原因 |
|---|---|---|
| `test -f site/index.html` | ❌ 无法解析用例计数 | 没有测试输出 |
| `node --test x.ts > /tmp/out` | ❌ 无法解析用例计数 | **重定向后 stdout 是空的** |
| `node --test x.ts \|\| true` | ❌ 有失败用例不算通过 | runGate 要求 `fail === 0` |

**最终采用的方案**：写真正的测试文件，让验收命令就是 `node --test site/site.test.ts`。
这样 `runGate` 的约束是成立的，而且验收更硬（8 条断言 vs 1 条文件存在）。

### 但这算"绕过"还是"正确"？

我认为是**正确**的——它把验收从「文件存在」升级成「可执行的完整性检查」。
但它暴露了一个设计局限：**`run long` 目前只支持"能跑出测试计数"的验收**。
任务卡里写 `accept: ["curl -s localhost:3000/health"]` 这种会直接失败，
且错误信息（"无法解析用例计数"）**不会告诉用户"你的验收命令格式不对"**。

## 6. 这四个问题的共同点

| 问题 | 性质 | 对应哪条原则 |
|---|---|---|
| 不产出证据包 | **出口缺失** | 26 章第三档 |
| 不建 store | **出口缺失** | 03 §8.3 |
| runId 覆盖 | **静默数据丢失** | 25 章「静默失效」 |
| 验收格式限制 | **约束未文档化** | — |

前三个是同一类：**功能在跑，但结果没有落盘或落错地方**。
这与 25 章查出的 `plan/run/resume` 有库无入口、`ContentLedger` 静默丢失是同一个病。

**测试覆盖的是"行为对不对"，没覆盖"结果有没有留下来"。**

## 7. 该修什么（按代价排序）

| # | 修法 | 代价 | 价值 |
|---|---|---|---|
| 1 | `runId` 已存在时拒绝或加序号后缀 | ~10 行 | **最高**——防止静默数据丢失 |
| 2 | `run long` 建 store 并传给 ctx | ~8 行 | 高——统计能用 |
| 3 | executor 完成后写证据包 | ~15 行 | 高——满足第三档口径 |
| 4 | 验收命令解析失败时给出可操作提示 | ~5 行 | 中——省用户时间 |

**四个都很小，但都会改变行为，需要逐一验证。**

## 8. 诚实的局限

1. **这是单次 dogfooding**。一个官网任务暴露了 4 个问题，但可能还有更多没被触发
   （比如并发、多 milestone 失败、budget 耗尽）。
2. **官网上线后没做浏览器实测**。我只验证了「测试通过 + 链接存在」，
   没验证「渲染是否正常、视觉是否可接受」。
3. **问题四的判定可能有争议**：我最后选择了「写测试」而不是「改 runGate」，
   那是我的判断，不是唯一解。
4. ~~我没修任何一个~~ → 已于 §10 全部修复并验证。

## 9. 复跑

```bash
# 复现问题一、二
modou run long /tmp/site-task2.json
ls .modou/runs/          # 看不到这次里程碑的证据包
modou stats              # 看不到这次 run 的统计

# 复现问题三
modou run long <同一个 task.json>   # 再跑一次，前一次的 .run/<id>/ 被覆盖
head -1 .run/<id>/events.jsonl      # seq 又回到 1

# 复现问题四
# 把 accept 改成 ["test -f site/index.html"]，会报"无法解析用例计数"
```

## 10. 修复与验证（2026-12-04 补）

### 10.1 五处改动

| # | 文件 | 改了什么 | 对应问题 |
|---|---|---|---|
| 1 | `src/longrun.ts:195` | resume 重放要求 `!ev.failure_class` | 失败被伪装成成功（问题三的连带 bug） |
| 2 | `src/journal.ts:88` | `RunDir.create()` 已存在时抛 `RUN_EXISTS`，除非 `allowReuse` | 问题三 |
| 3 | `src/cli.ts:665` + `--reuse` + 帮助 | 长任务路径接上 `allowReuse` | 问题三 |
| 4 | `src/orchestrate.ts:361` | `makeMilestoneExecutor` 增加 `{store, evidenceLabel}`，Session 拿 store，每步写证据包 | 问题一、二 |
| 4b | `src/cli.ts:714` | `run resume --continue` 走同一条接线（续跑出来的里程碑也要有证据） | 问题一、二 |
| 5 | `src/longrun.ts:386` | 无法解析用例计数时给出"改写成一个真测试"的提示 | 问题四 |

顺带修的两处**必须修的**（同一分支）：

- `run long` 的 `ctx` 之前**没有 `approval`**（`-p` 路径有）——R2/R3 出网判定在这条路径上缺失。
  现在 `--approve net:<host>` 对它生效。
- `run long` 的 `--approve` 值不以 `-` 开头，会被当成位置参数（和 119 行记录过的
  `run long` 被当成 plan 路径是同一个坑）——已加进 `VALUE_OPTS`。

### 10.2 每条都做了红绿双向验证

这是原则 8 的要求：**检查本身也要验证它能失败**。

实验脚本 `/tmp/ch53/exp.mjs`（离线，不起模型，用 `node --experimental-strip-types`
直接 import `src/longrun.ts`），三个实验 A/B/C 分别对应改动 1/2/5：

```
$ node /tmp/ch53/exp.mjs
还原后          A=PASS B=PASS C=PASS
变异1（撤 1）   A=FAIL B=PASS C=PASS
变异2（撤 2）   A=PASS B=FAIL C=PASS
变异3（撤 5）   A=PASS B=PASS C=FAIL
```

实验 A 的具体判据（最坏情形：**用完全相同的 input 重跑**）：

```json
{"first_ok": false, "state_status_after_fail": "failed",
 "replayed_count": 0, "resume_step_ok": false, "resume_step_cached": false}
```

`replayed_count: 0` 是关键——修复前那条失败记录会被重放表收进去，
于是 `resume_step_ok: true, cached: true`，"失败"变成"完成"。

### 10.3 端到端：真模型 + npm 路径

改动 4（store + 证据包）只能靠真实运行验证。在 `/tmp/ch53/live` 造了个
真仓库（`add(a,b)` 故意写成 `a-b`，测试是对的）：

```bash
$ modou run long /tmp/ch53/task.json
[file_read] [file_read] [file_edit] [test] [finish]
→ 通过
完成 1/1 个里程碑

$ git diff --stat
 add.js | 2 +-                       # 只有目标那一行

$ ls .modou/runs/
live-53-m1-fix.json

$ cat .modou/runs/live-53-m1-fix.json | head
run_id: live-53-m1-fix | ok: True | turns: 4
usage: {'input': 3950, 'output': 330}
tool_calls: ['file_read','file_read','file_edit','test','finish']

$ sqlite3 .modou/modou.db "select count(*) from tool_calls"  → 5
                              "select count(*) from turns"      → 4
```

**变异验证**：把 `makeMilestoneExecutor` 的 store/evidence 接线撤掉，同一任务重跑：

| | 接线在 | 接线撤掉 |
|---|---|---|
| `.modou/runs/*.json` | 1 个 | **0 个（目录都不存在）** |
| `tool_calls` 行数 | 5 | **0** |
| `turns` 行数 | 4 | **0** |

`run resume --continue`（改动 4b）也真跑过——把 state.json 的 m1 手工改回 `pending`
模拟"崩在中间"，然后续跑：

```
$ modou run resume live-resume --continue
执行 1 个里程碑：m1-fix
预算：token 5768/400000 · 墙钟 0.3992/20 分钟

$ ls .modou/runs/       → live-resume-m1-fix.json
$ sqlite3: tool_calls=6  turns=5
```

（`重放 1 个已完成步骤` 与 `执行 1 个` 同时出现是对的：重放表来自事件日志，
手工改 state.json 正是 45 章 `corrected` 分支覆盖的情形。）

CLI 层的 runId 冲突（改动 3）也真跑过：

```
$ modou run long /tmp/ch53/task.json          # 第二次，同 runId
run live-53-fixed-fixed 已存在（.../state.json）。要重跑请换一个 runId，或加 --reuse 明确覆盖。
rc=6
state 未变: YES                                # 旧 state 一字不动

$ modou run long /tmp/ch53/task.json --reuse
完成 1/1 个里程碑  rc=0
```

### 10.4 落成回归测试（4 例，共 353 例）

| 测试 | 覆盖 |
|---|---|
| `journal: 同名 runId 默认拒绝，且不破坏已有 state` | 改动 2 |
| `journal: allowReuse 显式要求时才覆盖` | 改动 2/3 的底层语义 |
| `续跑: resume 不能把带 failure_class 的结果当成已完成` | 改动 1 |
| `验收: 无法解析用例计数时，提示要指向 node --test` | 改动 5 |

四条都做了变异验证（改坏源码 → 该文件 1 例红）：

```
变异 A（撤改动 1）  test/longrun.test.ts: pass 27 fail 1
变异 B（撤改动 2）  test/journal.test.ts: pass 15 fail 1
变异 C（撤改动 5）  test/longrun.test.ts: pass 27 fail 1
还原后              44/44 pass
```

### 10.5 诚实的局限

1. **问题四只是"提示更清楚"，不是"支持非测试验收"**。`run long` 仍然要求
   验收命令能产出用例计数。这是 12 §5.5 的刻意设计（防假绿），
   我不打算为"文件存在性检查"开一个后门——那会把假绿放回来。
2. **n=1 的真实运行**。只有一个里程碑、一次成功。多里程碑 / 失败续跑
   是用离线脚本验证的，没在真模型上跑过"失败→续跑"的完整闭环。
3. **证据包的 `run_id` 用了 `<label>-<stepId>`**，同一里程碑重跑会覆盖同名文件。
   这对"看最新一次"够用，但没法保留历史。要历史得改成带时间戳——
   那会让文件数无限增长，我选择不加。
