# 21 M4 Skill 系统：用真实上游格式验证，而不是自己的整理稿

> 状态：**M4 Skill 加载器已实现并实测**（2026-11-30）。承接 [05 设计](05-skill-system.md)。
> 结论先行：**加载器能处理真实上游格式，但 05 章的三条预算假设与真实生态不符。**

> **状态口径**：本章的"已实现"按当时口径指**库已实现**（代码存在 + 单测通过）。
> 是否已接入 CLI、是否端到端验证过，以 [26 实现状态口径](26-implementation-status.md) §2 为准。


## 1. 方法：先读原始素材，不读整理稿

05 章写的是"SKILL.md frontmatter 有 6 个规范字段"，并给了一个示例。
但示例是**我们自己编的**。按验证原则 2，先拿真实上游的 SKILL.md 看：

```
https://raw.githubusercontent.com/anthropics/skills/main/skills/claude-api/SKILL.md
https://raw.githubusercontent.com/anthropics/skills/main/skills/canvas-design/SKILL.md
https://raw.githubusercontent.com/anthropics/skills/main/skills/algorithmic-art/SKILL.md
https://raw.githubusercontent.com/anthropics/skills/main/skills/brand-guidelines/SKILL.md
https://raw.githubusercontent.com/anthropics/skills/main/skills/doc-coauthoring/SKILL.md
```

**真实格式与 05 章的示例有三处关键差异：**

1. **`description` 是长指令文本，不是一句话摘要。**
   `claude-api` 的 description 有 700+ 字，写成"TRIGGER — read BEFORE opening the target file whenever: ..."
   "SKIP only when another provider is being worked on" —— **它本身就是触发规则**。
   05 章示例写的是"在写实现前先写失败测试，红-绿-重构"，这种摘要不足以让模型判断何时不用。

2. **`description` 用 `|-` YAML 块标量**（多行保留换行），不是单行字符串。
   这要求 frontmatter 解析必须支持块标量，否则会解析失败或截断。

3. **`license: Complete terms in LICENSE.txt`** —— license 是**文件引用**，不是 SPDX 标识符。

## 2. 实现（`src/skills.ts`，251 行）

预算 300 行，实际 251。只做三件事：

| 能力 | 实现 |
|---|---|
| 发现 | 多根目录，roots 按优先级从高到低传，先出现的同名胜出 |
| 校验 | `name`/`description`/`license` 为 error（拒绝加载）；缺 `metadata.source/commit` 为 warn |
| 装载 | 骨架只放 `name + description`；正文**默认不装**，需 `--skill` 显式激活 |

### 2.1 不用 YAML 库

05 §2.2 要求零依赖，而完整 YAML 解析器 100KB+。实现了安全子集：
标量、`|`/`|-`/`>` 块、`[a,b]` 内联数组、`{k: v}` 内联映射。

**子集外的写法不静默吞掉**——抛 `NO_FRONTMATTER` 让用户改写。
实测这个子集覆盖了下载的 5 个上游 skill 中的 4 个（第 5 个因缺 license 被拒，见 §3）。

### 2.2 一个危险的默认值被测试抓出

初版 `active` 缺省时装载**全部**正文。而我在同一份代码里写着"缺省 = 不装载任何正文"。

这是最危险的一类 bug：**代码与声称的行为相反，且不报错**。它会让预算静默失效——
每次会话都把全部 skill 正文塞进上下文。

修法：`active` 缺省 = 不装；显式传 `'*'` 才全装。用测试钉死。

## 3. 真实数据推翻了 05 章的三条假设

用下载的 5 个上游 skill 实测：

| 假设（05 §2.2） | 真实数据 | 判定 |
|---|---|---|
| 单 skill 正文 ≤ 2K token | 4 个里 **3 个超标**：3,305 / 5,523 / **29,704** | ❌ |
| 骨架 ≤600 token 容纳 8–10 个 | 4 个就用掉 **570 token**（约 140/个）→ 8–10 个需 1,120–1,400 | ❌ 超 2 倍 |
| license 字段可用于合规 | `doc-coauthoring` **没有 license** → 按规则拒绝加载 | 🔶 规则正确但会拒掉真实 skill |

### 3.1 这意味着什么

**05 章的预算是按"自研短 skill"估的，不是按真实生态估的。**

如果直接 vendor 上游 skill：

- `claude-api` 一个就要 29,704 token，是单条预算的 **15 倍**
- 默认 11 个内置 skill 的骨架需要约 1,540 token，超 600 预算 **2.5 倍**
- `doc-coauthoring` 这类缺 license 的会被拒绝——合规规则是对的，但会让可用池变小

### 3.2 实测的预算执行结果

