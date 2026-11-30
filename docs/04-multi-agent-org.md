# 04 多智能体组织架构：让并行真的省时间，让协作真的可审计

> 图：`diagrams/04-org-chart.dot`、`diagrams/04-task-sequence.puml`
> 本文回答两个问题：①组织怎么搭；②为什么这套组织不会退化成"四个 agent 互相聊天、成本翻四倍"。

## 1. 先承认反证：多智能体不是免费午餐

业界公开证据里，多智能体的收益与失败都很明确：

- **有效场景**：任务可分解为**互不依赖**的子任务；子任务需要**大量独立上下文**（读不同模块）；需要**独立验证**（写者与验者分离）；研究/检索类可并行。
- **失败场景**：强耦合的连续推理（拆开就丢上下文）；共享文件/共享状态的写冲突；子 agent 互相"确认"导致同错（sycophancy）；协调开销超过并行收益。
- 已知成本：多 agent 系统的 token 消耗可达单 agent 的数倍；Anthropic 公开的多 agent 研究系统报告约 **15×** token 消耗换取研究类任务提升，但明确提示编程类任务并行收益有限。
- 同一组公开数据：并行最多节省约 **90% 墙钟**，但 token 量解释约 **80%** 的得分方差——所以本方案三条硬规则：fan-out 上限 3、共享稳定前缀以命中缓存、成本超 1.6× 且墙钟无改善自动降级单 agent。
- 编程的特殊性：**写代码是强耦合的**。两个人同时改一条调用链，合并成本高于收益。

**因此本方案的组织原则是**：**按"写域"并行，按"验证"独立，按"推理"串行**。不是"角色越多越好"。

### 1.1 何时启用组织（硬阈值，写进代码）

| 条件 | 模式 |
|---|---|
| 改动 < 30 行、单文件、无接口变化 | **单 agent**（不组队） |
| 改动跨 ≥2 文件，或 ≥100 行，或涉及公共接口/数据模型 | 组织：Architect + 1–3 Implementer |
| 涉及安全/权限/支付/数据迁移 | 组织 + 强制独立 Verifier + 人工审批 |
| 纯调查/定位（不改代码） | 单 agent + 图谱（不派生子 agent 探索） |

> **Q6 已拍板（2026-11-28）：默认按上表阈值自动升级**，用户不需要手动"打开组织"；但 <30 行单文件路径永远单 agent，且成本超 1.6× 自动降级。
>
> 这条阈值直接回应"最小代码、别过度设计"：组织是**工具**，不是默认宗教。

## 2. 组织结构

~~~text
                        ┌────────────┐
                        │   Human    │  最终审批 / 预算 / 合并
                        └─────┬──────┘
                              │ approve / reject
                        ┌─────▼──────┐
                        │    Lead    │  调度、拆任务、租约、预算、仲裁
                        └──┬───┬───┬─┘
             ┌─────────────┘   │   └──────────────┐
             ▼                 ▼                  ▼
      ┌────────────┐   ┌──────────────┐   ┌──────────────┐
      │ Architect  │   │ Implementer×N│   │  Verifier    │
      │ 设计与切分  │   │ 并行实现      │   │ 独立复跑/证据 │
      └─────┬──────┘   └──────┬───────┘   └──────┬───────┘
            │                 │                  │
            └────────┬────────┴──────────────────┘
                     ▼
              ┌────────────┐        ┌────────────┐
              │  Reviewer  │        │ Integrator │
              │ rubric 评审 │        │ 合并+全量验证│
              └────────────┘        └────────────┘
~~~

| 角色 | 使命 | 能写代码 | 独立上下文 | 主要工具 | 产出 schema |
|---|---|---|---|---|---|
| Lead | 把目标拆成 DAG、分配租约、控预算、裁决冲突 | 否（只改任务表） | 是 | task/graph_impact/budget | `plan.json` |
| Architect | 现状分析、设计、任务切分、接口契约 | 只写设计稿/接口骨架 | 是 | graph_explore/trace/impact | `design.md` + `interfaces.json` |
| Implementer | 在自己的写域内实现 + 自测 | 是 | 是 | graph_explore/read/edit/shell/test | `patch` + `selftest` |
| Verifier | 干净环境复跑、隐藏测试、反例 | 否（只读 + 跑命令） | 是（**看不到实现者解释**） | test/graph_impact/diff | `evidence.json` |
| Reviewer | 按 rubric 评审 diff 与证据 | 否 | 是 | diff/graph_trace/evidence | `review.json` |
| Integrator | 合并、解决交叉、跑全量回归 | 是（仅合并/冲突） | 是 | git/test/graph_affected | `merge_report.json` |

> Verifier **不读** Implementer 的自述（只读 diff + 验收条件 + 证据），避免被说服；这是"独立"的操作化定义。

## 3. 角色卡（声明式，不改代码）

