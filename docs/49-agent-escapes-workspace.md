# 49 偏离度验证：agent 会跳出工作目录

> 状态：**已验证**（2026-12-03）。推翻了我自己 48 章的「基线缺口」假设。
> 数据：`research/evidence/49-offtarget.json` + 本条完整轨迹
> 方法：给 `agent-diagnose` 加「偏离度」指标，跑 5 任务；对唯一稳定失败的任务逐条读轨迹。

## 1. 先验了 48 章的假设：不普遍

48 章说「agent 分不清自己引入的失败与仓库既有失败」。要验证它是否普遍，我加了
**偏离度**指标（编辑了注入点之外的文件 = 走偏的直接证据），跑 5 个任务：

| 任务 | ok | 轮次 | 偏离 |
|---|:--:|---:|---:|
| engcfg-skills-subdir | ✓ | 14 | 0 |
| **engcfg-shared-dir** | **✗** | **40** | **0** |
| slash-sdk-strip | ✓ | 28 | 0 |
| wfc-entry-bool | ✓ | 23 | 0 |
| patchitem-validate | ✓ | 28 | 0 |

**`tasks_off_target: 0`** —— 5 个任务全都没改错文件。

而且与 47 章的同名 5 任务高度一致：

| 任务 | 47 章轮次 | 49 章轮次 |
|---|---:|---:|
| engcfg-skills-subdir | 19 | 14 |
| **engcfg-shared-dir** | **40** | **40** |
| slash-sdk-strip | 21 | 28 |
| wfc-entry-bool | 27 | 23 |
| patchitem-validate | 25 | 28 |

两批都是 4/5 通过、平均 26.4 vs 26.6 轮。**唯一可复现的失败是 `engcfg-shared-dir`，两次都打满 40 轮。**

## 2. 所以单独追了那个任务

`engcfg-shared-dir` 的变异极简单：`SHARED_AGENT_CONFIG_DIR = '.agents'` → `'.agent'`。
目标测试 17 个用例，注入后应当立刻看到 `expected '.agent' to be '.agents'`。

但它 40 轮没修好。逐条读轨迹，发现了真正的原因。

## 3. 决定性证据：agent 跳出了工作目录

轨迹第 **22 步**：

```
22  shell  out=  261 | cd /home/xiongyan/Projects/open-source/ACEHarness ...
```

**agent 的执行目录是 `/tmp/shdtrace-XXXX`（隔离副本），但它主动 `cd` 到了原始仓库。**

紧接着第 25–31 步，它去读了 `tests/agora-workspace-store.test.ts` 的失败
（那是**原始仓库里的既有失败**，见 48 章），一路查到第 47 步改错了文件：

```
46  file_edit  out=43 | {"path":"src/lib/engines/engine-config.ts", ...}   ← 正确
47  file_edit  out=43 | {"path":"src/lib/agora/workspace-store.ts", ...}  ← 被误导
```

## 4. 根因：shell 工具不限制工作目录

`assertInside()` 只作用在三个文件工具上：

| 工具 | 是否检查路径 |
|---|:--:|
| `file_read` | ✅ `assertInside` |
| `file_edit` | ✅ |
| `file_write` | ✅ |
| **`shell`** | **❌ 完全不检查** |

`shell` 只做两件事：白名单检查、出网能力判定。**`cd /任意路径` 是放行的。**

后果：

1. agent 能读到工作副本之外的文件
2. 它读到的是**原始仓库的状态**，那里有既有的失败
3. 于是它去修了一个与任务无关的模块
4. 40 轮耗尽

**这不是 agent 的判断失误，是沙箱边界漏了。**

## 5. 这与 48 章的关系

48 章的观察（agent 去追既有失败）是**对的**，但归因错了：

| 48 章的说法 | 本章的修正 |
|---|---|
| agent 分不清「自己引入的失败」与「既有失败」 | 它确实分不清——但**它本不该看到既有失败**，因为那些在**副本外面** |
| 缺的是「告诉 agent 基线」 | 缺的是**把 agent 关在副本里** |

