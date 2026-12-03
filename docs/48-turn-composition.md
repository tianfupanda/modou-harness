# 48 轮次花在哪：我读错了一次轨迹

> 状态：**诊断完成，且推翻了我的第一版结论**（2026-12-03）。
> 方法：完整轨迹（单次运行，`--trace` 全量）+ 逐条复现验证。
> 这是本仓库第三次「一次观察 → 错误结论 → 数据推翻」（前两次：32 章覆盖率梯度、42 章能力边界）。

## 1. 第一版结论是错的

我读了一条 53 次工具调用的轨迹，看到第 18–31 步有 **14 次连续的 `test` 调用，
每次输出只有 28–30 字符**。结合工具描述写着「支持 glob」，我判断：

> `test` 工具不支持 glob 但描述说支持 → agent 试了 14 次不同写法 → 全失败 →
> 退回 shell → 定位错了文件 → 53 次调用仍未修复。

**这个因果链是错的。** 逐条复现后：

| 我当时的判断 | 实测 |
|---|---|
| `test` 工具不支持 glob | **支持**——`testCommand()` 用 shell 执行，shell 会展开 glob |
| 那 14 次都是失败 | **不是失败**——真实返回是 `exit=1\npass=47 fail=1 skip=0` |
| 28 字符的短输出 = 错误 | **28–30 字符正好是正常的压缩输出**（`exit=1 pass=47 fail=1 skip=0` 就是 31 字符） |

### 1.1 实测证据

```
tests/a*.test.ts*        → "exit=1\npass=247 fail=1 skip=0"
tests/ag*.test.ts*       → "exit=1\npass=43  fail=1 skip=0"
tests/agora-*.test.ts*   → "exit=1\npass=21  fail=1 skip=0"
tests/a[g-o]*.test.ts*   → "exit=1\npass=44  fail=1 skip=0"
```

**全部正常工作**，而且每次都在缩小范围（247 → 44 → 43 → 21 个用例）。

## 2. 那 14 次调用实际在做什么：二分查找

agent 面对「有测试挂了，但不知道是哪个」时的策略：

```
tests/a*.test.ts*       → 247 个用例，1 个失败     （范围太宽）
tests/a[g-o]*.test.ts*  → 44 个，1 个失败
tests/a[g]*.test.ts*    → 更窄
tests/a[h-o]*.test.ts*  → …
tests/ag*.test.ts*      → 43 个，1 个失败
tests/agent-*.test.ts*  → 21 个
tests/agora-*.test.ts*  → 21 个，1 个失败
...
tests/agora-workspace-store.test.ts → 定位到
```

第 30 步 `file_read out=8046` 读到了测试文件全文——**说明它成功定位了**。

**这是合理策略，不是浪费。** 用 14 次便宜的 `test` 调用（每次 28 字符输出）
替代 14 次昂贵的全量测试输出（第 47 步的 `out=1813` 就是全量）。

### 2.1 但为什么最终没修好

第 34–53 步 agent 读的是 `src/lib/agora/workspace-store.ts` 和 `rag/store.ts`，
而注入点在 `src/lib/engine-config.ts`。

**它定位到了 `agora-workspace-store.test.ts` 失败**——但那个失败是**仓库本来就有的**
（我只注入了 `engine-config` 的变异）。agent 去修了一个与任务无关的既有失败。

这是真实问题，但不是"工具说谎"造成的，是**任务本身有噪声**：
ACEHarness 里有既有失败用例，agent 无法区分「我引入的」和「本来就有的」。

## 3. 修正后的结论

| 47 章的指标 | 实际含义 |
|---|---|
| 平均 28.6 轮 | 正常 |
| 重复命令 **0** | **真的是 0** —— agent 在换着试，不是重复 |
| 重复读 1.3 次 | 真的是 1.3 次 |
| **「agent 不啰嗦」** | **这个结论是对的** |

47 章没错。错的是我在 48 章第一版编的那个因果链。

### 3.1 那真正的浪费在哪

读完 53 步，真正的问题只有一条：

**agent 无法区分「我引入的失败」与「仓库既有的失败」。**

