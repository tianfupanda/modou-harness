# 24 SBOM 与低配机验证

> 状态：两项均已完成并实测（2026-11-30）。承接 [23 M5 发布准备](23-m5-release.md)。

> **状态口径**：本章的"已实现"按当时口径指**库已实现**（代码存在 + 单测通过）。
> 是否已接入 CLI、是否端到端验证过，以 [26 实现状态口径](26-implementation-status.md) §2 为准。


## 1. SBOM（CycloneDX 1.5）

### 1.1 为什么自己写而不是用官方工具

`@cyclonedx/cyclonedx-npm` 会引入一个只用于发布的 devDependency，
而本仓库总共只有 **6 个包**（1 个运行时依赖 + 2 个 devDependency + 传递）。
按 02 §17 反模式，不为一次性任务引依赖。

`tools/sbom.mjs`（约 130 行）直接读两个真相源：

- `package-lock.json`：包名、版本、integrity 哈希
- `node_modules/*/package.json`：许可证（lockfile 里常缺）

### 1.2 交叉验证：不盲信任何一方

用官方 `@cyclonedx/cyclonedx-npm@7.0.1` 生成对照：

| 项 | 本脚本 | 官方工具 |
|---|---|---|
| 组件数 | 5 | 5 |
| 版本 | 完全一致 | 完全一致 |
| 许可证 | 5/5 有 | 5/5 有 |
| **完整 scoped 名** | `@colbymchenry/codegraph` ✅ | `codegraph` ❌ 丢了 scope |
| SHA-512 哈希 | 5/5 | 0/5 |

**官方工具会丢掉 npm scope。** 核对 `package-lock.json` 的路径
（`node_modules/@colbymchenry/codegraph`）确认本脚本正确。

**结论**：交叉验证用来发现分歧，不盲信任何一方；以 lockfile 为真相源。

### 1.3 产出

```
sbom.cdx.json   5 个组件，许可证缺失 0，3.7 KB
```

包含 `bomFormat`/`specVersion`/`serialNumber`/`metadata`/`components`/`dependencies`
全部 CycloneDX 1.5 必填字段。

## 2. 低配机验证（4 核 / 8 GiB）

### 2.1 方法：真实 cgroup 限制，不是模拟

```bash
systemd-run --user --scope -p MemoryMax=8G -p CPUQuota=400% node probe.ts
```

为什么不用 `taskset` 或改 `nproc`：那些只限 CPU 亲和性，**不限内存**。
而低配机的主要风险恰恰是内存（索引峰值）——`MemoryMax` 会让超限直接 OOM kill，
这才是真实约束。本机是 22 核 30 GiB，用 cgroup v2 精确切出 4C/8G。

### 2.2 结果：三项门禁全过

测试仓库：10 万行 / 2,000 文件（06 §2 的 M 规模）。

| 指标 | 06 §2 目标 | 4C/8G 实测 | 判定 |
|---|---|---:|---|
| 索引 10 万行 | ≤15 s | **2.1–4.4 s** | ✅ |
| 索引峰值 RSS | ≤1.5 GB | **420–697 MB** | ✅ |
| 进程内 name 查询 | ≤10 ms | **0.006 ms** | ✅ |
| 进程内 1-hop 调用者 | — | 0.025 ms | — |
| FTS 全文检索 | （无单独目标） | 8.0–8.2 ms | — |

**内存余量很大**：4C/8G 下峰值 697 MB，只用了 8 GiB 的 8.5%。

### 2.3 一次口径纠错

初版用 `g.query()` 测"进程内查询"，得到 **10.66 ms**，判定超红线。

查 `src/graph.ts` 发现：`query()` 内部走的是 **`searchNodes`（FTS 全文检索）**，
而 06 §2 的 `≤10ms` 指的是 **name 查询（索引直查）**。

按设计口径分成三档重测：

| 测量点 | 6 核（22核机） | 4 核（cgroup） |
|---|---:|---:|
| name 查询 | 0.006 ms | **0.006 ms** |
| 1-hop | 0.043 ms | 0.025 ms |
| FTS | 6.33 ms | 8.20 ms |

三档差 3 个数量级，混成一个数字必然判错。这正是 06 §2 强调"测量点必须写清"的原因。

## 3. 复跑

```bash
npm run sbom                 # 生成 sbom.cdx.json
npm run check:lowspec        # 4C/8G cgroup 下跑 M 规模仓库
```

## 4. 除你我之外，谁能证明

| 证据源 | 证明什么 |
|---|---|
| `@cyclonedx/cyclonedx-npm@7.0.1` 的对照输出 | SBOM 组件集不是我们自己编的（并暴露了它的 scope bug） |
| `package-lock.json` | 包名/版本/哈希的真相源 |
| cgroup v2（`MemoryMax`/`CPUQuota`） | 限制是内核强制的，不是应用层模拟 |
| `research/evidence/24-lowspec.json` | 每项指标的原始值 + 门禁判定 |

## 5. 仍未做的 M5 项

1. **npm publish + provenance**：需要你的 npm 账号与 2FA
2. **第三方复跑**：需要一个独立执行者
3. **真机 4C/8G**：当前是 cgroup 模拟单机负载，未考虑真实低配机的 IO 与 CPU 频率差异
4. **SBOM 进 CI**：现在需手动 `npm run sbom`

## 6. 已知局限

- 低配验证只跑了**索引与查询**，没跑**完整 agent 任务**（那需要 4C/8G 限制下调用模型，
  且模型延迟占主导，硬件差异会被淹没）。
- SBOM 只覆盖 npm 依赖，**不覆盖** `@colbymchenry/codegraph` 平台二进制内的
  Rust kernel 与 tree-sitter grammar（它们是 vendored，不在 lockfile 里）。