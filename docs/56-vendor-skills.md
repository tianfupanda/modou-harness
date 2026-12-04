# 56 vendor 内置 skill：15 个进仓，5 个默认开启

> 状态：**已落地并实测**（2026-12-04）。55 章查出"默认 0 个"，本章把它补上。
> 一章写完：从 0 → 15 个可用、5 个默认，以及**触发率实测只有 1/3** 这个不体面的数字。

## 1. 一手材料

不再照 05 章的估算走（那份预算假设在 21 章就被证明是错的）。这次直接取上游：

```bash
git clone --depth 1 https://github.com/obra/superpowers.git
git rev-parse HEAD   # 22f0b463e7a5e579904dd6211a520321035526f7  (v7.0.2, 2026-11-03)
head -3 LICENSE      # MIT License / Copyright (c) 2025 Jesse Vincent
```

实测事实（全部来自上面的 clone，不是转述）：

| 项 | 实测 |
|---|---|
| skill 数 | **15**（05 章说 12 池 / 11 默认，与上游对不上） |
| SKILL.md 合计 | 140 KB |
| 含辅助文件的全目录 | 425 KB（65 个 .md + 3 个 .sh + 若干脚本） |
| 骨架合计 | **877 token**（15 个） |
| 正文合计 | 39,862 token |
| license | MIT，随包带 `skills/LICENSE.obra-superpowers` |

## 2. vendor 前必须补的三件事（否则直接用不了）

### 2.1 上游 15/15 都缺 license 字段 → 我们的校验器全部拒绝

直接拷过来喂 `loadSkill`：

```
❌ brainstorming             1 error / 2 warn
❌ test-driven-development    1 error / 2 warn
…（15 个全部 1 error / 2 warn）
汇总：15 个会被拒绝加载（error），0 个有警告
```

原因是 `validateMeta` 把 `license` 缺失判成 **error**（合规强制），
`metadata.source` / `metadata.commit` 缺失判 warn。

所以 vendor 不是 `cp -r`。每个文件补三行，**其余内容逐字不改**：

```yaml
license: MIT
metadata: { source: obra/superpowers, commit: 22f0b463e7a5e579904dd6211a520321035526f7 }
```

补完实测：**15 个发现 / 0 error / 0 warn**。

### 2.2 一个自己踩的坑：YAML 引号

第一版写的是 `commit: "22f0b46..."`（带引号）。我们的 frontmatter 解析器
**不剥引号**，于是 `metadata.commit` 的值是 `"22f0b46..."`——含两个引号字符，
不是 40 位 sha。这条被测试抓住了（`commit 不是 40 位 sha`），改成不带引号。

**这是"补元数据"这件小事里唯一需要动脑的地方**：写得像 YAML 不代表解析得对。

### 2.3 05 章的 description 假设不成立

05 章说上游 SKILL.md 的 description 是"长指令文本（含 TRIGGER/SKIP）"。
实测 15 个的 description 长度 **79–375 字符**，是**一句话触发条件**：

```
test-driven-development   79 字  Use when implementing any feature or bugfix, before writing implementation code
brainstorming            215 字  You MUST use this before any creative work - creating featu…
```

两者都能被我们的校验器接受（阈值 40 字），但这说明 05 章当年是**按想象写的**，
又一次印证原则 2。

## 3. 骨架预算：600 装不下 877

`planLoad` 的骨架预算是 600 token，而 15 个合计 877。**必须选**。

关键发现：`planLoad` 原本是"按顺序塞到预算满为止"，**没有优先级概念**。
于是哪些进骨架取决于目录遍历顺序——等于随机。实测对比：

| | 骨架 | 进骨架的 |
|---|---|---|
| 不排序 | 588 token | `verification-before-completion` **被挤出**，进的是 `diagnosing-superpowers` 这类大块头 |
| 加 `defaultEnabled` 排序 | 599 token | 默认 5 个全部进入 |

改法：`BudgetConfig.defaultEnabled?: string[]`，在塞骨架前按清单顺序重排
（稳定排序，同优先级内保持原序，所以"项目级覆盖用户级"的语义不变）。

默认 5 个（约 450 token，留余量给将来）：

| skill | 骨架 | 为什么选它 |
|---|---:|---|
| test-driven-development | 38 | 实现类任务最通用 |
| systematic-debugging | 40 | 修 bug 最通用 |
| verification-before-completion | 81 | 直接对冲 07 章"agent 自称完成" |
| requesting-code-review | 45 | 交付前自查 |
| brainstorming | 74 | 需求模糊时先想清楚 |

**没进默认的 10 个**，其中 3 个是**故意**排除的——它们的正文会让 agent 去跑
`scripts/` 下的 bash，与 05 §2「默认包零子进程」冲突：

```
executing-plans              → scripts/task-start, scripts/task-done
subagent-driven-development  → scripts/sdd-workspace 等 4 个
writing-skills               → 附带 render-graphs.js
```

这 3 个仍可 `--skill executing-plans` 显式激活。

