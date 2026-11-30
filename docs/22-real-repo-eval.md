# 22 真实仓库评测：从 1/2 到 7/7，以及为什么这个数字不能直接吹

> 状态：**真实仓库评测扩到 7 个任务，全部通过**（2026-11-30）。承接 [13 M1](13-m1-implementation.md)、[16 阈值校准](16-threshold-calibration.md)。
> 结论先行：**7/7 通过，但过程中又抓到 3 个 harness bug——修之前是 1/2。**

> **状态口径**：本章的"已实现"按当时口径指**库已实现**（代码存在 + 单测通过）。
> 是否已接入 CLI、是否端到端验证过，以 [26 实现状态口径](26-implementation-status.md) §2 为准。


## 1. 为什么之前只有 1/2

13 章的 `m1-real-eval.mjs` 只有 **2 个变异点**，且都在同一个文件（`process-manager.ts`）里。
样本太小，且"1/2"这个数字本身没有区分力（可能是模型能力，也可能是那一个变异点的特殊性）。

16 章的变异筛选给了方法：**先确认变异能被测试抓住，再进实验**。
按这个流程重做，筛出 7 个 `DISCRIMINATING` 变异，跨 5 个模块：

| 模块 | 行数 | 变异数 |
|---|---:|---:|
| `engine-config.ts` | 24 | 2 |
| `engine-slash-command.ts` | 35 | 1 |
| `workflow-creator-entry.ts` | 50 | 1 |
| `workflow-patch-items.ts` | 97 | 1 |
| `self-update.ts` | 159 | 2 |

## 2. 过程中抓到的 3 个 harness bug

### bug 1：复制仓库排除了 `.git` 却没重新初始化

`prepare()` 的过滤规则排除 `.git`、`.codegraph`、`.modou`（都是对的），
但**没有 `git init`**。后果有两个，且都很隐蔽：

1. **`verify.runGate` 的篡改检测退化成"自证"**：`captureBaseline` 走 `git show HEAD:<file>`
   取不到基线，退回读工作区当前文件——拿篡改后的文件当基线，永远通过。
2. **agent 在"不是 git 仓库"的环境里 40 轮打满**：它反复尝试 `git status`/`git diff`
   想确认自己的改动，全部报 `致命错误：不是 git 仓库`，于是不断换方法试探。

修法：在 `injectBug` **之后**建一次基线 commit。

**顺序至关重要**：HEAD 必须含 bug。如果先 commit 再注入，`git diff` 会把 agent 的修复
显示成"新增了一个 bug"，agent 会被自己的 diff 误导。

### bug 2：通过判定把"我们的观测失败"记成"agent 失败"

原来的判定是：

```js
pass: green && ev?.ok === true
```

`ev` 是解析 agent 的 `--json` 输出。当输出没抓到（0 字节 / 截断 / 解析失败）时，
**即使门禁全绿、代码确实修对了，也会记为失败**。

实测现场：`engcfg-shared-dir` 任务代码已修对（17/17 测试通过、git diff 显示 1 行改动），
但因为 agent 报了"超过最大轮次 40"，`ev.ok === false`，于是记成 FAIL。

修法：**`pass` 只看门禁**。agent 自述（`agent_ok`）单独作为参考信号报，不进判定。

**这个 bug 在 5 个评测脚本里都有**（`calibrate-threshold` / `org-arm-eval` /
`org-parallel-eval` / `task-count-sweep` / `m1-real-eval`），已全部修掉。

### bug 3：lint 抓到自己

新加的 lint 规则（禁止 `pass: ... && ev?.ok` 模式）把它自己的注释也匹配了。
修法：跳过 `lint-harness.mjs` 自身。

## 3. 结果：7/7

```
tasks=7 passed=7 meets=true verdict=MET
```

