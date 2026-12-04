# 26 实现状态口径（先读这一页，再看 13–25 章）

> 状态：**术语定义 + 全局状态表**（更新至 2026-12-01，含 27–30 章）。
> 存在理由：13–25 章里的"已实现"曾被误读。它原来的含义是"代码存在 + 单测通过"，
> 但核对发现 `plan`/`run`/`resume` 三个功能**根本没有 CLI 入口**——
> 对用户来说它们不存在（[25 §5.1](25-feature-audit.md)）。

## 1. 三种状态（本文档统一使用）

| 状态 | 含义 | 判据 |
|---|---|---|
| **库已实现** | 模块存在、有单测、可被代码调用 | `npm test` 覆盖 |
| **CLI 已接入** | 用户能从命令行触发 | `modou --help` 列出 + `test/cli-commands.test.ts` 断言 |
| **端到端验证过** | 用真模型跑过真实任务，有可复核证据 | `research/evidence/*.json` 或本文 §3 的复跑命令 |

**只有第三种可以对外说"能用"。** 前两种只能说"代码在"。

## 2. 全局状态表

### 2.1 检索与图谱（M2）

| 能力 | 库 | CLI | 端到端 | 证据 |
|---|:--:|:--:|:--:|---|
| 8 个图检索工具（query/node/callers/explore/trace/impact/read/search） | ✅ | ✅ 经 agent 自动调用 | ✅ | 22 章 7/7；**28 章 3 轮 21/21**，Wilson 下界 0.845 |
| R1 Read 等价（`n\tline`） | ✅ | — | ✅ | 25 §3 |
| R2 禁止 grep 复核计数 | ✅ | — | ✅ | `ledger.antiPatterns` |
| R4 coverage 真实信号 | ✅ | — | ✅ | 190/59 落库 |
| R5 预算硬顶 | ✅ | — | ✅ | `CAPS` |
| R6 新鲜度 | ✅ | — | ✅ | `freshness` |
| 内容寻址去重 | ✅ | — | ✅ | `sentFragments` |
| coverage_gap 落库 | ✅ | ✅ `modou stats` | ✅ | `.modou/modou.db` |
| **判别力（绿≠证据）** | ✅ | ✅ `modou verify` 警告 | ✅ | 30 章：blind/discriminating/unknown 三分；探针 3/3 |
| **Framework Pack** | ❌ 不做 | — | — | 上游已内置 react/tanstack-router 检测（实测），自研会重复 |
| 精确层 tsc sidecar | ❌ | — | — | 未做 |

### 2.2 组织（M3）

| 能力 | 库 | CLI | 端到端 | 证据 |
|---|:--:|:--:|:--:|---|
| 任务 DAG / 租约 / 越界守卫 / 门禁 / 熔断 | ✅ | ✅ `modou org`（只建图） | ✅ | 25 §3 |
| 组织执行（Lead+Impl+Verifier） | ✅ | ✅ `modou run <plan>` | ✅ | 25 §5.1，代码独立复核修对 |
| Lead 规划 | ✅ | ✅ `modou plan "<goal>"` | ✅ | 25 §5.1，真模型产卡 |
| 并行调度 | ✅ | ✅ `--parallel N` | ✅ | 19/20 章 |
| Architect / Reviewer / Integrator | ❌ | — | — | 未实现（18 §5 有理由） |
| 事件邮箱 / 仲裁 | ❌ | — | — | 串行无并发，暂不需要 |

### 2.3 长任务（M6）

