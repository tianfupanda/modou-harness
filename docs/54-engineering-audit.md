# 54 第一次整工程评估：两个 P0 会让用户拿到坏东西

> 状态：**已修复并逐条验证**（2026-12-04）。
> 这是本仓库第一次不做"某个机制对不对"，而是问"整个工程健康吗"。

## 1. 为什么之前没做过

53 章之前的所有章都是**窄口实验**：每章回答一个具体问题，n 有限，结论有边界。
那是有效的，但有个盲区——**没人问过"这 5,700 行里哪些是负债"**。

评估的方法和原则 2/3 一致：**量数据 + 真跑**，不凭印象。

```bash
wc -l src/*.ts                          # 规模
git log --pretty=format: --name-only    # 改动热点
npx -y node@22.18.0 --test test/*.ts    # 在 engines 声称的最低版本上真跑
npm i -g --prefix /tmp/gi .             # 真装一遍，看拿到的是什么
```

## 2. 两个 P0

### 2.1 P0-1：npm 安装拿到的是过期代码

**现象**（实测）：

```bash
$ npm i -g --prefix /tmp/ginstall .
$ /tmp/ginstall/bin/modou --help | grep -c reuse
0                                    # 但源码里有
```

**根因链**（三段，缺一段都推不出这个结果）：

1. `bin/modou.mjs` 在 `node_modules` 下强制走 `dist/`——因为 Node 的类型剥离
   **不覆盖 `node_modules`**（51 章的发现，仍然成立）。
2. `dist/` 提交进了 git，最后一次构建是 09:11；之后 src 又改了 6 个文件。
3. **npm 安装不跑任何构建钩子**。实测三种安装方式：

| 方式 | `build` | `prepare` | `prepack` | `prepublishOnly` |
|---|:--:|:--:|:--:|:--:|
| `npm i -g .` | ✗ | ✓（但依赖 tsc，裸 clone 会失败） | — | ✗ |
| `npm i -g ./x.tgz` | ✗ | ✗ | ✗ | ✗ |
| `npm install`（本地） | ✗ | ✓ | — | ✗ |

所以**发布包里的 `dist/` 只能来自仓库提交的那一份**。`prepare` 看似是解法，
但它在 `git clone && npm i -g .` 场景下会因为拿不到 `tsc` 直接失败——
比"旧代码"更糟。

**这是 51 章结论的漏洞**：那一章修好的是"安装后**能**启动"，
没管"启动的是不是**当前**代码"。测试全绿也发现不了，因为它们跑的是 `src/`。

**修法**：保留提交 `dist/`，加一条能真失败的检查（lint 第 21 条）——
用 `git ls-files dist/` 与**现构建**的产物逐文件比对，不靠 mtime（CI 里 clone
出来 mtime 全一样），也不靠 grep 某个符号（会漏新增/删除）。

**双向验证**：

| 变异 | 结果 |
|---|---|
| 改 `dist/cli.js` 一个字节 | FAIL `cli.js 与当前 src 不一致` |
| 删 `dist/journal.js` | FAIL `ENOENT: dist/journal.js` |
| 改 `src/longrun.ts` 运行时行为（sha256→sha512）但不重建 | FAIL `longrun.js 与当前 src 不一致` |
| 还原 | 21/21 PASS |

还有一个**必须记下的坑**：我先用"改类型注解"做变异，检查没红。原因是
`ExitCode` 是纯类型，编译后消失——**这个检查对纯类型改动是瞎的**。
换成改运行时行为（hash 算法）才验证到。**"检查能失败"本身要挑对变异**。

### 2.2 P0-2：`engines: >=22.18` 是假的

**现象**（实测）：

```
Node 24.20:  验证通过（1 个用例）
Node 22.18:  验证失败 —— 无法解析用例计数
```

**根因**：Node 22 的 `node --test` 默认 reporter 是 **TAP**（`# pass 3`），
Node 24 才默认 **spec**（`ℹ pass 3`）。`parseTestCounts` 只认 spec 格式。
而 `verify` 和 `run long` 的整条验收门都依赖它——**对 22.x 用户全坏**。