| 任务 | 模块行数 | 轮次 | 读入 token | 墙钟 |
|---|---:|---:|---:|---:|
| engcfg-skills-subdir | 24 | 29 | 53,373 | 188s |
| engcfg-shared-dir | 24 | **40** | **169,011** | 364s |
| slash-sdk-strip | 35 | 20 | 43,689 | 160s |
| wfc-entry-bool | 50 | 19 | 38,556 | 122s |
| patchitem-validate | 97 | 20 | 32,909 | 83s |
| selfupd-at-shorthand | 159 | 19 | 34,423 | 156s |
| selfupd-slice-offset | 159 | 28 | 88,305 | 284s |
| **合计** | | 175 | **460,266** | **1,357s** |

## 4. 独立复核：不只信评测脚本

评测脚本说 7/7，但那是**同一个脚本**判的。按验证原则 4，独立复核每个任务的**目标测试文件**：

```
selfupd-at-shorthand     Tests  4 passed
wfc-entry-bool           Tests  6 passed
patchitem-validate       Tests  2 passed
engcfg-shared-dir        Tests 17 passed
selfupd-slice-offset     Tests  4 passed
slash-sdk-strip          Tests  3 passed
engcfg-skills-subdir     Tests 17 passed
```

**7/7 独立复核通过。**

另有一个"1 failed"出现在全量套件里（`agora-workspace-store.test.ts`，
`git rev-parse --show-toplevel` 失败）——**在原始未变异的仓库上同样失败**，
是评测环境的 git 问题，与变异无关。

## 5. 这个 7/7 不能怎么用

必须写清楚，否则它会被误引用：

1. **变异是"语义保持的单点改动"**，比真实 bug 规整。
   真实 bug 常涉及多文件状态不一致，agent 会更容易迷失（12 章 R19 的顾虑仍在）。
2. **每个任务只跑一次**，没有重复。`engcfg-shared-dir` 40 轮 / 169k token、
   `selfupd-slice-offset` 28 轮 / 88k token——方差仍然大（2–5 倍）。
   **同配置的重复没做，所以"7/7"是点估计而非比率。**
3. **单仓库、单模型**（ACEHarness / DeepSeek）。
4. **prompt 是我写的**，可能与真实用户表述不同。
5. **`engcfg-shared-dir` 是 40 轮打满才通过的**——按 40 轮上限算是"刚好赶上"，
   换成更严的轮次预算就会失败。这说明它的通过带运气成分。

## 6. 与前几轮的关系

| 轮次 | 样本 | 结果 | 主要变化 |
|---|---|---|---|
| 13 章 | 2 个变异（同文件） | 1/2 | 无 git 基线 |
| 16 章 | 单 agent 规模曲线 | 6/6 | 修了 5 个 harness bug + prompt 优化 |
| **22 章** | **7 个变异（5 模块）** | **7/7** | 修了 3 个 harness bug（含 git 基线） |

**数字从 1/2 到 7/7，主要原因是 harness 修好了，不全是 agent 变强了。**
这与 16 章的教训一致：同一个模型同一批任务，1/6 → 6/6 只因为修了工具 bug。

## 7. 复跑

```bash
# 1) 先筛变异（有判定力才进实验）
node tools/find-mutants.mjs /path/to/repo research/evidence/22-mutants.json

# 2) 跑评测
node tools/m1-real-eval.mjs --tasks 7
```

## 8. 除你我之外，谁能证明

| 证据源 | 证明什么 |
|---|---|
| 独立复核的目标测试文件输出 | 不只信评测脚本自己的判定 |
| `find-mutants.mjs` 的 7/7 DISCRIMINATING | 每个任务有判定力，不是噪声 |
| 原始仓库上同样的 `agora-workspace-store` 失败 | "1 failed" 与我们无关 |
| `research/evidence/22-real-repo-7.json` | 每任务的轮次/token/墙钟，可重算 |
| `tools/lint-harness.mjs` 的两条新规则 | 这两类 bug 不会静默复发 |

## 9. 还欠什么

1. **重复运行**：7/7 是点估计。要报"成功率"需要每任务 ≥3 次。
2. **更多仓库**：目前只有 ACEHarness（React/Next 全栈）。Python/Go 各一未测。
3. **真实 bug（非注入）**：变异是语义保持的，真实 bug 更难。
4. **`engcfg-shared-dir` 的 40 轮**：需要查它为什么比同类任务多用 20 轮。