| 能力 | 库 | CLI | 端到端 | 证据 |
|---|:--:|:--:|:--:|---|
| journal / 原子写 / torn-tail | ✅ | — | ✅ | 17 章，真实 `kill -9` |
| 双 hash 幂等重放 | ✅ | ✅ 经 `run resume` | ✅ | 25 §5.1 |
| 止损（同类 3 次） | ✅ | — | ✅ | `SAME_FAILURE_STREAK` |
| `modou run resume <id>` | ✅ | ✅ | ✅ | 重放 1 步不重复 |
| **跨进程续跑（`--continue`）** | ✅ | ✅ `run resume --continue` | ✅ | 45 章：SIGKILL 后只跑剩余里程碑；真模型实测 f3 只可能来自续跑 |
| 检查点 / 影子 ref | ✅ | 经 `run step` 自动建 | ✅ | 36 章：48 次快照后 HEAD/暂存区/lock 副作用为零；确定性 SHA |
| 授权门 capability（R2/R3） | ✅ | ✅ `--approve net:<host>` | ✅ | 27 章：按能力判定 + 一次性 capability；已接入长任务（27 §6.1） |
| 压缩召回（20 事实 ≥95%） | ✅ | — | ✅ | 35 章：注入块 20/20 召回；预算砍到 150 字符时 goal 5/5 全保住。**但 43 章 n=3 显示短任务上注入块对成败无可观测贡献**（runGate 才是分界）——长任务上的价值仍是待验证假设 |
| 里程碑执行器（intent→代码） | ✅ | ✅ `modou run long` | ✅ | 37 章：真模型 6 次工具调用跑通；执行失败不跑验收 |
| 阶段 1 / 2 实验 | ❌ | — | — | 执行器已就绪（37 章），但 **38 章发现方差来源不对**：n=57 用的 sdLog=1.087 来自「图 vs grep」，不是「有/无 longrun」；且 sd 自身 CI 有 2.4 倍宽（n 应为 57–164）。需先用小样本估 longrun 场景的 sd。阶段 2 需 12.6 亿 token，设计自称「不在 M6 内承诺」。**39 章已实测 longrun 场景 sd=0.444**（旧假设 1.087 的 2.44 倍偏大），阶段 1 的 n 从 164 降到 10–28；但任务集仍缺里程碑结构。**40 章已补三臂对照**（n=9）：机制效应 B/C=0.263（省 74%）、措辞效应 C/A=5.859（贵 5.9 倍）、总效应 B/A=1.542；「30–60 分钟」目标未达成（最好 10.7 分钟，且 42 章 n=3 显示墙钟与成败不相关）：多堆里程碑无效（6.3min），单步就重有效但仍差 3 倍（10.7min，1315 行模块改造） |

### 2.4 Skill（M4）

| 能力 | 库 | CLI | 端到端 | 证据 |
|---|:--:|:--:|:--:|---|
| SKILL.md 加载 / 校验 / 预算 | ✅ | ✅ 自动装载 | ✅ | `skill: 发现 N 个` |
| 正文按需激活 | ✅ | ✅ `--skill` | ✅ | 60 章修复：原先 15 个里 8 个超 2000 token 被静默丢弃，改为截断后 **15/15 可加载**；端到端实测模型引用了截断后正文的原文 |
| **spec 格式对齐** | ✅ | ✅ 自动 | ✅ | 61 章：`<available_skills>` + `location` 绝对路径（官方 spec 硬要求）；端到端实测模型按 location 读到正文（修复前报"被沙箱越界"） |
| **角色绑定 skill**（05 §3.2） | ❌ | — | — | **完全未实现**：`ROLES` 只有工具面/写权限维度，没有 skill 维度；6 个角色只做了 3 个；表中 8 个 skill 未写。实际 vendor 的是方法论包，与角色方案无关（05 §3.4） |
| 触发准确率 | — | — | 🔶 8/8（用例自建） | 21 章，**不能外推** |
| vendor 内置 skill | ✅ 16 个 | ✅ 自动装载 | ✅ | 56 章：obra/superpowers 15 个（MIT）；61 章追加 `frontend-design`（anthropics/skills，**Apache-2.0，逐目录核过 license**，pin `41bbe19`）。实测：用它做官网 hero，产出的设计明确偏离 default treatment 且引用了 skill 的批评 |
| skill 触发可观测 | ✅ `skill_use` | ✅ 自动 | ✅ | 56 章：`skills_used` 落证据包，可复核 |
| `allowed-tools` 预授权 | ✅ | ✅ 全部路径 | ✅ | 57/58 章：只放宽不收窄；shell 三臂 + R2 路径 A/B 全部 A/B 验证过 |
| skill 在长任务里可用 | ✅ | ✅ `run long`/续跑/组织臂 | ✅ | 58 章：58 之前三条路径 skill 连骨架都没装载；抽 `skill-load.ts` 统一，实测模型能复述 11 个名字 |
| skill 触发可查 | ✅ | ✅ `modou stats` / `--json` | ✅ | 58/59 章：`skill_uses` 表 + stats + `--json.skills_used`（59 章补，之前漏了这条出口） |
| skill 触发率根因 | ✅ | ✅ `--skill-strict` | 🔶 触发 20%→100%，但成功率无提升 | 59 章：预注册实验否定语言与复杂度假设，**指示强度是唯一因素**；代价 token +75%，故默认关闭 |
| 远程 registry | ❌ | — | — | Q5 默认关 |