证据：
- 第 9 步 `file_edit` 改了 `engine-config.ts`（正确的注入点）
- 第 33 步跑 `agora-workspace-store.test.ts` → 失败
- 第 44 步又 `file_edit` 改了 `workspace-store.ts` ← **改错了地方**
- 第 48–53 步转向 `rag-store.test.ts` ← 越走越远

它从第 33 步就知道有个失败，但不知道那个失败是**在我注入之前就存在的**。

## 4. 这是一个真实且可修的问题

**根因**：agent 没有任何手段知道「任务开始前，哪些测试是失败的」。

正常人类开发者会先跑一次基线，记住哪些是红的；agent 每一轮都在猜。

**可行的修法**：任务开始时自动跑一次基线，把既有失败告诉 agent。

但等等——`verify.ts` 已经有 `captureBaseline()` 了：


| 已有能力 | 位置 | 是否被 agent 用上 |
|---|---|---|
| `captureBaseline()` 抓测试文件快照 | verify.ts | 只在**验收**时用，执行时不告诉 agent |
| 基线测试结果 | ❌ 没抓 | — |

所以缺的不是"能力",是"把基线结果告诉 agent"。

## 5. 诚实的局限（包括我这一轮的错）

1. **我第一版结论全错**，而且错得很有说服力——因为它符合"工具缺陷导致浪费"这个直觉叙事。
   真正推翻它的是**逐条复现**，不是再读一遍轨迹。
   **教训：从长度推断内容，等于猜。**
2. **单条轨迹**：n=1。第 3 节的结论（既有失败造成误导）需要多条轨迹确认。
3. **没验证 ACEHarness 是否真有既有失败**：我推断"那个失败本来就有"，
   但没实测「不注入变异时跑那些测试是否也失败」。
4. **`--trace` 只给 out_len**：如果当初能直接看到 28 字符的内容，
   我就不会写错第一版。这是工具的信息缺口。

## 6. 下一步（如果要修）

优先级最高的是**验证 §3.1 的推断**：

```bash
# 在 ACEHarness 上不注入任何变异，跑 agent 定位到的那些测试
node node_modules/vitest/vitest.mjs run tests/agora-workspace-store.test.ts
```

如果有既有失败 → §3.1 成立，且「告诉 agent 基线」是有效修法。
如果全绿 → 那个失败是 agent 自己改出来的，我的推断又错了。

**这个验证已经做了，结果如下。**

## 7. 验证结果：§3.1 成立

```bash
$ node node_modules/vitest/vitest.mjs run tests/agora-workspace-store.test.ts
 FAIL  tests/agora-workspace-store.test.ts > agora workspace store >
       never stages pre-existing user content when initializing a plain directory
      Tests  1 failed | 18 passed (19)
```

**那个失败是仓库本来就有的，与注入无关。**

而且：

```bash
$ node node_modules/vitest/vitest.mjs run tests/engine-config.test.ts
      Tests  17 passed (17)          ← 任务目标本身是干净的

$ node node_modules/vitest/vitest.mjs run     # 全量
      Tests  1 failed | 1422 passed (1428)
```

**全仓库 1428 个测试里恰有 1 个既有失败，而 agent 去追了它。**

## 8. 根因：agent 无法区分「我引入的失败」与「仓库既有的失败」

这是一个真实且可修的缺陷。

| 已有能力 | 位置 | agent 能否用上 |
|---|---|---|
| 测试文件内容快照（防篡改） | `verify.ts` 的 `captureBaseline()` | 只在**验收**时用 |
| **「任务开始前哪些测试是红的」** | **不存在** | **❌** |

`tools.ts` 里完全没有基线概念。agent 跑全量测试看到 1 个失败，
无法判断那是自己的锅还是仓库原有的，于是去修了一个无关模块。

**人类开发者会先跑一次基线记住哪些是红的；agent 每一轮都在猜。**

## 9. 如果要修（但先别修）

最直接的修法：**任务开始时自动跑一次基线，把既有失败告诉 agent**。

但按 43/44 章的教训——**没有证据的机制改进，测出来大概率是零**。所以修之前要先验证：

1. 这个现象是否普遍（n=1 的单条轨迹不够）
2. 加基线提示后，agent 的轮次是否真的下降

**第 2 条才是关键，而这需要改代码 + 配对实验。**

在那之前，本章的产出是一个**经过验证的根因**，不是一个修好的 bug。
