# 57 allowed-tools：从装饰性字段到真预授权

> 状态：**已实现并三臂实测**（2026-12-04）。补 55 章记下的最后一项。

## 1. 先去一手规范，别照自己写的做

55 章发现这个字段只被校验类型、没有任何消费者。当时我写的是
「`allowed-tools` 缺省继承角色工具集；skill **不能提权**」——**方向是反的**。

一手材料在 `anthropics/skills` 的 `spec/skill-authoring.md`（git clone 拿到的，
不是转述）。原文两个可选字段之一：

> `allowed-tools`
> — A list of tools that are **pre-approved to run**
> — Currently only supported in Claude Code

**pre-approved = 放宽**，不是收紧。而且当前只有 Claude Code 支持——这解释了
为什么上游 obra/superpowers 的 15 个 skill **一个都没用这个字段**（实测 `grep` 命中 0）。

顺带一个方法论教训：这份 spec 在仓库里已被迁到 `agentskills.io`（原文只剩一行跳转链接），
而那个站点从本机取不到。最后是从 **git 历史里拆分前的版本**拿到的：

```bash
curl -sS "https://api.github.com/repos/anthropics/skills/git/trees/be229a5d?recursive=1"
# → spec/skill-authoring.md 与 spec/skill-client-integration.md（拆分后的两份）
```

**"官方文档在 X"这句话本身要验证**——链接还在，内容已经搬走了。

## 2. 两条硬规则

实现前先把语义定死，否则很容易做成"限制"，那是另一个东西：

### 规则 1：只能放宽，不能收窄

装一个 skill 不能是降权操作。若实现成"取交集"，一个只声明 `file_read` 的 skill
会让 agent 失去 `shell`——那是把"预授权"误读成"限制"的直接后果。

实现方式：`preApproved` **只被两个消费点读**，且都是"放行"方向：

| 消费点 | 预授权前 | 预授权后 |
|---|---|---|
| shell 白名单 | 非白名单命令被拒 | `allowed-tools: [shell]` → 放行（与 `--allow-shell` 等价） |
| 受保护路径写 | 需要 `--approve path` | `allowed-tools: [file_edit]` → 放行（与 `--approve path` 等价） |

`toolsFor()` **完全不读** `preApproved`，所以工具面本身不变——被 planOnly /
无图裁掉的工具，skill 也拿不到。

### 规则 2：只有激活了正文的 skill 才算

没激活 = 没采用 = 不改工具面。否则任何放进 `.modou/skills` 的 SKILL.md
都能悄悄放宽白名单，而用户根本没让它生效——那等于"放个文件就提权"。

## 3. 三臂实测（真模型、真命令）

仓库 `/tmp/authtest` 里放两个 skill，都声明 `allowed-tools`，任务固定为
`用 shell 执行 tar --version`（`tar` **不在**白名单）：

| 臂 | skill | 声明 | 结果 |
|---|---|---|---|
| 对照 | 不激活 | — | **tar 被拦** |
| 实验 | `shell-needer` | `[shell]` | **tar 放行**（`GNU tar 1.35`） |
| 排除 | `no-narrow` | `[file_read]` | **tar 被拦**（预授权不跨 skill 传染） |

第三臂是关键：它同时证明了两件事——预授权不会因为"装了某个 skill"就全局放开，
以及规则 1 不会被误实现成"取交集后连 echo 都不能跑"（那一臂里 `echo hello-57` 正常执行）。

## 4. 踩的一个坑：ctx 是值拷贝

第一版在 skill 装载处写 `preApproved = set`，shell 分支读到的还是 `undefined`。
症状很有欺骗性：**预授权报告打印出来了，但命令照样被拦**。

原因是 `ctx` 是对象字面量，构造那一刻就把 `preApproved` 的值拷进去了；
之后给同名局部变量重新赋值不会影响 `ctx`。改成回填 `ctx.preApproved = set`。

这类"赋值给了影子变量"的 bug，静态检查抓不到，只有真跑能发现——
这也是我坚持每条改动都要有可观察输出的原因。

## 5. 校验器：从"只看类型"到"查真名"

原来只有一句 `if (!Array.isArray(...)) error`。补了三条：

| 判据 | 为什么 |
|---|---|
| 工具名必须在 `KNOWN_TOOLS` 里 | 拼错（`file-read` vs `file_read`）会静默通过，运行时被当成未知工具忽略 → 防护形同虚设 |
| 空数组是 error | 语义是"预授权不了任何工具"，几乎总是写错的产物 |
| `KNOWN_TOOLS` 必须与 `tools.ts` 一致 | 两边各写一份必然漂移；漂移后合法的 allowed-tools 会被误判成"未知" |

**防漂移测试自己踩了一次**：初版只扫 `export const TOOLS`，漏了 `GRAPH_TOOLS`
（8 个 `modou_*` 在那里面），于是报"多了 8 个不存在的工具"。改成两块都扫。

## 6. 变异验证（3 条，全部能红）

| 变异 | 结果 |
|---|---|
| 撤掉工具名存在性校验 | 25 pass 1 fail |
| `KNOWN_TOOLS` 少写 `skill_use` | 25 pass 1 fail |
| 删掉 CLI 里 `.filter(s => plan.bodies.has(...))` | 26 pass 1 fail |

**第三条第一次没红**，值得记：测试只验了 `planLoad` 的语义，没验 CLI 是否尊重它。
补了一条读 `src/cli.ts` 的断言（"必须按正文已装载过滤"）才真正守住。
这和 56 章"测试守着自己的影子"是同一个病：**断言的对象要和出问题的位置对上**。

## 7. 为什么上游没人用这个字段

实测 obra/superpowers 15 个 skill 全部不声明 `allowed-tools`，而 spec 说
"Currently only supported in Claude Code"。合理的推断（**未验证**）：
这个字段是为了让 skill 主动申请"我需要它、别拦我"，而不是用来限制；
大多数方法论 skill 本身不需要额外权限，所以不写。

我们实现的是"预授权"这一半。**没有实现"限制"那一半**，因为它不在 spec 里——
自造一个 spec 没有的语义会让"内置 skill 可用"变成"内置 skill 不可用"。

## 8. 诚实的局限

1. **`preApproved` 只有 `-p` 单 agent 路径接上了**。`run long` / 组织臂的 ctx
   没接——它们有自己的 approval 机制，混在一起是两套语义。
   按 26 章口径，allowed-tools 目前是**第二档（CLI 已接入）**，不是第三档。
2. **只支持到"工具名"粒度**，不支持 `shell:git` 这种按命令细化。
   理由：spec 里没有这个语法，自造方言不可移植。
3. **n=3 的三臂实测**，样本小。但三个臂的方向都被观察到，且与代码读法一致。
4. **没验 `file_edit` 那条预授权路径的端到端**（只验了 shell 白名单那条）。
   受保护路径写需要构造 R2 路径（`.github/workflows/` 之类），本次没做。

## 9. 复跑

```bash
# 预授权生效（三臂）
cd /tmp/authtest
modou -C . -p "用 shell 执行 tar --version" --plain                     # 被拦
modou -C . -p "用 shell 执行 tar --version" --plain --skill shell-needer  # 放行
modou -C . -p "用 shell 执行 tar --version" --plain --skill no-narrow     # 被拦

# 校验器
node -e "import('./src/skills.ts').then(m=>console.log(
  m.validateMeta({name:'x',description:'足够长的描述'.repeat(5),license:'MIT','allowed-tools':['file-read']})))"
```
