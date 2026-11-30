# 29 CI 落地：GitHub Actions + 双远端推送

> 状态：**配置已在本地全新 clone 里逐条实测通过**（2026-12-01）。
> **尚未在 GitHub runner 上真正跑过**——那需要推送权限，见 §7。

## 1. 为什么最终选 GitHub（而不是 Gitee / GitLink）

三天内评估了四个平台，结论来自各自官方文档的**一手阅读**，不是传闻：

| 平台 | 配置方式 | 可用性 | 结论 |
|---|---|---|---|
| AtomGit | `.gitcode/workflows/*.yml`（`stages:` 包 `jobs:`） | 流水线需内测开通 | 配置保留，跑不了 |
| Gitee 流水线 | **纯网页点击，无配置文件** | 企业版专享 + 核分计费 | 不可用（[26 §2.5]） |
| GitLink DevOps | 文档站是 Docusaurus SPA，chunk 请求返回 HTML 兜底 | 未能读到真实配置格式 | 无法验证，不采用 |
| **GitHub Actions** | `.github/workflows/*.yml` | 正常 | **采用** |

GitLink 那条的阻塞点值得记下来：`https://help.gitlink.org.cn/assets/js/3912.bfdd4891.js`
返回 `Content-Type: text/html`（21520 字节的 SPA 兜底页），而同一个目录下的
`main.598694f4.js` 返回 `application/javascript`（452133 字节）。**说明这是文档站本身的
路由问题，不是我的抓取方式问题。** 在只有营销话术（"支持自定义配置"）而没有可读格式
的情况下写配置文件，会得到一份"看起来配好了但永远不触发"的 YAML——那正是本仓库
反复记录的失败模式。

## 2. 双远端推送

两个平台的凭据彼此独立，`git push --all` 不能一次带两个 remote，所以固化成脚本：

```bash
npm run push:all              # 推 master 到 origin(AtomGit) + github
npm run push:all -- --dry-run
```

`tools/push-all.sh` 的要点：

1. **退出码必须真实**。初版写成 `git push ... | sed 's/^/    /'` 后判 `$?`，
   读到的是 `sed` 的退出码——于是两端都失败时脚本返回 0。
   实测证据（修复前）：`bash tools/push-all.sh --dry-run` → 两端都 ❌ 但 `EXIT=0`。
   修法：先 `out=$(git push ...)`、`rc=$?`，再 `printf | sed`。
2. **一端失败不回滚另一端**。两个平台短暂不一致是正常状态，重跑会补齐；
   回滚反而制造更大的不一致。
3. 已成 lint 规则 #15（见 §4）。

GitHub 远程用 `https://github.com:443/...`：本机全局 `url.*.insteadOf` 把
`https://github.com/` 重写到镜像站，而镜像**只代理拉取、不代理推送**。
显式写 `:443` 可让该规则不匹配。实测直连 0.8s，比镜像（1.95s）还快。

## 3. 在全新 clone 里逐条实测（这正是 CI 会做的事）

CI 失败最常见的根因是"本机能跑、干净环境不能跑"。所以没有只检查 YAML 语法，
而是 `git clone` 一份到 `/tmp/ci-sim`，把每个 job 的每条命令跑一遍：

| job | 实测结果 |
|---|---|
| `check` — `npm ci` | ✅ 5 包，3s |
| `check` — `npm run typecheck` | ✅ rc=0 |
| `check` — `npm test` | ✅ **223/223** |
| `check` — `lint-harness` | ✅ 15/15 |
| `check` — `check-consistency` | ✅ 31/31 |
| `check` — `verify-design-doc` | ✅ 156/156 |
| `check` — `verify-mutants` | ✅ 8/8 |
| `perf` — 启动 p50/p95 | ✅ **p50=22ms p95=33ms**（门槛 150ms，余量 4.5×） |
| `artifacts` — `sbom` | ✅ 3.7KB，许可证缺失 0 |
| `artifacts` — `bench` | ✅ rc=0 |
| `artifacts` — `index`（CI 是新 clone，无 `.codegraph`） | ✅ 60 文件 / 1376 节点 / 832ms |
| `artifacts` — `graph-correctness --sample 60` | ✅ precision **0.967** / recall **1.0** |
| `lowspec` — `lowspec-bench` | ✅ 3/3 达标 |

lockfile 含 6 个平台的可选二进制（`@colbymchenry/codegraph-{linux,darwin,win32}-*`），
`engines.node >= 22.18` 已声明——这两点是 `npm ci` 在 Linux runner 上能否成功的前提，
已确认无需额外处理。

## 4. 实测发现的 3 个真问题（都已修）

### 4.1 `graph-correctness` 不达标也返回 0（CI 门禁是装饰品）

两个 workflow 里都有这一步，但脚本从头到尾没有 `process.exit`。
含义：无论 precision 掉到多少，CI 都绿。