补基线是「给它更多信息」；修沙箱是「不让它看到不该看的东西」。**后者更根本。**

## 6. 可验证的修法

`shell` 的命令里出现了 `cd <绝对路径>` 且不在 `ctx.root` 内时，拒绝。

为什么这条能修好：agent 的所有「越界」都必须经过 `cd`（或绝对路径参数）。
一次检查就能拦住。

但要注意 43/44 章的教训——**先证明这个改动真能减少误导，再谈它有没有用**。

可验证的判据（写在这里，修之前定死）：
- `engcfg-shared-dir` 的轮次应从 40 降到 ≤30
- 5 个任务的 `tasks_off_target` 保持 0（不能因为限制而让正常任务走偏）
- 其他 4 个任务的轮次不应变差

## 6.1 修复与预注册验证的结果：判据没达成

### 实现了什么

`outsidePaths(command, root)`：扫 shell 命令里的**绝对路径参数**，不在 root 内就拒绝。

为什么不能只拦 `cd`：实测 agent 用 `ls /abs/repo`、`head /abs/repo/README.md`、
`git -C /abs/repo log` 读遍了副本外的仓库——**绝对路径参数绕过了 cd 检查**。

白名单刻意保守（`/dev/null`、`/usr`、`/bin` 等系统路径）。
**`/tmp` 不能整个放行**——工作副本就在 `/tmp/<xxx>` 下，放行等于让 agent 读别人的副本（实测能读到）。

### 预注册判据的核对结果

| # | 判据（修复前写死） | 实测 | |
|---|---|---|:--:|
| ① | `engcfg-shared-dir` 从 40 轮降到 ≤30 | **40 轮** | ❌ |
| ② | `tasks_off_target` 保持 0 | 真偏离 **0**（见下） | ✅ |
| ③ | 其他 4 个任务不变差 | 3 个变好、**1 个变差**（14→21） | ❌ |

总体：平均轮次 26.6 → **20.8**（变好），通过率 0.8 → 0.8（不变）。

### ②的一个指标 bug（已修）

第一次算出来 `tasks_off_target: 1`，看着像"修复后反而出现偏离"。查下去发现是
`wfc-entry-bool` 改动的是**绝对路径版本的目标文件**：

```
/tmp/agent-diag/wfc-entry-bool-00pgwZ/src/lib/chat/workflow-creator-entry.ts
                                              └── 这正是注入点
```

我的指标用 `f !== targetFile` 直接比字符串，把绝对路径版本误判成偏离。
改成 `endsWith('/' + target)` 后，真偏离数 = 0。

**这是本会话第 4 次"指标算错导致结论错"。**

### ①和③为什么没达成

- ①**没修好那个任务**。`engcfg-shared-dir` 仍然 40 轮打满、仍然失败。
  说明越界**不是它失败的原因**——我上一轮的归因又错了一次。
- ③1 个任务变差（14→21）。n=1 的波动，但按预注册规则必须如实报"未达成"。

**所以：这个修复拦住了越界（②达成），但没有解决那个任务（①未达成）。**

## 7. 诚实的局限

1. **只验证了 1 个任务会越界**。其他任务可能不越界只是运气（它们 14–28 轮就做完了）。
2. **越界是「允许」而不是「鼓励」**——agent 大部分时候确实待在副本里。
3. **没验证修复效果**。§6 的判据是预注册的，还没跑。
4. **我自己的调试也踩了同一个坑**：手工复现时只复制了 `src`/`tests`，
   漏了 `vitest.config.ts`/`tsconfig.json`，导致 `@/` 别名解析失败、
   测试「no tests」。**差点把这个当成 agent 的问题。**
5. **单条轨迹 + n=5**，不足以说明这是普遍现象。

## 8. 复跑

```bash
# 看偏离度
node tools/agent-diagnose.mjs --tasks 5 --json out.json

# 复现越界（需要保留证据包看 shell 命令全文）
node src/cli.ts -C <tmp副本> -p "有测试失败了，定位并修复" --json --trace
```