```
骨架用量: 570 token（预算 600）✅
正文用量: 548 token（只装了 brand-guidelines）
被排除:
  - algorithmic-art → 单 skill 正文 5523 token 超过 2000
  - canvas-design   → 单 skill 正文 3305 token 超过 2000
  - claude-api      → 单 skill 正文 29704 token 超过 2000
```

**预算机制本身工作正常**（该拒的都拒了、该装的装上了），
问题在于预算值与真实 skill 的体量不匹配。

## 4. 触发准确率实测：8/8，但有重要局限

05 §7 M4 退出标准：触发准确率 ≥90%。

设计：给模型 skill 骨架（name + description），给一条任务描述，
问"该用哪个 skill，都不匹配答 none"。8 条用例覆盖两类 skill × 正例/反例：

| 任务 | 期望 | 实际 |
|---|---|---|
| 为 add 函数补测试然后实现 | TDD | ✓ TDD |
| 测试挂了但不知道原因 | debugging | ✓ debugging |
| 已知是 `a-b` 写成 `a+b`，直接改 | none | ✓ none |
| 模块没测试，先写测试再实现 | TDD | ✓ TDD |
| 跨 3 个文件的调用链断了 | debugging | ✓ debugging |
| 改 README 错别字 | none | ✓ none |
| 加边界测试并让它通过 | TDD | ✓ TDD |
| CI 偶发失败，本地复现不了 | debugging | ✓ debugging |

**8/8 = 100%，超过 ≥90% 门槛。**

### 4.1 这个 100% 不能怎么用

**用例是我自己写的，不是第三方标注集。** 所以它只证明：

> ✅ "当 description 写得足够清楚（含何时用/何时不用）时，模型能正确判断"

它**不能**证明：

> ❌ "在真实任务流中会被正确触发"

后者需要从真实会话日志里抽样标注。这个区别很重要——
一个自建用例集上的 100% 是最容易被误引用的数字。

`tools/skill-trigger-eval.mjs` 在输出里固定打印这条警告，并把 caveat 写进 JSON。

## 5. 与 session 的接线

- skill 段放在系统提示**末尾**（动态内容不进稳定前缀，否则打掉 prompt cache，见 06 §3.6）
- 默认只出骨架；`--skill a,b` 激活正文，`--skill '*'` 全装
- 装载失败不打挂主流程（`skill 加载异常（不影响主流程）`），但要打印原因

实测：
```
$ node src/cli.ts -C . -p "..." --plain
skill: 发现 1 个，骨架 29 token，正文 0 个（0 token）

$ node src/cli.ts -C . -p "..." --plain --skill test-driven-development
skill: 发现 1 个，骨架 29 token，正文 1 个（82 token）
```

## 6. 诚实的局限

1. **没 vendor 任何上游 skill**。05 §3 列的 11 个内置 skill 一个都没进仓——
   因为 §3 已经证明它们的体量与预算不匹配，直接 vendor 会让预算失效。
   当前仓里只有 1 个自写的 `test-driven-development` 作为格式样例。
2. **触发准确率的用例是自建的**（§4.1）。
3. **没测"有 skill vs 无 skill 的实际增益"**。05 §7 要求"≥10 个百分点才保留"，
   这需要 A/B，本轮没做。
4. **`allowed-tools` 只校验不执行**。skill 声明的工具白名单没有接入 `toolsFor()`——
   接进去会让"skill 不能提权"这条规则真正生效，但也会引入角色 × skill 的权限矩阵，
   属于下一步。
5. **没做远程 registry**（05 §2.2 明确默认关，本轮不做）。

## 7. 对 05 章的修正建议

| 原口径 | 建议改为 | 依据 |
|---|---|---|
| 单 skill 正文 ≤2K token | **按真实 skill 重估**：中位 3.3K、最大 30K。建议改为"≤4K，超过则截断+索引" | §3 |
| 骨架 ≤600 token 容纳 8–10 个 | **600 token 只够 4 个**。建议改为"≤4 个常驻，其余按角色装载" | §3 |
| 内置 11 个默认开启 | **不可能**：11 个骨架约 1,540 token，且 3/4 的正文超预算 | §3 |

## 8. 复跑

```bash
npm test                              # 184 例（含 skills 18 例）
node tools/skill-trigger-eval.mjs     # 触发准确率（会打印局限警告）
```

## 9. 除你我之外，谁能证明

| 证据源 | 证明什么 |
|---|---|
| 上游 `anthropics/skills` 的真实 SKILL.md | 格式不是我们编的 |
| `test/skills.test.ts` 里照抄真实结构的两份 fixture | 解析器能吃真格式 |
| `research/evidence/21-skill-trigger.json` | 每条判断的原始记录，可重算 |
| 预算实测输出 | 该拒的拒了、该装的装上了 |