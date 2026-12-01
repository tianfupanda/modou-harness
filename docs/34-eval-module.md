# 34 eval 模块：统计口径的单一来源

> 状态：**已完成**（2026-12-01）。对应设计文档里未实现的 `eval` 模块。
> 复跑：`npm run check`

## 1. 问题不是"代码重复"

一开始我以为要做的是把重复的 Wilson 实现抽成一个函数。查下来发现不是。

真实的问题是**三个更实质的东西**：

| # | 问题 | 后果 |
|---|---|---|
| 1 | 同一个实验在不同脚本里报不同口径 | 读者无从判断哪个可信 |
| 2 | 点估计没有置信区间 | `3/3` 和 `40/40` 在输出里长得一样 |
| 3 | 阈值散落各处 | 改一处漏一处，无人知道"当前判定标准是什么" |

第 2 条最危险：`3/3 = 1.0` 看起来完美，Wilson 下界只有 **0.439**。
只看 `rate` 会把"没观察到失败"读成"稳定"。

## 2. 实测证据：三个脚本三种口径

```js
// tools/blind-eval.mjs / blind-attribution.mjs —— 一份 Wilson（数学一致）
const wilson = (k, n) => { ... };

// tools/m1-real-eval.mjs —— 另一份 Wilson（格式不同，数学一致）
const wilson = (k, n) => { ... };

// tools/m1-eval.mjs —— 裸比例，没有区间
rate: valid.length ? +(passed / valid.length).toFixed(3) : null,
```

前两个只是重复；**第三个是质量问题**：同样是"10 个任务里过了 8 个"，
`m1-eval` 报 `rate: 0.8`（无区间），`m1-real-eval` 报 `rate: 0.8, wilson95: [...]`。
下游拿这两份 JSON 对比时，会把"口径不同"误读成"结果退化"。

阈值也一样散：

```
0.8  → calibrate-threshold.mjs:101, m1-real-eval.mjs:209, m1-eval.mjs:171
0.95 → graph-correctness.mjs:164,166  （precision）
0.85 → graph-correctness.mjs:165,167  （recall）
```

## 3. 做法：增补，不重构

`verdict()` 已被 6 个脚本依赖，动它风险大。所以**新增**两个函数，不动旧的：

```js
// tools/lib.mjs
export function wilson95(k, n)                 // Wilson 区间；0 样本返回 null
export function proportion(k, n, threshold)    // 三件套一次给全
```

`proportion` 返回：

| 字段 | 含义 |
|---|---|
| `rate` | 点估计 |
| `wilson95` | 置信区间——**没有它，rate 就是不可判断的点估计** |
| `meets` / `verdict` / `detail` | 达标判定（复用 `verdict`，防空真） |
| `smallSample` | `n < 10` 时为 true |
| `caution` | 小样本时的具体警告文案 |

### 3.1 为什么 `smallSample` 阈值取 10

不是拍的。Wilson 下界随 n 的变化：

| n（全过） | Wilson 下界 |
|---:|---:|
| 3 | 0.439 |
| 7 | 0.646 |
| 10 | 0.722 |
| 40 | 0.911 |

n=3 时下界 0.439——**说"过了一半以上"都勉强**。n=10 时 0.722 才算勉强能说"大概率"。
所以 10 是"点估计开始有点意义"的门槛，不是统计学的硬线。

## 4. 四个脚本的改动

| 脚本 | 改动 |
|---|---|
| `blind-eval.mjs` | 删掉自带 Wilson，改 `const wilson = wilson95` |
| `blind-attribution.mjs` | 同上 |
| `m1-real-eval.mjs` | 删掉自带 Wilson；`perTask` 与 `overall` 都改走 `proportion`；门槛提为常量 `THRESHOLD` |
| `m1-eval.mjs` | **新增 `wilson95` / `smallSample` / `caution` 字段**（原来只有裸 rate） |

`m1-eval.mjs` 的改动前后对比（同一份数据）：

```
改前: { rate: 1, threshold: '≥80%', meets: true }
改后: { rate: 1, wilson95: [0.439, 1], smallSample: true,
        caution: 'n=3 太小，点估计 3/3 不足以支撑"稳定"的结论', meets: true }
```

