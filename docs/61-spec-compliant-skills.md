# 61 对齐官方 spec：available_skills 格式与 location 路径

> 状态：**已实现并端到端验证**（2026-12-04）。
> 依据是一手 spec，不是我自己的设计。

## 1. 一手依据

`anthropics/skills` 的 `spec/skill-client-integration.md`（原文）：

> There are two ways to integrate skills into your agent:
> **Filesystem-based** Skill Clients have a computer environment（bash + unix）…
> skills are "triggered" by the model issuing a shell command like `cat /path/to/my-skill/SKILL.md`.

> For the model to "trigger" a skill, it needs to know which skills are available.
> The progressive disclosure system starts by including a short list of information
> about each available skill in the context window（typically the system prompt）.
> At a minimum, this must include the skill name and description.
> **For filesystem-based Skill Clients, you must also include the absolute path
> to the skill's installed location.**

格式：

```xml
<available_skills>
<skill>
<name>my-skill</name>
<description>the skill's description</description>
<location>/path/to/my-skill/SKILL.md</location>
</skill>
</available_skills>
```

## 2. 我们原来的实现差在哪

输出的是自定义紧凑格式：

```
- test-driven-development: Use when implementing any feature or bugfix, before writing implementation code
```

**没有 `location`。** 后果实测过：模型想读正文只能**猜路径**，
猜 `skills/<name>/SKILL.md` —— 猜错就失败，而且失败得很安静。

## 3. 改了之后立刻撞上的冲突（这才是重点）

改成 spec 格式后，模型**真的按 location 去读了**，然后：

```
ERROR(USER): 命令 "cat /home/xiongyan/.../skills/test-driven-development/SKILL.md"
被沙箱越界
```

**两个设计都是对的，但它们冲突：**

| 设计 | 来源 | 要求 |
|---|---|---|
| skill 给绝对路径 | 官方 spec | 必须给，否则模型定位不到正文 |
| shell 越界拦截 | 49 章（实测教训：agent 会用绝对路径读遍别的仓库） | 绝对路径越出工作目录就拦 |

spec 要求给的路径**必然在工作目录之外**（skill 装在包内，仓库是用户的），
所以"照 spec 做"和"照 49 章做"直接矛盾。

### 解法：只放行 skill 目录本身

```ts
// ToolContext 新增字段
skillsRoots?: string[];

// 越界检查接受豁免根
export function outsidePaths(command, root, extraRoots: string[] = []): string[]
```

`skill-load.ts` 装载时把**每个 skill 的实际目录**登记进去（不是整棵包根）。

安全边界实测（4 个用例，全部符合预期）：

| 命令 | 结果 |
|---|---|
| `cat <skillDir>/SKILL.md` | ✅ 放行 |
| `cat <同级的别的 skill>/SKILL.md` | ⛔ 拦 |
| `cat /etc/passwd` | ⛔ 拦 |
| `cat <工作目录内文件>` | ✅ 放行（不受影响） |

## 4. 代价：骨架 token +85%

| | 15 个合计 | 默认 5 个 |
|---|---:|---:|
| 旧格式 | 789 | 248 |
| spec 格式（含 location） | **1457** | ~500 |
| 增幅 | **+85%** | |

其中路径部分占 346 token（平均 23/skill，因为绝对路径长 62 字符）。

### 预算调整：600 → 1000

05 §2 的 600 是**为紧凑格式定的**。格式换了，600 的后果是只装得下 6 个
（原 11 个），默认清单里一半被挤出去。所以提到 1000：

```
骨架 961 / 1000 token，装 10 个（原 11 个）
```

同时把 `systemPromptTokens` 从 05 章的估值 4000 改成更贴近实测的值，
并保留 60 章加的 `minBodyTokens` 兜底（否则 15% 仍然小到装不下任何正文）。

实测系统提示总量：**776 token**（skill 段 575 + 非 skill 201）。
提到 1000 后约 1.2K，相对典型 8K–32K 上下文不是问题。