~~~toml
# roles/implementer.toml
name = "implementer"
mission = "在分配写域内做最小改动，并提交可复现自测证据"
model = "implementer"                  # 指向 [models] 档位
system_prompt = "prompts/implementer.md"
tools = ["graph_explore","graph_impact","file_read","file_edit","shell","test","handoff"]
skills = ["tdd","typescript-idioms","minimal-diff"]
write_scope = "lease"                  # 只能写租约内路径
budget = { usd = 0.80, turns = 40 }
output_schema = "schemas/patch.json"
escalate_to = "lead"
~~~

约束：
- 角色不能自定义新工具（工具是全局注册表）。
- 角色不能扩大自己的写域（租约由 Lead 发）。
- 角色不能给自己发 PASS（门禁由 Verifier/Reviewer 执行）。

## 4. 任务卡与 DAG

~~~json
{
  "id": "T-014",
  "goal": "为 /api/orders 增加幂等键支持",
  "acceptance": [
    {"cmd": "npm test -- orders", "expect": {"exit": 0}},
    {"cmd": "npm run typecheck", "expect": {"exit": 0}},
    {"assert": "重复 POST 返回同一 order_id", "test": "orders.idempotency.spec.ts"}
  ],
  "write_scope": ["src/api/orders/**", "src/db/migrations/2026**"],
  "depends_on": ["T-013"],
  "artifacts_in": ["design.md#idempotency", "interfaces.json#OrderKey"],
  "role": "implementer",
  "estimate": {"loc": 120, "usd": 0.6},
  "risk": "medium"
}
~~~

规则：
- `acceptance` 必须可执行；写不出可执行验收的任务不允许开工（转成"调查任务"）。
- `write_scope` 用 glob；租约按最长前缀匹配。
- `depends_on` 决定就绪；DAG 环检测在创建时做。
- 任务粒度：一个任务 ≤ 1 个可评审 diff（经验值 ≤ 300 行）；超了先拆。

## 5. 写域与租约（冲突的唯一正确解法）

- `lease(task_id, paths[], owner, ttl, created_at)`；acquire 时检查与现有租约的 glob 交集。
- 冲突处理顺序：①等待（对端 TTL 短）→ ②拆任务（把共享文件单独成任务）→ ③串行（Lead 指定顺序）→ ④升级人工。
- **热文件策略**：`package.json`、lockfile、`tsconfig`、DB schema、公共类型文件默认"单写者"，只能由 Integrator 或指定 owner 改；任何实现者需要改，走 handoff 请求。
- 租约 TTL 默认 20 分钟，续租需进度证据（有 diff 或测试输出）；僵尸租约自动回收并记录。
- **长任务例外**：`.run/**` 与 `refs/modou/*` 由 harness 独占，不发普通写租约；`resume` 持单调递增 epoch，旧 epoch 写入一律拒绝并告警（12 §5.9）。

## 6. Handoff 协议（结构化交接）

~~~ts
type Handoff =
  | { kind: 'design';   task: string; summary: string; interfaces: InterfaceSpec[]; risks: string[] }
  | { kind: 'patch';    task: string; diff: string; files: string[]; selftest: CommandResult[] }
  | { kind: 'evidence'; task: string; commands: CommandResult[]; hidden_tests: CommandResult[]; verdict: 'pass'|'fail'; failures: Failure[] }
  | { kind: 'review';   task: string; rubric: Record<string, 0|1|2>; blocking: Finding[]; notes: string }
  | { kind: 'merge';    tasks: string[]; commit: string; regression: CommandResult[] };
~~~

- 每次 handoff 落 `.modou/modou.db`，带 `from/to/task/created_at`，可审计。
- 拒绝理由用枚举：`MISSING_ACCEPTANCE`、`DIFF_TOO_LARGE`、`OUT_OF_SCOPE`、`TEST_FLAKY`、`EVIDENCE_INCOMPLETE`、`REGRESSION`、`SECURITY`。
- 自然语言"我改好了"不是 handoff；缺 schema 直接打回。

## 7. 门禁与评审 rubric

流水线：`plan → design → implement → self-test → verify → review → integrate → human approve`

| 门禁 | 执行者 | 通过条件 | 失败动作 |
|---|---|---|---|
| G1 计划 | Lead | 每任务有 acceptance + scope + 依赖无环 | 重拆 |
| G2 设计 | Architect/Lead | 接口契约完整、影响面已列、风险已标 | 补设计 |
| G3 自测 | Implementer | acceptance 全绿 + 无新增 lint/type 错误 | 修复 |
| G4 独立验证 | Verifier | 干净 worktree 复跑全绿 + 隐藏测试通过 | 打回 + 记录 |
| G5 评审 | Reviewer | rubric 无 0 分项；无越界改动 | 打回 |
| G6 集成 | Integrator | 全量回归绿 + 无冲突 + 性能不退化 | 回滚 |
| G7 人工 | Human | 看 diff + 证据包，批准 | 拒绝/改需求 |

