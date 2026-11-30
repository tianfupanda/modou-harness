# 18 组织臂（多角色编排）实现与实测

> 状态：**组织臂已实现并完成双臂对比**（2026-11-29）。承接 [15 M3 内核](15-m3-org-core.md)、[16 阈值校准](16-threshold-calibration.md)。
> 结论先行：**成本 0.82×（更省）、质量不降，但墙钟 1.25×（更慢）**。04 §12 的"墙钟 ≤0.8×"没达成——原因是当前是串行执行。

> **状态口径**：本章的"已实现"按当时口径指**库已实现**（代码存在 + 单测通过）。
> 是否已接入 CLI、是否端到端验证过，以 [26 实现状态口径](26-implementation-status.md) §2 为准。


## 1. 为什么先做这个而不是 12 个角色

04 章自己列了六角色 + 7 门禁。全做的话，在**任何一条链路被证明有价值之前**就要写六份 prompt、
一套事件邮箱、一个仲裁器。那正是 02 §17 明令禁止的"为未来造抽象"。

所以只做**最小可证伪链路**：Lead 规划 → Implementer 在租约内实现 → Verifier 独立复跑。
三者的分工恰好对应 04 §1 的三条价值主张（分解 / 写域隔离 / 独立验证），
每一条都能被单独证伪。

没做的（写在这里防止范围蔓延）：Architect、Reviewer、Integrator、事件邮箱、多 Implementer 并行、仲裁。
理由逐条见 §5。

## 2. 实现（`src/orchestrate.ts`，270 行）

### 2.1 角色是配置，不是继承（02 §1.4）

```ts
export const ROLES: Record<RoleName, RoleProfile> = {
  lead:        { tier: 'reasoning', canWrite: false, tools: [...] },
  implementer: { tier: 'sonnet',    canWrite: true },
  verifier:    { tier: 'reasoning', canWrite: false, tools: ['test','shell','finish'] },
};
```

**权限靠 ctx 表达，不靠 prompt 请求**：`ctxFor()` 把 `readOnly` 和 `orgGuard` 按角色设死。
Implementer 的越界写会被 `tools.ts` 的守卫直接拒绝，不是"请模型自觉"。

### 2.2 每个角色独立账本

`ctxFor()` 里把 `ledger` 置为 undefined，让 Session 各自创建。
共享账本会让"这段源码我发过了"跨角色生效，但 Verifier 在独立上下文里并不真正持有那段源码——
那会造成**假的省 token**。

### 2.3 Verifier 是确定性的，不是第二个 agent

这是本轮最重要的设计修正。初版让 verifier 也当一个 agent（给它 test/shell 工具自由发挥），结果：

- 它要么空转 12 轮打满
- 要么把"我看了代码觉得对"当成结论

那正是 04 §2 说的"作者给自己签字"的翻版，只是换了个角色。

**验证的本质是确定性地复跑验收命令并解析用例计数，不是再问一次模型。**
所以 `runTask()` 里 verifier 直接调 `verify.runGate`（篡改检测 + 用例计数 + flaky），
不创建任何模型会话：

```ts
const rep = runGate(opts.root, card.acceptance.map(...), baseline, { flakyPolicy: 'auto' });
const verify = { role: 'verifier', ok: rep.ok, verify: { ok: rep.ok, reason, baselineSource } };
```

实测效果：`verify={"ok":true,"reason":"1 个用例通过","baselineSource":"git"}` —— 有据可查，
而不是"模型说它验过了"。

## 3. 实测：双臂对比

设计（`tools/org-arm-eval.mjs`）：
- 配对：同任务、同模型，A=单 agent（CLI），B=组织（runOrg）
- 每臂**独立快照**重建，避免残留污染
- 任务必须跨 ≥2 文件才满足 04 §1.1 的组队阈值（单文件会被 `runOrg` 直接拒绝）
- 门禁：仓库自己的 `node --test`，用例计数 > 0 且 fail = 0

| 任务 | A（单 agent） | B（组织） |
|---|---|---|
| two-file-arith | ✓ 4,573 tok / 16s | ✓ 4,008 tok / 26s |
| two-file-string | ✓ 4,103 tok / 18s | ✓ 3,685 tok / 24s |
| two-file-arith | ✓ 2,367 tok / 15s | ✓ 3,496 tok / 28s |
| two-file-string | ✓ 7,493 tok / 39s | ✓ 3,959 tok / 32s |
| **合计（n=4）** | **4/4，18,536 tok，88s** | **4/4，15,148 tok，110s** |