## 5. 端到端证据

### 5.1 输出格式

```
<available_skills>
<skill><name>test-driven-development</name><description>Use when implementing any feature or bugfix, before writing implementation code</description><location>/home/xiongyan/Projects/open-source/modou/skills/test-driven-development/SKILL.md</location></skill>
<skill><name>systematic-debugging</name>…
</available_skills>
```

共 10 个 `<skill>` 片段。

### 5.2 模型真的能用 location 读到正文

默认模式（只给骨架，不给正文）下问：

> test-driven-development 这个 skill 的正文里，Phase 或 Step 的第一条要求是什么？

模型回答：

> 该 skill 正文用 `### RED - Write Failing Test` / `### Verify RED` / `### GREEN` …
> 这种 Step 标题组织，没出现 "Phase" 字样。第一个 Step（RED）下的第一条要求原文是：…

**这些标题在 description 里没有**，只存在于正文。说明模型确实按 `location` 读到了文件。

修复前同一场景的回答是：

> test-driven-development/SKILL.md 不在工作目录 /tmp/loc5 的仓库副本内，
> 绝对路径 … 被沙箱越界

## 6. 测试（4 条，3 条变异能红）

| 测试 | 守什么 | 变异结果 |
|---|---|---|
| 骨架必须是 spec 的 `<skill>` 格式 + location 绝对路径 | 格式对齐 | 退回旧格式 → 2 fail |
| `buildSkillSection` 必须用 `<available_skills>` 包住 | 容器 | 撤掉容器 → 1 fail |
| `outsidePaths` 放行 skill 目录、拦其他 | 安全边界 | — |
| **`dispatch` 必须把 `skillsRoots` 传下去** | 装配 | 撤掉传参 → 1 fail |

**最后一条是补的**：前三层测试都在函数层，而传参发生在 `dispatch` 里——
把第三个参数去掉，函数层测试照样绿。这类"测试守着自己的影子"已在本仓库复发多次
（56 章 `DEFAULT_ENABLED`、58 章 `skillSection`、61 章这一条）。

## 7. 诚实的局限

1. **没做触发率 A/B**。格式换了，模型对新格式的触发率是升是降**没测**。
   59 章的基线是弱指示 20%（旧格式），新格式的基线未知。
2. **1000 这个预算是按"能装 10 个"反推的**，不是按"1000 最省"论证的。
3. **`systemPromptTokens: 2400` 是个折中值**，不是实测值（实测非 skill 部分 201）。
   真正该传的是 201，但那样 15%=30，必须完全依赖 minBodyTokens 兜底——
   我没敢一次改两处。
4. **只验证了一个 skill 的 location 可读**（TDD）。15 个的路径都对，但没逐个跑。
5. **XML 标签本身占 75 token**（15 个 × 5）。如果模型对 XML 不敏感，
   这部分是纯浪费——同第 1 条，需要 A/B 才知道。

## 8. 复跑

```bash
# 看输出格式
node -e "import('./src/skill-load.ts').then(m=>{
  const r=m.loadSkillsInto({root:'/tmp',readOnly:false,tasks:[],onTasks:()=>{},allowShell:false,sandbox:false},{cwd:process.cwd()});
  console.log(r.section.slice(r.section.indexOf('<available_skills>')).slice(0,300));
});"

# 端到端：模型能否按 location 读正文
modou -C /tmp/empty-repo -p "test-driven-development 的正文第一个 Step 是什么？原文引用" --plain

# 安全边界
node -e "import('./src/tools.ts').then(m=>{
  const d='/abs/path/to/skills/tdd';
  console.log(m.outsidePaths('cat '+d+'/SKILL.md','/tmp/repo',[d]));      // []
  console.log(m.outsidePaths('cat /etc/passwd','/tmp/repo',[d]));          // ['/etc/passwd']
});"
```