**Reviewer rubric（0/1/2 三档，任一 0 即阻断）**：

| 维度 | 0 分 | 2 分 |
|---|---|---|
| 正确性 | 验收不通过/边界缺失 | 验收全绿 + 边界用例覆盖 |
| 最小改动 | 顺手重构/无关格式化 | 每行改动可解释 |
| 测试 | 没测/只测 happy path | 测到失败路径与回归 |
| 可读性 | 引入新抽象却无收益 | 与现有风格一致 |
| 安全 | 引入注入/越权/密钥泄漏 | 输入校验、最小权限 |
| 性能 | 引入 N+1/全表扫描/阻塞 | 有测量或明确无影响 |

## 8. 仲裁与死锁

- **分歧类型**：接口设计分歧、验收标准分歧、租约冲突、验证结果不一致。
- **仲裁顺序**：证据 > 约定 > 资历。有测试/基准数据的意见优先；其次看 `design.md` 的契约；最后 Lead 裁决并记录理由。
- **死锁检测**：DAG 等待环、租约互等、两个 agent 互相要求对方先改 → 超时后 Lead 强制拆解或串行化。
- **意见一致的假阳性**：Verifier 与 Implementer 都由同一模型驱动时，可能"一起错"。对策：Verifier 用不同 prompt 模板 + 隐藏测试 + 随机抽查人工复核；关键任务换模型（跨 provider）。

## 9. 通信模型

- 不是自由聊天室，而是**事件 + 邮箱**：`task_assigned`、`artifact_ready`、`gate_result`、`blocker`、`question`、`decision`。
- 每个 agent 的上下文只含：自己的任务卡、上游 artifacts、相关图谱片段、自己的轨迹。**不含**别人的完整对话。
- 消息去重：同一 `artifact_ready(task, hash)` 只处理一次。
- 提问必须附"我已确认的事实 + 我需要的决定 + 选项与代价"；否则 Lead 退回。

## 10. 失败模式与对策（组织版）

| 失败模式 | 症状 | 对策 |
|---|---|---|
| 上下文碎片化 | 实现者不知道设计意图 | 任务卡附 `design.md` 片段 + 接口契约；禁止只给一句话 |
| 重复劳动 | 两个 agent 查同一片代码 | 图谱查询结果按 `content_hash` 共享；探索禁止委派 |
| 互相确认同错 | 实现与验证都过但线上错 | 隐藏测试 + 跨模型验证 + 人工抽查 |
| 验证走过场 | Verifier 只跑实现者给的命令 | 验收条件由 Lead 预先写死；Verifier 额外跑受影响测试 |
| 无限返工 | 同一任务打回 >3 次 | 熔断：升级人工/换模型/缩范围 |
| 成本爆炸 | 并行 4 agent 各跑满预算 | 预算硬上限 + 角色档位 + 并行上限 3 |
| 冲突抖动 | 租约反复 acquire/release | 热文件单写者 + 拆任务 |
| 组织过度 | 10 行改动也组队 | `1.1 阈值硬编码 |

## 11. 与人的协作

- 默认 `--plan-only` 先给计划，人确认后再执行（可配置为自动）。
- 高风险变更（安全/迁移/公共 API）强制人工审批。
- 人可以在任何门禁插入否决；否决理由写入记忆，影响后续同类任务。
- 输出给人看的是 **diff + 证据包 + 风险摘要**，不是 agent 的聊天记录。

## 12. 度量（组织是否真的更好）

> **证据状态（2026-11-28）**：本表全部为**待验假设**，没有一项被本机实测支撑——本轮只测了检索、延迟、内存与注入（research/evidence/11）。组织指标必须在 M3 用**配对设计**测：连续指标 n≥57/任务对、比例指标 n≥200（否则检不出 10pp 差异，见 evidence/11 §6）。在此之前这些数字只能称"目标"，不能进发布门禁。

| 指标 | 定义 | 目标（待校准，未实测） |
|---|---|---|
| 一次通过率 | G4+G5 一次通过的任务占比 | ≥ 60% |
| 返工率 | 被打回任务 / 总任务 | ≤ 25% |
| 写冲突率 | 租约冲突次数 / 任务数 | ≤ 0.2 |
| 每接受任务成本 | 总 token/$ / 通过任务数 | 比单 agent 基线 ≤ 1.6× |
| 墙钟 | 从任务开始到 G6 通过 | 比单 agent 基线 ≤ 0.8×（可并行时） |
| Verifier 捕获率 | Verifier 发现的真实缺陷 / 总缺陷 | ≥ 80% |
| 越界改动率 | 超出 write_scope 的 diff 行占比 | 0 |

> 如果"每接受任务成本"超过单 agent 的 1.6× 而墙钟没有改善，组织模式应自动降级——这条写进实现，防止组织成为宗教。
