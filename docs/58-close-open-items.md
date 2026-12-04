# 58 收口 54–57 留下的 5 项

> 状态：**P0/P1 全部闭环并验证**（2026-12-04）。P2（压缩器/observe/eval）按约定另排期。

## 0. 先更正我自己的一个判断错误

54/56 章我报过一个"P0：包体积只剩 9 KB 余量"。**那个判断的指标搞错了。**

05 §2 原文：「默认包目标：**< 1 MB 纯文本、零子进程、零网络**」——管的是
**skill 包的内容**，不是 npm tarball 全量。

实测拆分：

| 目录 | 解压体积 | 说明 |
|---|---:|---|
| `skills/` | 427 KB | **这才是 05 §2 管的**，余量 597 KB，一直很宽裕 |
| `src/` | 283 KB | 与 `dist/` 是同一份代码的两份 |
| `dist/` | 266 KB | 真正被加载的那份 |
| 其它 | 35 KB | |

**我把一个"指标用错"包装成了 P0。** 记在这里，因为它比那些代码缺陷更容易复发——
数字看着吓人，但量的东西不对。

## 1. P0-1 包体积：去掉冗余的 src/（1015 → 732 KB）

`bin/modou.mjs` 在 `node_modules` 下**永远走 `dist/`**（Node 的类型剥离不覆盖
node_modules）。所以安装包里的 `src/` 从头到尾没被加载过，纯占 283 KB。

解法：`package.json` 的 `files` 去掉 `src/`。

**真机验证**（tarball 安装，不是符号链接——`npm i -g .` 会链回源目录，测不出真相）：

```
$ npm pack && npm i -g --prefix /tmp/gi7 ./modou-cli-0.1.0.tgz
$ /tmp/gi7/bin/modou --version            → modou 0.1.0
$ tar tzf modou-cli-0.1.0.tgz | grep -c '^package/src/'   → 0
$ /tmp/gi7/bin/modou -C <repo> -p "..."   → skill: 发现 15 个 / 任务完成 / 3 个测试通过
```

顺便修了 `bin` 的一个体验缺陷：缺 `dist/` 时报 "找不到 /path/dist/cli.js" 并说明
"这是包构建问题，不是你用错了"，而不是原始的 `Cannot find module`。

**门禁**（lint 第 22 条，3 个判据，都做过变异验证）：

| 判据 | 为什么 |
|---|---|
| `skills/` < 1 MB | 05 §2 的硬承诺 |
| 包里不能有 `src/` | 与 dist 重复，永远不加载 |
| 解压余量 ≥ 150 KB | 防止再加 skill 时破线 |

变异：加回 `src/` → 红；塞一个 1.1MB 文件进 `skills/` → 红。

## 2. P0-2 skill 在长任务里根本不存在（比"漏接 preApproved"严重）

我原本以为只是 `preApproved` 没接到 `run long`。实测范围大得多：

```bash
$ grep -n "skillSection" src/run-long.ts    # 零命中
```

**`run long` / `run resume --continue` / 组织臂三条路径，skill 连骨架都没有。**
也就是"内置 15 个方法论"只在 `-p` 一条路径上成立。

这与 54 章 P1-2（ctx 少传 approval）是同一类：**ctx 少传字段 → 能力静默失效**，
而测试全绿。

### 解法：抽一个装载器，三条路径共用

`src/skill-load.ts`（新增）导出 `loadSkillsInto(ctx, opts)`，负责：
- 三个搜索根（项目 > 用户 > 内置）
- `DEFAULT_ENABLED` 优先级排序（规则只有这一份）
- 预授权汇总，**并且回填到 ctx**（57 章踩过的坑：ctx 是值拷贝）
- 诊断输出

三条路径都改成调它。`makeMilestoneExecutor` 与 `runOrg` 增加 `skillSection` 选项。

### 真机验证（模型能逐字复述，这才算证据）

在 `run long` 里让模型回答"你的系统提示里列出了哪些 skill"：

```
summary: 系统提示中列出的 skill 名字为 test-driven-development, systematic-debugging,
verification-before-completion, requesting-code-review, brainstorming,
diagnosing-superpowers, dispatching-parallel-agents, executing-plans,
finishing-a-development-branch, receiving-code-review, subagent-driven-development。
```

**11 个名字逐字对上**——58 章之前这里会是"没有 skill"。

## 3. skill 触发出口补齐：从"记了但没人能查"到 stats 可见

56 章加了 `skill_use` 工具和证据包字段，但 `modou stats` 看不到——又是
53 章问题二那种"出口缺失"。

补了三处：

| 层 | 改动 |
|---|---|
| `store.ts` | 新增 `skill_uses` 表 + `recordSkillUse` / `skillUseStats` |
| `session.ts` | `skill_use` 工具调用时落库 |
| `cli.ts` | `modou stats` 显示"skill 触发统计" |