## 4. 让"触发"可观测：新增 `skill_use` 工具

### 4.1 为什么必须有

先做了个判别实验：同一个修 bug 任务，有 skill 和**完全禁用 skill**（把 `skills/` 临时改名）
两条臂——**都做对了**，`tool_calls` 一模一样，证据包里没有任何 skill 痕迹。

也就是说：不装这个东西的话，"skill 生效了吗"这个问题**根本无法回答**。
而 26 章第三档要求"能用必须有可复核证据"。

### 4.2 实现

新增一个只留痕、零副作用的工具：

```ts
{ name: 'skill_use', description: '当你决定采用某个 skill 的方法论时调用，声明用了哪个。
    不改任何东西，只为留痕（事后可复核）。任务不匹配任何 skill 时不要调用。' }
```

它写进 `ctx.skillsUsed` → `RunResult.skillsUsed` → 证据包 `skills_used: string[]`。

**刻意不自动判定**：没有让 harness 去猜"这次算不算用了 skill"。
信噪比不可控的自动判定，比没有判定更糟——它会产生看起来精确的假数据。

## 5. 实测：触发率 1/3，这是必须说清的数字

用**全局安装的真实二进制**（`/tmp/gi4/bin/modou`）跑，不是源码目录：

### 5.1 简单任务：修一个 `a-b` → `a+b`

| 次 | skills_used |
|---|---|
| 1 | `['systematic-debugging']` |
| 2 | `[]` |
| 3 | `[]` |

**触发率 1/3**。

### 5.2 复杂任务：实现表达式求值器（3 个测试）

```
⏺ skill_use(name: test-driven-development, why: 已有三个失败用例，要实现 parseExpr/evalExpr 让它们通过)
skills_used: ['test-driven-development']
```

任务完成且 3/3 测试通过（改了 52 行）。

### 5.3 怎么解读

- **触发是有条件的，不是每次都装样子**。这本身是好事——如果每次都说"我用了 TDD"，
  那才是噪声。
- 但 **1/3 明显偏低**，说明要么 description 的匹配还不够强，
  要么模型倾向于"这题太简单不值得走方法论"。
- **没有做 A/B**：没验证"触发了的那次产出是否更好"。所以现在能说的只有
  "会被触发且可观测"，**不能说"频繁触发带来更好结果"**。

这一条按 26 章口径只到**第二档（CLI 已接入）**，不是第三档。

## 6. 补的测试（3 条，都做过变异验证）

| 测试 | 守什么 | 变异 |
|---|---|---|
| 每个内置 skill 必须有可追溯的 license + 40 位 sha | vendor 来的东西能复现 | 删 license → 红；改占位 commit → 红 |
| 默认开启的 5 个必须真的进得了骨架 | "默认开启"唯一有意义的判据 | 加 `executing-plans` 进清单 → 红 |
| 默认清单不能依赖 `scripts/` | 零子进程承诺 | 同上 |

**第二条踩过一个坑**：初版把 `DEFAULT_ENABLED` 在测试里**又写了一份**，
于是把 `executing-plans` 加进 cli 的清单时测试照样绿——因为它看的是自己的副本。
改成从 `src/cli.ts` 正则读清单才真正守住。这类"测试守着自己的影子"比没有测试更糟：
它给人已经守住了的错觉。

## 7. 体积

| | 实测 |
|---|---|
| `skills/` 进包 | 81 个文件，427 KB |
| npm 包（压缩） | 367 KB |
| npm 包（解压） | **1002 KB** |

**刚好卡在 05 §2 的"< 1MB"线上**（1002 KB > 1024 KB 还差一点，但余量几乎为零）。
再加 skill 就必须同时决定：提预算，还是把辅助文件做成按需下载。

## 8. 诚实的局限

1. **触发率只有 1/3**，n=3 的简单任务 + n=1 的复杂任务。样本极小，
   1/3 这个数本身的不确定性很大（Wilson 95% 区间约 0.06–0.79）。
2. **没做 A/B**，所以"触发"是否等于"更好"未知。
3. **没验证 skill 的正文是否被遵循**。`skill_use` 只证明模型**声明**用了，
   不证明它真的按 TDD 先写测试。要验这个得看轨迹里有没有"先写测试"的动作。
4. **没验证弱模型**。全部实测用的是 DeepSeek-V4.1-Flash。更弱的模型可能
   既不触发、也不会自己去读 SKILL.md。
5. **10 个非默认 skill 的正文没有逐条读过**，只验证了能被加载。

## 9. 复跑

```bash
# 15 个都合规
node -e "import('./src/skills.ts').then(async m=>{
  const {discoverSkills}=m; const r=discoverSkills(['./skills']);
  console.log(r.skills.length, r.errors.length)})"      # → 15 0

# 默认 5 个进骨架
modou -p "说一句话" --plain 2>&1 | grep skill             # → 骨架 599 token

# 触发可观测
modou -C <有失败测试的仓库> -p "修好它" --plain
python3 -c "import json;print(json.load(open('<证据包>'))['skills_used'])"
```