**为什么没被发现**：CI 四个 job 全部 `node-version: '24'`。
`engines` 声称的支持范围，**没有任何一个 job 在最低版本上跑过**。

**修法**：`parseTestCounts` 同时认两种 reporter。要点是**TAP 必须用
`TAP version 13` 头锚定**，不能松散匹配 `^# pass`——否则测试自己打印一行
`# pass 5` 就能伪造通过：

```
伪造：# pass 5 但无 TAP 头  → null      ← 正确，不认
TAP 全绿                    → pass 2
TAP 有失败                  → pass 1 fail 1
TAP 有 skip                 → pass 1 skip 1
```

同时发现一个**与 Node 版本无关的既有洞**：空测试文件识别要求路径含分隔符，
于是根目录的 `empty.test.js`（输出 `✔ empty.test.js` + `pass 1`）被当成真实用例
放行了。这正是 12 §5.5 要防的假绿。已一并修掉（整串匹配文件路径）。

**CI 补位**：新增 `min-node` job（Node 22.18），跑单测 + 一段**端到端**
验收门脚本。只跑单测不够——手写样例测不到"22.x 上真实的 reporter 是什么格式"。

**双向验证**：撤掉 TAP 分支 → CI 那段脚本 `验证失败`、退出码 1；还原 → `验证通过`。

## 3. 两个 P1

### 3.1 P1-1：git 的报错漏到用户终端

在一个还没有 commit 的仓库里跑 `-p`，用户会看到：

```
致命错误：有歧义的参数 'HEAD'：未知的版本或路径不存在于工作区中。
```

而代码里明明有 `try/catch` 处理"新仓库无 HEAD"。原因是
`execFileSync` 默认 `stderr: 'inherit'`——**我们处理了失败，但 git 已经先把话说出去了**。

18 处 `execFileSync` 里 14 处没设 `stdio`。逐个核实后修了 4 处真会泄漏的
（`git rev-parse HEAD` / `git diff HEAD` / `git remote get-url origin` /
`git grep`），改成 `['ignore','pipe','pipe']`。

**验证**：改前 `grep -c "致命错误"` = 1，改后 = 0。

### 3.2 P1-2：`ToolContext` 缺字段 = 悄悄关掉安全管控

4 个构造点，字段不一致：

| 位置 | graph | approval | facts |
|---|:--:|:--:|:--:|
| `cli.ts` -p 路径 | ✓ | ✓ | ✗ |
| `run long` | ✓ | ✓ | ✓ |
| `run resume --continue` | ✓ | ✗ | ✗ |
| `orchestrate` 组织臂 | ✓ | ✗ | ✗ |

**关键不是"不一致"，是"不一致的后果"**：

```ts
if (verdict.level === 'R2' && ctx.approval) { ... }   // 缺 approval = 整段跳过 = 放行
```

而同文件的 `guardPath` 在缺 approval 时是**拒绝**的——两条路径策略相反。
也就是"ctx 少传一个字段"这个疏忽，等于悄悄关掉出网管控。

**修法选了 fail-closed 而不是加工厂**：加工厂要求 4 个调用点都记得用；
而把默认改成安全，从根上消除了"忘传"这一类。这与原则 6 一致——
最小改动解决根本问题，不造"为未来准备"的抽象。

**双向验证**（真跑 `dispatch('shell', curl evil.example.com)`）：

| 场景 | 修复前 | 修复后 |
|---|---|---|
| 无 approval | **执行了（放行）** | 拒绝：`R2 需授权…没有启用授权门` |
| 有 approval 但未签该 host | 拒绝 | 拒绝（不变） |

## 4. cli.ts 超预算 37%

822 行 / 预算 600。`runCmd` 一个函数 234 行，装了三件互不相关的事。
拆成：

| 文件 | 行数 | 内容 |
|---|---|---|
| `src/run-long.ts` | 179 | `run long` / `run resume` 的 CLI 外壳 |
| `src/cmds.ts` | 123 | 纯离线命令 index / org / plan + 验收命令加载 |
| `src/cli.ts` | **595** | 参数解析、REPL/TUI、verify/stats、分发 |