修法：

```js
if (!out.meets) process.exit(1);
```

**已验证它能失败**（原则 8 要求）：

```
node tools/graph-correctness.mjs . --sample 0   → meet­s: false, rc=1
node tools/graph-correctness.mjs . --sample 60  → meets: true,  rc=0
```

`--sample 0` 那行同时验证了「防空真」：空样本给出 `NO_PRECISION_SAMPLE` 并判失败，
不会因为 `tp+fp=0` 而算成 1.0。

### 4.2 我误读了自己的输出（差点得出错误结论）

第一次看到干净 clone 的输出是：

```json
"precision": 0.95,
"recall": 0.85,
```

我据此以为"precision 从 0.971 掉到 0.95，正好压在门槛上，CI 会 flaky"。
实际上 `0.95/0.85` 是 **`targets`（门槛）**，不是实测值；真实实测在同一份 JSON 的
`tp=29 fp=1 fn=0` → **precision 0.967 / recall 1.0**，与主仓一致。

复核方法（不靠肉眼）：

```bash
node -e "const r=require('/tmp/gc.json');console.log(r.precision,r.recall,r.tp,r.fp,r.fn)"
```

这条记在这里的理由：**"数字异常"的第一嫌疑永远是测量口径，不是实现退化**——
本仓库已因此误判过三次（23 §3 的行级/文件级口径、低配查询延迟的测量点、以及这次）。

### 4.3 workflow 里 `$MODE` 在同一 step 内读不到

```yaml
echo "MODE=user" >> $GITHUB_ENV
echo "cgroup 模式: $MODE"        # ← 永远是空
```

写入 `$GITHUB_ENV` 的值要到**下一个 step** 才成为环境变量。已删掉那行误导性输出，
并把 `sudo systemd-run` 改为 `sudo -n`（无免密 sudo 时快速失败而不是卡在密码提示）。

## 5. 一处放宽，说明理由

CI 的启动延迟门槛是 **150ms**，本机实测 24–26ms、干净 clone 22–33ms。

为什么不是 80ms（06 §3.1 的设计值）：CI 机器比开发机慢且抖动大，卡 80ms 会产生
与代码无关的红灯。这个 job 要抓的是**"有人把 import 挪回顶层"这类 +40ms 级别的退化**，
150ms 对它有足够判定力。**放宽门槛不是放弃判定——是选对了要判定什么。**

## 6. 两个平台的分工

| 平台 | 角色 | 状态 |
|---|---|---|
| AtomGit `bytepanda/modou-harness` | 主仓（历史完整，含全部 docs/evidence） | ✅ 已推送至 `11eee63` |
| GitHub `tianfupanda/modou-harness` | CI 执行平台 | 🔶 等待有凭据的推送 |

GitHub 侧当前只有 `Initial commit`（仅 `LICENSE`）。本地原先**没有** LICENSE 文件，
已从 GitHub 取回 Apache-2.0 原文补齐——两个平台的文件集因此一致。

## 7. 诚实的边界

1. **GitHub runner 上没跑过。** 本文所有 ✅ 来自本地全新 clone 模拟，不是真实 CI 运行。
   差别可能出现在：runner 的 Node 24 具体小版本、网络到 npm registry、runner 的
   cgroup 能力（`sudo -n systemd-run` 在 GitHub runner 上大概率不可用 → 走
   `MODE=none` 降级分支，该分支已实测可跑）。
2. **本机没有 GitHub 凭据**（无 `gh`、无 PAT、无 SSH key、`~/.git-credentials` 只有 AtomGit）。
   推送 GitHub 这一步需要你提供凭据或自行执行。
3. **一致性检查是人工的**：两份 workflow 目前检查项一致（已用同一组 grep 核对），
   但没有 lint 规则强制它们同步——AtomGit 那份跑不起来时容易悄悄漂移。

## 8. 复跑

```bash
# 本地模拟 CI（推荐：与 CI 完全同构）
git clone . /tmp/ci-sim && cd /tmp/ci-sim && npm ci
npm run ci

# 只验证门禁有效
node tools/graph-correctness.mjs . --sample 0;  echo "应为 1，实际 $?"
node tools/graph-correctness.mjs . --sample 60; echo "应为 0，实际 $?"

# 双推
npm run push:all -- --dry-run
```

## 9. 除你我之外，谁能证明

| 证据源 | 证明什么 |
|---|---|
| GitHub Actions 的 `evidence-<sha>` artifact（SBOM/bench/graph-correctness） | 每次提交的门禁结果可下载、可重算 |
| `graph-correctness.mjs --sample 0` 返回 1 | 门禁不是装饰品，任何人可复现 |
| 干净 clone + `npm run ci` | CI 的步骤不依赖本机残留状态 |
| GitHub 提交页的 status check | 独立于我们本地的判定 |