## 5. 新增 lint 规则 #18 与 #19：防止口径再漂回去

```js
check('评测脚本的通过率统一走 lib.mjs', () => {
  // 自己实现 Wilson：z 常数 + Wilson 特征式同时出现
  if (/1\.9599\d*/.test(src) && /wilson|Math\.sqrt\(\s*p\s*\*\s*\(1\s*-\s*p\)/i.test(src)) ...
  // 裸比例：算 rate 但既没 wilson95 也没 proportion
  if (/\bpass(ed)?\s*\/\s*[a-zA-Z_$][\w$]*\.length/.test(src) && !/wilson95|proportion/.test(src)) ...
});
```

**已验证会 FAIL**：把 `blind-eval.mjs` 的 `const wilson = wilson95` 改回自带实现，
规则立刻报 `自己实现了 Wilson`；恢复后 18/18。

### 5.1 规则第一版误报了

第一版只查 `1.9599` 常数。结果 `power-longrun.mjs` 被误判——它也用 1.96，
但那是**功效分析**（sample size 计算），不是置信区间。

修法：要求 z 常数**和** Wilson 特征式同时出现。
功效分析里没有 `p * (1 - p)` 那个方差项。

这个误报本身有意义：**"用了同一个常数"不等于"在做同一件事"**。
规则判据必须落在"这件事是什么"，不是"出现了什么字"。

## 6. 测试：4 个新用例，已验证能失败

| 用例 | 断言 |
|---|---|
| 与教科书值一致 | `wilson95(3,3) === [0.439,1]`、`wilson95(7,7) === [0.646,1]` |
| 区间必须在 [0,1] 内 | 7 组 (k,n) 全覆盖，含 0/n 和 n/n 两个退化端点 |
| n 小必须标 smallSample | 3/3 → `smallSample: true` + 有 caution；30/40 → false |
| 0 样本三字段一致 | `rate/wilson95` 为 null，`meets: false`，`verdict: NO_VALID_SAMPLES` |

**已验证会 FAIL**：把 Wilson 的校正项删掉（`s = z * sqrt(p(1-p)/n)`），
「教科书值」和「smallSample」两例立刻红（10 pass / 2 fail），恢复后 12/12。

顺带：`npx tsc --noEmit` 报 `ci is possibly null`——TS 抓到我测试里没处理 null 分支。
类型系统在这里当了一次免费 review。

## 7. 诚实的局限

1. **只统一了"比例类"指标。** `graph-correctness.mjs` 的 precision/recall 仍是
   裸数值 + 硬编码阈值，没走 `proportion`。那些是"两个指标的联合判定"，
   语义不同（两个都过才算过），不能直接套。
2. **阈值常量只提到了 `m1-real-eval` 内部。** 跨脚本仍各自定义 0.8，
   没有全局配置。理由是：不同实验的合理门槛本来就不同，强行统一反而错。
3. **`smallSample` 的 10 是经验值**，不是统计推导。它只用来触发警告文案，
   不参与 `meets` 判定——所以不会因为样本小就判失败。
4. **没做 `eval` 设计文档里的其它内容**（如基准套件管理、跨模型对比）。
   本次只做了"统计口径统一"这一件，因为它是其它一切的前提。

## 8. 复跑

```bash
node --test test/harness.test.ts        # 12 例，含 4 个新增
node tools/lint-harness.mjs             # 19 条规则

# 看两个脚本现在口径一致
node tools/m1-eval.mjs --tasks 1 | grep -E 'rate|wilson'
node tools/m1-real-eval.mjs --tasks 0 | grep -E 'rate|wilson'
```

## 9. 除你我之外，谁能证明

| 证据源 | 证明什么 |
|---|---|
| Wilson 公式用教科书值校验（3/3 → 0.439） | 实现没写错，任何人可对照标准表 |
| `tools/lib.d.mts` 的类型声明 | 接口是显式的，调用方不会误用 |
| lint 规则 #18 与 #19 | 口径不会悄悄漂回去；已实测能 FAIL |
| 改动前后同一份数据的对比（§4） | 变化是可见的，不是"我觉得更好了" |