拆的是"本来就是三条独立命令"的实现，不是造抽象。**刻意没拆 verify/stats**——
它们紧连 store 与 TUI 输出格式，拆走会逼着把 tui 也抽象一遍。

**拆分中暴露一个既有 bug**：`org` / `plan` / `verify` 用 `process.argv.slice(3)`
硬编码偏移，`-C /tmp/x` 的值会被当成位置参数：

```bash
$ modou org -C /tmp/e2 /tmp/e2/plan.json      # HEAD 上
读取 plan 失败：ENOENT: open '-C'             ← 把 -C 当路径
```

`afterSubcommand()` 就是为这个写的，但这三条命令没用它，也没过滤带值选项。
收敛成 `positionalArgs()`，四处共用。

## 5. 顺带补的门禁

| 门禁 | 拦什么 | 变异验证 |
|---|---|---|
| lint #21 dist 一致性 | npm 用户拿到旧代码 | 3 种变异全部红 |
| lint #12 扩展：HELP **选项**也要一致 | `--reuse` 只进 src 不进 bin，`--help` 看不到 | 删 `--reuse` → 红 |
| CI `min-node` job | engines 声称的最低版本从没被跑过 | 撤 TAP 分支 → 红 |

**这三条的共同点**：原来的检查都只覆盖了"一半"。lint #12 只比命令名不比选项；
CI 只在 24 上跑；测试只跑 `src/` 不跑安装后的产物。

## 6. 评估里被判为"不是问题"的（量完撤回）

诚实记录，避免下一轮重复怀疑：

| 怀疑 | 实测 | 结论 |
|---|---|---|
| 测试 flaky | 连跑 3 轮 353/353 | 不是问题 |
| 测试全是读源码文本的假断言 | 356 块里只有 16 块（4.5%） | 不是问题 |
| `node:sqlite` 在 22.x 需要 flag | 22.18 实测直接可用（只打实验警告） | 我判错了，撤回 |
| 依赖面太广 | 1 个运行时依赖 + lockfile，上游 4 天前更新 | 不是问题 |
| 无图时不能降级 | 无 `.codegraph` 时 `-p` 正常完成 | 不是问题 |

## 7. 剩下的债（没修，记在这）

| 项 | 实测 | 性质 |
|---|---|---|
| `observe` / `eval` | 0 行 vs 预算 300/600 | 设计承诺未实现 |
| 压缩器 | 完全不存在 | 12 §5.4 说能力=四机制，压缩是其一 |
| `graph.ts` | 262 行，0 个直接测试 | 唯一零单测模块 |
| 25 处空 catch | 多数有注释说明是"尽力而为" | 可接受，但要定期复审 |
| `tools/` 33 个脚本 | 22 个无测试引用 | 一次性实验与 CI 门禁混放 |

前两项是**能力建设**，不是 bug。后三项是**卫生问题**，不紧急。

## 8. 诚实的局限

1. **评估只覆盖了"能跑起来的部分"**。并发、多进程写同一个 run、
   超大仓库（>100 万节点）这些没测。
2. **n=1 的安装验证**。只在本机 Linux + npm 上验过，没验 pnpm/yarn/Windows。
3. **CI 的 `min-node` job 没在真 GitHub runner 上跑过**——本地用
   `npx node@22.18.0` 复现了同一段脚本，但 runner 环境差异（glibc、bwrap 可用性）
   可能让结果不同。**这条是待验证假设。**
4. **拆文件的收益没有量化**。我只证明了"行为不变"（端到端复跑 + 357 例全过），
   没证明"更好维护"——那个无法自动化测量。

## 9. 复跑

```bash
npm run check                                  # 357 例 + 21 update lint + 31 一致性 + 156 设计文档
npm run build && git status --short dist/      # 必须无输出（有输出 = dist 落后）

# P0-2
npx -y node@22.18.0 --test test/*.test.ts      # engines 下限必须全绿

# P0-1 真实用户路径
npm i -g --prefix /tmp/gi . && /tmp/gi/bin/modou --help | grep reuse
```