真机验证：

```
$ modou -C <repo> -p "calc.test.js 三个测试挂了，实现它们" --plain
⏺ skill_use(name: test-driven-development, why: 测试已写好且处于红状态（3 个失败）…)

$ modou stats -C <repo>
skill 触发统计（共 1 类）
  test-driven-development               1 次
```

**闭环**：工具调用 → 证据包 `skills_used` → 数据库 → `stats`。

## 4. P1-4 `file_edit` 预授权的端到端验证（57 章遗留）

57 章只验了 shell 白名单那条，受保护路径写（走 `guardPath`，是另一个函数）没跑过。

造一个 `allowed-tools: [file_edit]` 的 skill，目标是一个 R2 路径
（`.github/workflows/ci.yml`）：

| 臂 | 结果 |
|---|---|
| 不激活 skill | `ERROR(USER): 受保护路径：… 需要 --approve 才能改` |
| 激活 `ci-editor` | `skill 预授权工具：file_edit` → 文件真的改成 `name: ci2` |

## 5. 测试方法上的一次纠错：文本断言抓不住装配错误

我给"执行器有没有把 skillSection 传给 Session"写的第一版断言是**读源码文本**：

```ts
assert.match(orch, /new Session\([^)]*opts\.skillSection \?\? ''/);   // ❌
```

变异验证时把传参改成 `''` —— **它照样绿**，因为字面量 `opts.skillSection` 还在别处。
换了两次写法都不行。

最终分两层，各自说清楚能守什么：

| 层 | 方式 | 能守住什么 | 变异能抓吗 |
|---|---|---|---|
| 纯函数 | `systemPrompt(false, section, '')` 的输出里必须有 section 内容 | 拼接逻辑 | ✅ 撤掉 `${skillSection}` → 红 |
| 装配 | 读源码正则 + 注释说明 | 只防"整行被删" | ❌ 改传参抓不住 |

**第二层我明确标注了它是结构守卫，不是行为断言**——不假装它能证明更多。
要真正行为化，得让 `Session.skillSection` 可观测（挪成构造函数参数或加访问器），
那是另一件事，本次没做。

## 6. 关于 `sessionFactory` 的取舍

为了测装配，我给 `makeMilestoneExecutor` 加了 `sessionFactory` 注入点。
先想过加完又撤回——因为原计划里它只有一个使用点，属于"为测试造抽象"。

后来加回来的理由：`runOrg` **早就有**同一个注入点（生产 + 测试两个真实调用点），
`makeMilestoneExecutor` 缺它才是例外。这不是新抽象，是把已有的模式补齐。

## 7. 验证汇总

```
npm test          372 例（Node 24 与 22.18 两版都跑）
lint-harness      22 条（新增第 22 条：包体积与内容）
check-consistency 31
verify-design-doc 156
```

真机路径：

| 场景 | 结果 |
|---|---|
| tarball 安装 → 起服务 → 跑真实任务 | ✅ 3/3 测试通过 |
| `run long` 里 skill 可见 | ✅ 模型复述 11 个名字 |
| `-p` 触发 → `stats` 可见 | ✅ 1 次 `test-driven-development` |
| R2 路径 A/B 对照 | ✅ 拒 / 放行 |
| `tar` 白名单 A/B/C 三臂 | ✅ 拒 / 放行 / 不传染 |

## 8. 诚实的局限

1. **装配层没有真正的行为断言**（见 §5）。这是已知缺口，不是"已解决"。
2. **触发率仍是 1/3（n=3）**，本次没有改进它——我判断根因可能是 description 是英文
   而任务是中文，但**这个假设没验证**，所以没动。
3. **`observe` / `eval` / 压缩器仍是 0 行**（54 §7 的 P2），本次按约定没碰。
4. **`file_edit` 预授权的 `guardPath` 分支只测了一个路径**（`.github/workflows/`），
   没遍历 R2 模式表。
5. **DEFAULT_ENABLED 的 5 个仍是经验选择**，没有 A/B 支撑"这 5 个比那 5 个更好"。

## 9. 复跑

```bash
npm run check                                   # 372 + 22 + 31 + 156

# P0-1
npm pack --dry-run --json | python3 -c "import json,sys;d=json.load(sys.stdin)[0];\
print(d['unpackedSize']//1024,'KB', any(f['path'].startswith('src/') for f in d['files']))"
# → 732 KB False

# P0-2
modou -C <repo> run long <task.json> 2>&1 | grep 'skill:'

# 触发出口
modou -C <repo> -p "<会触发 skill 的任务>" --plain ; modou stats -C <repo>
```