| 指标 | 目标（04 §12） | 实测 | 判定 |
|---|---|---|---|
| 成本比 | ≤ 1.6× | **0.82×** | ✅ 比单 agent 更省 |
| 墙钟比 | ≤ 0.8× | **1.25×** | ❌ 更慢 |
| 质量 | 不下降 | 4/4 = 4/4 | ✅ |

`verdict: ORG_ACCEPTABLE`（成本与质量达标，墙钟未达标）。

### 3.1 为什么成本反而更低

组织臂成本低的机制是**每个 Implementer 只看自己那一个文件**：
单 agent 要在一个上下文里同时处理两处 bug，上下文更长、重复读更多；
组织把上下文切开了，每次调用都更短。

这与 04 §1 的"子任务需要大量独立上下文"是同一件事——两文件任务恰好是最小可行例子。

### 3.2 为什么墙钟更慢

当前编排是**串行**的：两个任务依次跑 implementer → verifier。
04 §12 的 0.8× 墙钟目标**以并行实现为前提**；串行下不可能达到，反而因为多了 verifier 的
确定性复跑（每次 ~100ms–1s）而变慢。

**这不是"组织没用"，而是"并行还没做"。** 但也不能因此宣称将来一定能达到 0.8×——
需要实测多 Implementer 并行后的合并成本。

## 4. 抓到的一个真 bug：打回的任务会无限重跑

`TaskGraph.refresh()` 漏掉了 `failed` 状态：

```ts
// 初版
if (t.status === 'running' || t.status === 'verifying' || t.status === 'done') continue;
t.status = ready ? 'ready' : 'blocked';
```

验证失败 → `advance()` 设 `failed` → 下一次 `ready()` 调 `refresh()` 把 `failed` 重置成 `ready`
→ 又跑一遍 → 又失败……**2 个任务跑出了 6 次角色调用，成本 4.8×。**

第一次双臂跑出 `ORG_NOT_JUSTIFIED`（成本 4.85×、0/2 通过）就是这个 bug 造成的假象。
修掉后变成 0.82×、4/4。

**教训**：编排层的状态机 bug 会伪装成"组织很贵"。任何"组织成本爆炸"的结论，
先查状态机有没有重复执行。

## 5. 明确没做的部分

| 没做 | 为什么 |
|---|---|
| **多 Implementer 并行** | 这是墙钟 0.8× 的唯一实现路径，但也是 04 §1 说风险最高的地方（写冲突、合并成本）。需要先证明串行版有价值——现在只证明了成本和质量。 |
| **Architect / Reviewer / Integrator** | 分别对应"设计稿""rubric 评审""合并验证"。前两者无法自动化验证（rubric 是主观的），后者需要多分支合并，当前串行用不上。 |
| **事件邮箱 / 仲裁** | 串行执行没有并发，也就没有要仲裁的东西。 |
| **Lead 的真实规划** | 当前任务卡由调用方给（或 `runOrg` 接受）。让 Lead 用模型拆分任务是下一步，但它本身要花 token，得先知道拆分带来的收益是否值得。 |
| **跨任务依赖** | DAG 支持 `dependsOn`，但当前没有用它跑过"B 依赖 A 的产物"的真实场景。 |

## 6. 诚实的局限

1. **n=4 配对**，样本极小。0.82× 与 1.25× 都在噪声范围内，不能作为定论。
2. **任务过于简单**（单文件单行 bug × 2）。真实的跨文件任务涉及接口变更、状态不一致，组织的优势与成本都会变。
3. **只有一个模型**。跨 provider 未测。
4. **墙钟目标未达成**，且不知道并行后能否达成。
5. **verifier 只跑验收命令**，不做"检查 diff 是否越界"这类语义验证——那需要模型参与，而模型参与就回到了"自证"问题。

## 7. 复跑

```bash
npm test                                        # 142 例（含 orchestrate 12 例）
node tools/org-arm-eval.mjs --pairs 4 --json out.json
```

## 8. 下一步

1. **多 Implementer 并行**（补墙钟缺口）——但先要测"并行合并成本"，否则可能得不偿失。
2. **Lead 规划**（真实的模型拆分）——注意它自己花 token，要计入成本比。
3. **跨任务依赖的真实场景**（B 需要 A 的产物）。

## 9. 除你我之外，谁能证明这些数字对

| 证据源 | 证明什么 |
|---|---|
| 仓库自己的 `node --test` | 门禁不是我们写的 |
| 每臂独立快照重建 | 没有残留污染 |
| `verify.baselineSource: git` | 基线来自 HEAD，不是工作区 |
| `research/evidence/18-org-arm.json` | 每个配对的原始 token/墙钟，可重算 |
| 打回重跑 bug 的回归测试 | 那次 4.85× 的失败可复现、可对照 |
