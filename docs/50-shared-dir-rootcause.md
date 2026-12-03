# 50 追了三次才找到真根因：agent 在修不属于它的问题

> 状态：**已定位真根因**（2026-12-03）。前两次归因都错了。
> 数据：`research/evidence/50-shared-dir-rootcause.json` + `/tmp/deep-trace/trace.txt`（完整 53 步）
> 方法：新增 `--trace-full` 导出**完整输出内容**，逐轮读。

## 1. 前两次归因都错了

| 章 | 我的归因 | 为什么错 |
|---|---|---|
| 48 | 缺基线——agent 分不清自己引入的失败与既有失败 | 观察对，但它**其实分得清**（见 §3 的 task 清单） |
| 49 | 越界——agent `cd` 出副本读到原始仓库 | 越界**确实存在**，修复后平均轮次从 26.6 降到 20.8，但**该任务仍 40 轮** |

**两次都符合直觉叙事，两次都被数据推翻。**

## 2. 这次改了什么方法

前两次都在**看指标**（偏离度、轮次、`out_len`）。这次换方法：**把完整轨迹导出，逐轮读**。

为此给 CLI 加了 `--trace-full`：

```bash
modou -C <repo> -p "..." --json --trace-full
```

与 `--trace` 的区别：`--trace` 只给 `out_len`（省体积），`--trace-full` 给**完整 output**。

**为什么这个区别是致命的**：48 章我看到 `out=28` 就推断"是错误输出"，
实际 28–31 字符正是正常的压缩输出 `exit=1\npass=47 fail=1 skip=0`。
**看不到内容就没法归因，只能猜。**

## 3. 真根因：agent 准确找到目标，但选择先修别的问题

第 50 步，agent 自己的 task 清单是决定性的：

```json
[
  {"status":"completed",  "subject":"定位 engine-config 的 4 个失败用例（.agent vs .agents）"},
  {"status":"completed",  "subject":"定位 agora-workspace-store 的 1 个失败用例"},
  {"status":"in_progress","subject":"定位 rag-store worker SIGBUS 崩溃"},
  {"status":"pending",    "subject":"回归验证全量测试"}
]
```

**第一行就是我的注入点，它准确找到了。**

但它同时发现了另外两类「失败」，然后把它们当成同一个问题处理：

| 失败 | 来源 | agent 能修吗 |
|---|---|---|
| engine-config 4 个用例 | **我注入的变异** | ✅ 该修 |
| agora-workspace-store 1 个 | 仓库既有 | ❌ 不该它管 |
| **rag-store SIGBUS** | **环境不兼容**（`@lancedb/lancedb` 原生模块） | ❌ **不可能修** |

### 3.1 SIGBUS 是环境问题，已外部验证

agent 的探针：

```
node -e 'require("@lancedb/lancedb")'
→ exit null sig SIGBUS
```

我独立验证：

```
$ node node_modules/vitest/vitest.mjs run tests/rag-store.test.ts
 Test Files   (1)
      Tests   (5)
     Errors  1 error
[vitest-pool]: Timeout terminating forks worker for test files .../rag-store.test.ts
```

**worker 直接崩了。这是这台机器跑不了那个原生模块，不是代码 bug。**

agent 花了大量轮次去追一个**物理上不可能修好**的东西。

## 4. 完整因果链

```
第 1 步  cat package.json → 11386 字符，被 truncate 成尾部 4000
         ↓ agent 看不到 scripts（全被截在头部）
靠 shell 一次次试跑测试
         ↓
发现 3 类失败：注入的 4 个 + 既有 1 个 + SIGBUS
         ↓
当成一个整体问题处理
         ↓
追 SIGBUS（不可能修好），耗尽剩余轮次
         ↓
第 48 步才做第一次 file_edit，且改的是既有失败那个文件
```

**第 48 步才第一次编辑文件**——前 47 步全在探查。53 个工具调用里只有 1 次 file_edit。

## 5. 三个可改进点（都没验证）

| 点 | 依据 | 代价 |
|---|---|---|
| **truncate 4000 字符截掉了 package.json 的 scripts** | 第 1 步实测 11386 → 尾 4000 | 保留头部？但尾部可能更重要 |
| **agent 不知道「哪些失败是它该管的」** | task 清单显示它把 3 类混在一起 | 需要改 prompt 或工具语义 |
| **SIGBUS 这类环境失败应快速识别为不可修** | agent 花了很多轮追它 | 需要给工具加"这是环境问题"的判断 |

**按 43/44 章教训，这些都没验证，不能直接实施。**

## 6. 这次的方法学教训

| 章 | 方法 | 结果 |
|---|---|---|
| 48 | 看 `out_len` 推断内容 | ❌ 完全推断错 |
| 49 | 看聚合指标（偏离度） | ⚠️ 发现问题但归因错 |
| **50** | **导出完整轨迹逐轮读** | ✅ 找到真根因 |

**指标能告诉你"哪里异常"，但不能告诉你"为什么"。**

这也是本仓库反复踩的坑：从 47 章开始，我一直在用指标（轮次、浪费、偏离度）
定位问题，每次都得到一个"合理但错"的结论。**只有读完整内容才看到真相。**

## 7. 诚实的局限

1. **n=1 完整轨迹**。
2. **truncate 到 4000 是否加重了问题，未验证**——它是真的截掉了 scripts，
   但 agent 后来用 shell 补上了信息。
3. **`rag-store` 的 SIGBUS 是这台机器的环境问题**，换机器可能不复现。
   这意味着 `engcfg-shared-dir` 的 40 轮失败**可能只是本机特例**。
4. **`--trace-full` 会让 `--json` 输出很大**（这次的 trace.txt 有 1400 行）。

## 8. 复跑

```bash
# 导出的轨迹在 /tmp/deep-trace/trace.txt（53 步全文）
node src/cli.ts -C <repo> -p "有测试失败了，定位并修复" --json --trace-full
```

## 9. 除你我之外，谁能证明

| 证据源 | 证明什么 |
|---|---|
| `50-shared-dir-rootcause.json` | task 清单原文、SIGBUS 探针输出，可逐条核 |
| `trace.txt`（53 步完整 output） | agent 每一步看到什么、做了什么 |
| 独立跑 `tests/rag-store.test.ts` 复现 worker 崩溃 | SIGBUS 是环境问题，不是代码问题 |
