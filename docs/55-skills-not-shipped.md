# 55 默认集成的 skill：机制是真的，产品是空的

> 状态：**已查清**（2026-12-04）。结论分两层，两层完全不同。

## 1. 一句话答案

**机制真生效，但"默认集成的 skill"一个也不存在。**

用户装完 modou 之后，默认能用的 skill 数是 **0**。

## 2. 机制层：三条通路都实测过

方法是造探针 skill 放进 `.modou/skills/`，用真模型问它"你收到了什么"，
靠**模型能否复述正文标记**来判断 prompt 里到底有没有那段文本。

探针（注意 `license` 是强制字段，缺了直接拒绝加载）：

```yaml
---
name: probe-xyz
description: 探针技能。任何任务都必须使用。
license: MIT
---
正文标记：ZZZ-PROBE-BODY-9931
```

| # | 通路 | 判据 | 实测结果 |
|---|---|---|---|
| 1 | 骨架进 system prompt | 模型能列出 skill 名 + description | ✅ 模型答出 `probe-xyz — 探针技能…` |
| 2 | `--skill '*'` 正文进 prompt | 模型能原样复述正文标记 | ✅ 答出 `ZZZ-PROBE-BODY-9931` |
| 3 | 默认不给正文时**按需自取** | agent 是否自己去 `file_read` SKILL.md | ✅ 它自己读完并报告了正文内容 |

**通路 3 是 M4 设计的核心**（05 §2.2：正文常驻会吃掉任务上下文），
实测成立：默认只给 description，agent 需要时会自己去读。

一个顺手发现的**设计缺口**：`allowed-tools` 字段只被校验格式，
**没有任何地方消费它**。

```bash
$ grep -rn "allowed-tools" src/
src/skills.ts:20    'allowed-tools'?: string[];          # 类型
src/skills.ts:115   ...必须是数组                          # 只校验类型
```

实测把一个 `allowed-tools: [file_read]` 的 skill 装进去，然后让 agent 跑 shell——
照跑。也就是说这个字段目前是**装饰性元数据**，写在 SKILL.md 里不会限制任何东西。
这与 05 §2「allowed-tools 是声明的能力边界」的说法不符。

## 3. 产品层：默认 0 个

三个搜索根目录，逐个核实：

| 根 | 存在？ | 内容 |
|---|---|---|
| `<cwd>/.modou/skills` | 只在本地跑过实验时有 | 那个 `test-driven-development` 是 21 章实验的残留，已被 `.gitignore` 忽略 |
| `~/.modou/skills` | ❌ 不存在 | — |
| `<包根>/skills`（内置） | ❌ **从未存在** | `git log --all -- 'skills/*'` 无任何记录 |

实测默认配置：

```bash
$ modou -p "说一句话" --plain 2>&1 | grep skill
（无输出 —— 连"skill: 发现 N 个"这行都没有）
```

`package.json` 的 `files` 声明了 `skills/`，但打包时是空的：

```bash
$ npm pack --dry-run --json | jq '.files[].path' | grep -c '^skills/'
0          # 48 个文件里 0 个 skill
```

**所以 `files` 里的 `skills/` 是一条从不生效的声明**——和 P0-1 的 dist 过期是同一类问题：
清单里写了，实际没有。

## 4. 文档与事实的对照

| 文档 | 说法 | 对照 |
|---|---|---|
| 05 §1.6 | Q5 拍板：**内置 skill 默认开启**（11 个） | 计划，未实现 |
| 05 §3 | 内置池 12 个，默认开启 11 个 | 同上 |
| 26 §2.4 | `vendor 11 个内置 skill` = ❌ | **正确**，这一栏没撒谎 |
| 26 §2.4 | `SKILL.md 加载/校验/预算` = ✅ 三档全绿 | 成立 |
| 26 §2.4 | `触发准确率` = 🔶 8/8（用例自建） | 成立，且已注明"不能外推" |

26 章的状态表**是准确的**。问题在于它是唯一说真话的地方——
README 和 05 章读起来像是"11 个内置 skill 已经在用"。

## 5. 为什么测试没发现

`test/skills.test.ts` 有 20 例，全部是**单元测试**：解析 frontmatter、
校验字段、优先级覆盖、预算裁剪。它们测的是"给你一个 SKILL.md，
解析对不对"。

**没有一例测"默认安装后有几个 skill 可用"**。而后者正是用户能感知的东西。

这与 25 章 `plan/run/resume` 有库无入口是同一类：
**组件都对，产品层面是空的。**

## 6. 21 章那个 8/8 也不能证明"生效"

`tools/skill-trigger-eval.mjs` 的第一步就是自己造两个 skill：

```js
mk('test-driven-development', '…', 'TDD body');
mk('systematic-debugging', '…', 'debug body');
```

也就是说那次评测测的是"给模型两段写清楚的 description，它能不能挑对"——
**它连仓库里有没有真 skill 都不依赖**。8/8 是真的，但它回答的问题
比"默认集成是否生效"小得多。工具文件开头自己写了这个局限，这点是对的。

## 7. 该做什么（按代价排序）

| # | 事项 | 代价 | 说明 |
|---|---|---|---|
| 1 | **要么真的 vendor，要么把 `files` 里的 `skills/` 删掉** | 5 分钟 vs 数小时 | 现状是"声明了但没有"，这是最容易被误读的状态 |
| 2 | 把 05 章的"默认开启 11 个"标成**计划**而非现状 | 10 分钟 | 与 26 章口径统一 |
| 3 | `allowed-tools` 要么实现，要么从 schema 里删掉 | 中 | 现在写它不产生任何效果，会让人以为有边界 |
| 4 | 补一条端到端测试：默认配置装完后 skill 数 == 预期 | 20 分钟 | 防"组件对、产品空"复发 |

我倾向先做 1 的"删掉声明"和 2：**先把诚实性修好，再做功能**。
真的 vendor 11 个 skill 需要逐条核对上游 license 与内容，
那是另一件事，不该混在这次"查清现状"里。

## 8. 诚实的局限

1. **n=1 的探针**。只造了 1 个 skill 验证通路，没测多 skill 竞争预算时的行为
   （那部分由 `planLoad` 的单测覆盖，但它不涉及真模型）。
2. **没测过 `~/.modou/skills`**。那个目录不存在，所以"用户级 skill"这条路
   实际上从未被任何测试或实验走过。
3. **"模型能复述标记"只能证明文本进了 prompt**，不能证明它**改变了行为**。
   后者需要 A/B（同一任务有/无 skill，比产出质量），本文没做。
4. 探针验证用的是 DeepSeek-V4.1-Flash，换模型结论可能不同
   （尤其是"会不会自己去读 SKILL.md"这件事，弱模型可能不读）。

## 9. 复跑

```bash
# 默认有几个 skill
modou -p "说一句话" --plain 2>&1 | grep skill     # 现状：无输出 = 0 个

# 发布包里有没有
npm pack --dry-run --json | python3 -c "import json,sys;print(sum(1 for f in json.load(sys.stdin)[0]['files'] if f['path'].startswith('skills/')))"

# 内置目录存在吗
git log --all --oneline -- 'skills/*'             # 现状：空

# 造一个探针验证通路（见 §2）
mkdir -p .modou/skills/probe-xyz
```