### 2.5 平台能力（M5）

| 能力 | 状态 | 证据 |
|---|---|---|
| 启动 p95 | ✅ 24–26ms | 23 §1（`.mjs` 快速入口） |
| 索引 10 万行 | ✅ 2.1–6.7s | 24 §2 |
| 4C/8G 低配 | ✅ 三项全过 | 24 §2（cgroup 实测） |
| 图正确性 | ✅ 1.000/0.977 | 23 §3（tsc 作真值） |
| SBOM | ✅ | 24 §1（交叉验证官方工具） |
| CI（GitHub Actions） | ✅ **真实跑通** | 3 次 run 全 success，最新 [#3] (`4129301`)；默认分支已切 `master`（29 §10） |
| CI（AtomGit） | 🔶 配置已就位 | AtomGit 流水线需内测开通，未跑起来过 |
| 双远端推送 | ✅ | AtomGit + GitHub 均已同步至 `4129301`；`npm run push:all`（29 章） |
| **Dogfooding 发现的 4 个缺陷** | ❌ 未修 | 53 章：run long 无证据包 / 无 store / runId 覆盖 / 验收格式限制 |
| **真实需求评测** | ✅ | 52 章 n=3：任务来自 127 个未测试模块；**变异测试全过**（注入 bug 后测试变红） |
| **npm 安装（本地）** | ✅ | 51 章：`npm pack` + `npm i -g` 后 `doctor` 全绿、真实需求跑通。**修复前安装后直接崩**（类型剥离不支持 node_modules） |
| npm publish + provenance | ❌ | 需要账号与 2FA |
| 第三方复跑 | ❌ | 需要独立执行者 |

[#3]: https://github.com/tianfupanda/modou-harness/actions/runs/46578573670

| 能力 | 状态 | 证据 |
|---|---|---|
| **Agent 能力诊断** | ✅ | 47 章 n=7：轮次 19–40（上限 40）、浪费 1.29 次/任务、轮次-token r=0.879 |
| **基线缺口**（已知未修） | ❌ | 48 章发现；49 章修正归因——不是「缺基线」，是 **shell 不检查工作目录**，agent `cd` 出副本读到了既有失败 |
| **沙箱边界（shell 绝对路径）** | ✅ CLI 已接入 | 49 章：`outsidePaths()` 拦绝对路径越界（原只有 cd 检查，可被 `ls /abs/path` 绕过）；预注册 3 条判据达成 1 条 |

## 3. 端到端复跑命令（验证第三种状态）

```bash
# 组织执行（真模型）
modou plan "<目标>" > plan.json
modou run <plan.json>

# 长任务续跑
modou run resume <run-id>

# 停机验证（无需模型）
npm test                                   # 391 例，含真实 kill -9 / 判别力 8 例
node tools/verify-mutants.mjs              # 变异筛选 8/8
node tools/graph-correctness.mjs . --sample 60
node tools/lowspec-bench.mjs               # 4C/8G cgroup
```

## 4. 各章的"已实现"如何读

13–25 章是在本文档之前写的，其中"已实现"**按当时口径指"库已实现"**。
以本文 §2 的状态表为准。

已回填的章节：13/14/15/17/21 章开头都加了一行指回本文的说明。

26 章之后的章节（27 授权门 / 28 重复评测 / 29 CI 落地 / 30 判别力）是**本文档之后**写的，
它们开头就带三档标注，不适用这条说明。

## 5. 维护规则（写进 CLAUDE.md）

1. 新增功能时，必须明确它到了哪一档（库 / CLI / 端到端）。
2. 只有到第三档，才允许在 README 或对外材料里说"能用"。
3. 状态表与代码漂移由 `test/cli-commands.test.ts` + `tools/lint-harness.mjs` 部分兜住
   （`--help` 必须列出命令、两份 HELP 必须同步），但**端到端档仍需人工核对**。
