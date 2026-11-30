# 17 M6 阶段 0：长任务的确定性机制（2026-11-29）

> 状态：**阶段 0 的核心机制已实现并实测**（无模型、确定性）。
> 承接 [12 长任务设计](12-long-horizon-tasks.md)。12 §7.1 列了 8 项测试，本文说明做了哪些、没做哪些。
> 铁律：**这些测试失败即代码错，不允许用"模型不稳定"解释。**

> **状态口径**：本章的"已实现"按当时口径指**库已实现**（代码存在 + 单测通过）。
> 是否已接入 CLI、是否端到端验证过，以 [26 实现状态口径](26-implementation-status.md) §2 为准。


## 1. 已实现（`src/journal.ts` 155 行 + `src/longrun.ts` 290 行）

| 12 §7.1 测试 | 状态 | 实现 | 测试 |
|---|---|---|---|
| 验收器假绿 | ✅ 已在 M3 完成 | `verify.ts` | 17 例（含空测试集/改测试/skip/flaky） |
| 崩溃恢复 | ✅ | `journal.ts` 原子写 + `longrun.resume` | 真实 `kill -9` |
| 尾部截断 | ✅ | `truncateTornTail()` | 3 例 |
| 幂等重放 | ✅ | 双 hash（input + env） | 4 例 |
| 止损 | ✅ | `failureClass` + 连续计数 | 3 例 |
| 压缩召回 | ❌ | 未做（需要模型参与判定，不属于"无模型"） | — |
| 授权门 | 🔶 部分 | 沙箱 `--unshare-net` 已验证断网；`--approve net:` 一次性 capability 未做 | 1 例（M2 沙箱测试） |
| 影子 ref 隔离 | ❌ | 未做（`commit-tree` + `refs/modou/*` 未实现） | — |

## 2. 三个被测试逼出来的设计缺陷

### 2.1 `failureClass` 把 stepId 混进了 hash —— 止损形同虚设

初版：`failureClass(phase=stepId, stderr)`。结果**每一步的相同错误都成了不同的类**，
"连续 3 次同类失败"永远凑不齐，止损从来不会触发。

实测证据：连续 5 次跑同一条必失败命令，得到 5 个不同的 class：
```
failure events: 5
classes: 2aeaa5f0, 246bb195, 45742bc3, 7c055903, 94773f8f
stop at i=4 TOO_MANY_FAILURES   ← 靠"总数上限"兜住的，不是靠同类连续
```

修法：分类只回答"**这是什么错**"，不回答"错在哪一步"（后者由事件日志本身记录）。
改完后同一条命令的连续失败稳定落同一类，`SAME_FAILURE_STREAK` 正常触发。

### 2.2 torn tail 与"中间行损坏"必须区分

- **尾部半行**（kill -9 写一半）= 正常，丢弃并告警
- **中间行损坏** = 真正的数据损坏，必须抛 `CORRUPT_EVENT`

混为一谈会把数据损坏静默吃掉。测了 3 例分别覆盖：尾部截断、尾部完整不截断、中间损坏报错。

ENOSPC/EIO 这类**写失败**也不能当 torn tail 处理——那会丢掉刚写成功的数据。

### 2.3 幂等必须双 hash，只看改动文件集合会漏判

跳过条件 = `input_hash` **且** `env_hash` 同时命中。
`env_hash` = lockfile + node 版本 + git HEAD + `git status --porcelain`。

测试覆盖了三种情况：双命中跳过、input 变重跑、env 变（改 lockfile）重跑。
12 §5.3 说"只看改动文件集合会在最需要它的场景误判"，这三例是它的可执行版本。

## 3. 崩溃恢复的真实性

不是 mock，是**真的 `kill -9`**：

```
test('journal: 真实 kill -9 后状态完整、事件可读、无重复副作用')
  → 起子进程持续写事件 → 读到若干行后 SIGKILL → 主进程 resume
  → state.json 可读（原子替换生效）
  → truncateTornTail + assertSeqContiguous 通过
  → 接管锁，新事件 seq 从 evs.length+1 继续，不重放
```

`longrun.test.ts` 里另有一个等价测试，验证 `resume` 重放出的已完成步骤不会被再执行一遍。

## 4. 诚实的缺口

1. **压缩召回（≥95%/20 事实）完全没做**。它需要模型参与判定"压缩后还记不记得"，
   不属于"无模型机制测试"，属于阶段 1。12 章自己也没给出现成的 20 事实集。
2. **授权门的 capability 没做**。沙箱断网已验证（`ENETUNREACH`），但
   `--approve net:<host>` 的一次性能力签发不存在。**R17 的风险仍然敞着**：
   `git push` 在 shell 里仍然只是一个被断网挡住的调用，不是被显式拒绝的能力。
3. **影子 ref 完全没做**。`commit-tree` + `refs/modou/*` + 快照排除表都没有实现。
   "48 次检查点后 HEAD/暂存区副作用为零"这条无法验证，因为检查点本身不存在。
4. ~~里程碑的 `accept` 只跑命令、不看用例数~~ —— **已修**。`longrun.step()` 现在走
   `verify.runGate`（用例计数 + 篡改检测 + flaky），长任务的验收不再比 M3 的验证器弱。
   代价：每步多一次沙箱验收（实测 ~110ms），以及测试 fixture 必须带真测试文件。
5. **没有真实长任务**。所有测试都是毫秒级；8–32 小时的场景（上下文腐烂、目标漂移）
   一个都没验证过。12 §7.2/§7.3 的阶段 1/2 未开始。

## 5. 复跑

```bash
node --test test/journal.test.ts test/longrun.test.ts   # 30 例
```

## 6. 下一步

1. ~~让 `longrun.step()` 复用 `verify.runGate`~~ —— 已完成（见 §4 第 4 条）。
2. 影子 ref + 检查点（12 §5.2），补上缺口 3。
3. 授权门的 capability（补缺口 2），这是 R17 的唯一解。
4. 压缩召回需要先建 20 事实集，属阶段 1，不急。