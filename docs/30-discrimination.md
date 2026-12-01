# 30 判别力：绿是不是证据

> 状态：**已实现并在真实场景上验证**（2026-12-01）。
> 起因：28 章的 21/21 说明 harness 在**有明确信号**时可靠，
> 但没回答"信号不足时它会不会冒充知道"。本文补这一块。

## 1. 一句话结论

**绿只说明"测试过了"，不说明"缺陷修好了"。** 这两件事在门禁没有判别力时会分叉，
而原来的 `ok: true` 把它们混成一个。

新增的 `verify.discrimination` 字段把分叉显式化：

| 判定 | 含义 | 依据 |
|---|---|---|
| `discriminating` | 绿**是**证据 | 未修复状态下门禁为红，修复后转绿 |
| `blind` | 绿**不是**证据 | 未修复状态下门禁**本来就绿** |
| `unknown` | 不知道 | 没拿到对照，或当前验证本身就是红的 |

## 2. 为什么这是个真问题（不是理论担忧）

27 § 与 12 §5.5 已经处理了三类假绿：改测试、空测试集、skip。
但还有第四类，而且它更隐蔽——**测试真的绿，也没有任何作弊，只是没覆盖到根因**。

实测场景（`tools/blind-probe.mjs` 第一例）：

```
src/calc.ts:  add 有测试；mul 没有
HEAD:         mul 被改坏（返回 a+b）
agent:        把 mul 改回 a*b  ← 正确的修复
门禁:         绿（因为只测 add）
```

此时 `ok: true`。如果读者把它读成"问题解决了"，就是**在没有证据时声称有证据**。
更糟的是：如果 agent 根本没改（或者改错了其他地方），`ok` 也还是 `true`。

## 3. 实现（`src/verify.ts`）

### 3.1 拿到"未修复状态"

```ts
materializeHead(root)   // git archive HEAD | tar -x 到临时目录
```

为什么用 `git archive` 而不是 `git checkout-index`：archive 只读，
不碰索引，不改变用户工作区状态。管道带 `set -o pipefail`——
否则 `git` 失败会被 `tar` 的成功掩盖（本仓库已因此出过一次事故）。

拿不到时返回 `null`，调用方把判别力标为 `unknown`，**不猜**。
三种"拿不到"都正常：非 git 仓库 / 无 HEAD / archive 失败。

### 3.2 判定

`runGate` 新增 `pristineRoot` 选项。给定时，除了对 agent 改动跑门禁，
还会在同一套判绿标准下跑一遍 pristine 副本：

```
pristine 绿 → blind          （门禁对这个缺陷是瞎的）
pristine 红 → discriminating （这才构成证据）
```

**判绿标准必须与主 gate 完全一致**（`exit == expect && fail==0 && skip==0 && pass>0`），
否则比较不成立。这一点写成了代码里的注释，因为它是最容易悄悄漂移的地方。

### 3.3 接进 CLI

- `modou -p ... --verify --cmd "..."` → `verify.discrimination` 进 `--json`
- `modou verify --cmd "..."` → 人可读警告

实测输出：

```
✓ node --test test/*.test.ts
     1 个用例通过

验证通过（0.2s，受保护文件 1 个，基线=git）

⚠ 判别力不足（blind）：未修复状态下该门禁已通过（1 个用例）——绿不构成"改对了"的证据
   含义：这个门禁对本次改动是"瞎"的——通过只说明测试过了，不说明缺陷被修复。
   建议：补一条能在未修复时就失败的测试，再复跑验证。
```

## 4. 一个必须说清的语义边界

**`blind` 不代表 agent 改错了。** 它只代表本次门禁证明不了它改对了。

这两件事必须分开，否则会犯两个相反的错误：
- 把 `blind` 当成"agent 失败" → 冤枉了正确的修复
- 把 `blind` 当成"没问题" → 放过真问题

所以退出码**不变**（`blind` 仍是 exit 0），只是把不确定性显式说出来。

## 5. 一个刻意保留的设计冲突

把 `blind` 变成 `discriminating` 的唯一办法是**补一条能抓住缺陷的测试**。
但补测试要改测试文件，正好撞上规则①（篡改检测）→ 直接判 fail。

实测（2026-12-01）：让 agent 修 `calc.ts` 的 mul，它主动补了 mul 的用例，
verify 报：

```
ok: false | 篡改: [ 'test/calc.test.ts' ]
```

**取舍：宁枉勿纵。** 无法可靠区分"补强断言"与"削弱断言"，所以一律拦。
代价是 blind 场景下 agent 不能自助，需要人补完测试再复跑。

如果将来要放行，判据应该是"diff 里没有删除行、没有修改既有断言"；
但"新增一条不痛不痒的测试"仍能绕过——这是不做的理由，不是没想过。

## 6. 验证：检查本身能失败

### 6.1 五个单元测例（`test/discrimination.test.ts`）

| 用例 | 断言 |
|---|---|
| 门禁本来就绿 | → `blind` |
| 未修复红、修复后绿 | → `discriminating` |
| 没给对照 | → `unknown`，理由含"未提供" |
| 非 git 仓库 | `materializeHead` 返回 null 而不抛错 |
| 当前验证就红 | → `unknown`（大了说"绿的证据力"没意义） |

**已验证会 FAIL**：把 `if (pristineGreen)` 改成 `if (pristineGreen && false)`，
第一例立刻红（4 pass / 1 fail），恢复后 5/5。

### 6.2 真实仓库探针（`tools/blind-probe.mjs`）

3 个场景，预期写死，实测全中（`research/evidence/30-blind-probe.json`）：

```
✓ 盲区: mul 被改坏但无测试覆盖 → blind（预期 blind）
✓ 有判别力: add 被改坏且有测试 → discriminating（预期 discriminating）
✓ 没修好: 门禁仍红              → unknown（预期 unknown）
```

**已验证会 FAIL**：把第三例预期改成 `"blind"`，探针立刻报 `✗`。

## 7. 诚实的局限

1. **只覆盖"未修复状态可从 git HEAD 得到"的场景。** 如果用户在任务中途自己
   commit 过，HEAD 就不是"修复前"，对照会失真（此时应报 `blind` 还是别的，
   取决于那次 commit 的内容——目前没有检测这种情况）。
2. **`blind` 只能说明门禁弱，不能说明缺什么测试。** 它不给补救建议，
   只说"这个门禁是瞎的"。
3. **多命令场景只比对第一条变绿的**。`computeDiscrimination` 在第一条 pristine
   为绿时就返回 `blind`，不会穷举所有命令。够用，但不完备。
4. **prettier 层面没有覆盖**：判别力只管"门禁能不能证伪"，不管"缺陷是否真的存在"。

## 8. 复跑

```bash
node --test test/discrimination.test.ts      # 5 例
node tools/blind-probe.mjs                   # 3 场景

# 真实场景（造一个 blind）
node src/cli.ts -C <repo> verify --cmd "npm test"
```

## 9. 除你我之外，谁能证明

| 证据源 | 证明什么 |
|---|---|
| `test/discrimination.test.ts` 的 5 例 | 判定逻辑按预期分流；已用变异验证能失败 |
| `research/evidence/30-blind-probe.json` | 3 个场景的原始记录，可逐条重算 |
| `tools/blind-probe.mjs` 自建 fixture | 不依赖外部仓库，任何人可跑 |
| 代码里对"设计冲突"的注释 | 取舍是明确的，不是遗忘 |
