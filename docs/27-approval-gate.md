# 27 授权门：按能力拒绝，不按二进制名

> 状态：**已实现并验证**（2026-11-30）。对应 12 §5.8 与 09 §R17。
> 结论先行：**沙箱断网只是"网络不通"，不是"显式拒绝"。两者必须并存。**

## 1. 为什么必须做（R17 的现场）

实测：沙箱里执行 `git push`：

```
致命错误：无法访问 'https://github.com/x/y.git/'：Could not resolve host: github.com
```

这是**网络层失败**，不是权限拒绝。含义：

- 沙箱一旦降级（bwrap 不可用，实测 CI runner 常见），这条防线就没了
- 02 §231 的二进制白名单挡不住能力：`git`/`npm`/`node`/`python` 都能出网
- 用户看到的错误是 DNS 失败，无法区分"我拒绝了"和"网断了"

## 2. 实现（`src/approval.ts`，约 170 行）

### 2.1 按能力判定

| 等级 | 判据 | 默认行为 |
|---|---|---|
| R0 | 只读 / 本地操作（`git status`、`npm test`、`ls`） | 允许 |
| R1 | 工作区写（受 04 章租约约束） | 允许 |
| R2 | **出网**：`git push/fetch/pull`、包管理器、`curl/wget`、`gh`、内联脚本里的网络模块 | **拒绝**，需一次性 capability |
| R3 | 改远端历史 / 仓库设置：`push -f`、`push --delete`、`gh repo delete` | **永不自动** |

关键点：**判据是命令语义，不是二进制名**。

```ts
'git push origin master'      → R2   // git 能出网
'git status'                  → R0   // 同一个 git，不出网
'node -e "fetch(1)"'          → R2   // node 白名单挡不住
'python3 -c "import requests"'→ R2
```

### 2.2 一次性 capability

```ts
gate.grant('github.com', runId, stepId);   // 签发
gate.consume('github.com');                // true，用掉即失效
gate.consume('github.com');                // false
```

绑 `run/step`，进程结束即失效。**不做长期许可**——长任务里签一个永久出网许可等于把 R2 永久放开。

### 2.3 受保护路径（R2）

`.github/workflows/**`、`.gitcode/workflows/**`、`.git/config`、`.env*`、`**/secrets/**`
在 `file_edit`/`file_write` 执行前检查，需 `--approve path`。

## 3. 两个必须写清的 bug

### 3.1 `<unspecified>` 被当成通配（安全漏洞）

初版 `consume`：

```ts
c.host === host || c.host === '*' || host === '<unspecified>'
```

`git push` 不写 URL 时 host 是 `<unspecified>`，于是**任何 capability 都能放行**——
签 `wronghost.com` 也能推 `github.com`。与"默认拒绝"完全相反。

**实测发现**：签 `net:wronghost.com` 后 `git push` 仍然执行了。

修法：`<unspecified>` 只匹配 `'*'`。

### 3.2 `<unspecified>` 本身是个设计缺陷

更根本的修法不是放宽匹配，而是**把 host 解析出来**：

```bash
git remote get-url origin     # → https://github.com/a/b.git
                              # → host = github.com
```

这样 capability 能精确到具体主机，不必逼用户签 `--approve net:*`（那等于全局放开）。

实测对比：

| 场景 | 结果 |
|---|---|
| 签 `wronghost.com`，跑 `git push` 到 github.com | **拒绝**（目标 github.com） |
| 签 `github.com`，跑 `git push` | 放行，但沙箱仍断网 |

**最后一行是重点**：授权门放行 ≠ 网络可达。两道防线独立生效：
授权门管"该不该允许"，沙箱管"能不能连"。

## 4. 实测证据

| 场景 | 结果 |
|---|---|
| 无授权门（单 agent）+ R0 | 放行（只靠沙箱） |
| 有授权门 + R2 未签发 | 拒绝，错误信息含 `--approve net:<host>` 指引 |
| 签发后 + R2 | 放行一次 |
| 二次使用 R2 | 拒绝（一次性） |
| `git push -f` | 拒绝（R3 永不自动），**即使签了 capability** |
| 写 `.github/workflows/x.yml` | 拒绝（受保护路径） |

17 例测试覆盖以上全部路径（`test/approval.test.ts`）。

## 5. CLI 用法

```bash
modou -p "..." --approve net:github.com     # 允许出网到 github.com（一次）
modou -p "..." --approve path               # 允许写受保护路径（一次）
```

不给 `--approve` 时不启用授权门——单 agent 交互模式仍靠沙箱兜底，
但那时**只有一道防线**，风险记录在 09 §R17。

## 6. 诚实的局限

1. **命令识别是保守的字符串匹配，不是完整 shell 解析**。
   `bash -c "$(cat evil.sh)"` 这种间接执行识别不到。
   取舍：宁可误报要求确认，不可漏报放行；但**没有做到完备**。
2. **授权门只在给了 `--approve` 时启用**。默认单 agent 路径没有这道门。
   这意味着 R17 在"没给 --approve"时仍然只靠沙箱。
3. ~~长任务未接入~~ —— **已修**（见 §6.1）。
4. **R3 只覆盖了常见形式**（`-f`/`--force`/`--delete`/`gh repo delete`），
   不覆盖所有等价写法（如 `git push origin +main`）。

### 6.1 长任务路径已接入（2026-11-30 补）

`LongRunOptions` 增加 `approval`；`step()` 在跑验收命令**之前**逐条判定：

```
无 approval + npm install（R2） → 授权门拒绝（不是靠 DNS 失败兜底）
签发 registry.npmjs.org + npm install → 放行
R3（git push -f）即使签发         → 拒绝
R0（node --test）                → 不受影响
```

**关键：拒绝原因必须是"R2 需授权"，不能是"exit 1 ≠ 期望 0"或
"Could not resolve host"。** 前者说明授权门生效，后者只是网络碰巧不通——
两者在日志里可区分，测试断言前者的存在（`assert.match(r.error, /R2 需授权/)`）。

不给 `approval` 时长任务**默认拒绝出网**（宁可不跑，不可静默放开）。

## 7. 复跑

```bash
node --test test/approval.test.ts        # 17 例
node -e "import('./src/approval.ts').then(m=>console.log(m.classifyCommand('git push origin master','https://github.com/a/b.git')))"
```