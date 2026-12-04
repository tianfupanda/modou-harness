# 51 npm 安装：这个包从来没能在安装后运行

> 状态：**已修复并真机验证**（2026-12-03）。
> 验证：`npm i -g --prefix /tmp/x ./modou-cli-0.1.0.tgz` → `modou doctor` 全绿 → 真实需求跑通。

## 1. 问题：安装后直接崩

```bash
$ npm i -g --prefix /tmp/x ./modou-cli-0.1.0.tgz
$ modou doctor
启动失败：Stripping types is currently unsupported for files under node_modules,
for "file:///tmp/x/lib/node_modules/modou-cli/src/cli.ts"
```

**Node 的类型剥离不作用于 `node_modules` 下的文件**，而 `bin/modou.mjs` 直接
`import('../src/cli.ts')`。全局安装 = 装进 `node_modules`，于是整个 `.ts` 方案失效。

### 1.1 为什么一直没发现

**所有测试都在源码目录里跑。** `npm test`、CI、所有评测脚本——它们的工作目录都是仓库根，
那里 `src/*.ts` 不在 `node_modules` 下，类型剥离正常工作。

**这是「三档状态」里第一档和第二档之间的盲区**：代码在（库已实现）、
测试过（CLI 已接入），但**从没验证过安装形态**。

## 2. 修法：加编译步骤

| 项 | 改动 |
|---|---|
| `tsconfig.build.json` | 新增：`noEmit: false`、`outDir: dist`、**`rewriteRelativeImportExtensions: true`** |
| `package.json` | 加 `build` 脚本、`prepublishOnly: npm run build`、`files` 加 `dist/` |
| `bin/modou.mjs` | 按「是否在 node_modules 里」选目标 |

### 2.1 `rewriteRelativeImportExtensions` 是关键

源码里所有 import 都带 `.ts` 后缀（61 处：25 静态 + 36 动态）——那是 Node 类型剥离的硬要求。
但编译产物的后缀必须是 `.js`。

**手动改 61 处风险太高**（漏一个就是运行时 `MODULE_NOT_FOUND`）。
TypeScript 5.7+ 的 `rewriteRelativeImportExtensions` 让编译器自动改写。

实测：`grep -c "\.ts'" dist/cli.js` → **0**，动态 import 也正确改成了 `./model.js`。

### 2.2 `bin/modou.mjs` 的优先级

```js
const inNodeModules = here.includes(`${sep}node_modules${sep}`);
const target = (!inNodeModules && existsSync(srcTs)) ? srcTs : built;
```

**源码优先，dist 兜底。** 反过来的话，开发时改了 `src` 却跑的是过期 `dist`——
那是最难查的一类「改了没生效」。而安装后 `src/*.ts` 也在包里（`files` 带了 `src/`），
但 `node_modules` 下类型剥离不可用，所以必须走 `dist`。

## 3. 真机验证

```bash
$ npm i -g --prefix /tmp/modou-install3 ./modou-cli-0.1.0.tgz
added 3 packages in 2s

$ modou --version
modou 0.1.0                      # 22ms

$ cd /tmp/realproj && modou doctor
✓ node: v24.20.0 (ts=strip)
✓ node:sqlite: 可用
✓ MODOU_BASE_URL / MODOU_MODEL / 四档模型
✗ 代码图谱: 未初始化（运行 modou index）    ← 正常，还没建图
✓ 沙箱: bubblewrap 可用（--unshare-net）
✓ TUI: 非 TTY（自动纯流式）
```

### 3.1 真实需求测试

装完后用一个**真实需求**验证（不是修 bug，是加新功能）：

```bash
$ modou index                                  # 2 文件 / 11 节点
$ modou -p "给 cart.ts 加一个 formatMoney(cents: number): string 函数，
            把分转成 ¥12.34 这种格式。负数要显示成 -¥1.00。并且补测试。"
```

**结果**：agent 实现了正确版本（处理负数、补零），测试 5/5 全过。

独立复核（不看 agent 自述）：

```bash
$ node --test test/*.test.ts
ℹ tests 5
ℹ pass 5
ℹ fail 0
```

## 4. 那次真实需求暴露的第二个 bug

agent 在总结里说了一句：

> （测试工具未能识别计数格式，回退看原始输出尾部确认通过数）

查下去发现真 bug：`test` 工具内部走 `dispatch('shell')`，而 shell 的出口处
会把测试输出**压成** `exit=0\npass=5 fail=0 skip=0`。`test` 再对这段**已压缩**文本
调 `parseTestCounts` —— 后者只认 `node --test` 的原始格式（`ℹ pass 5`），于是解析失败。

实测：

```
parseTestCounts("exit=0\npass=5 fail=0 skip=0")  → null
parseTestCounts("ℹ tests 5\nℹ pass 5\nℹ fail 0") → {pass:5,fail:0,skip:0}
```

**这是「压缩」与「解析」两个阶段的顺序错了**：先压缩再解析，解析器当然认不出。

修法：抽出 `runRawShell()`（做沙箱/白名单/授权门，但**不压缩**），
`test` 用它拿原始输出再 `summarizeTestOutput`。

## 5. 一个测试方法学的坑

第一版我用「测试里跑 `node --test` 子进程」验证这个修复，结果测试全红但代码是对的：

```
Warning: node:test run() is being called recursively within a test file.
skipping running files.
```

**Node 拒绝在测试里递归跑 `node --test`**，子进程根本没跑测试。

改成直接验两个纯函数的行为：

```ts
assert.equal(parseTestCounts(compact), null);      // 压缩格式认不出（bug 的机制）
assert.deepEqual(parseTestCounts(raw), {...});     // 原始格式能解析
assert.ok(!/dispatch\('shell'/.test(codeLines));    // test 分支没走 shell
```

**教训：测试方法本身也要验证可行**，否则会得到「代码对但测试红」的假象。

## 6. 诚实的局限

1. **只在 Linux + Node 24.20 上验证**。Windows/macOS 未测。
2. **`npm publish` 没跑过**。只验证了本地 `npm pack` + 本地安装。
   `prepublishOnly` 会跑 build，但真实发布还涉及 registry 认证与 2FA。
3. **`skills/` 目录在 `files` 里但不存在**——npm 静默忽略，不报错。
   将来加 skills 时不会出问题，但现在那条配置是死的。
4. **真实需求只测了 1 个**（formatMoney）。样本太小，不能说明「安装后 agent 能力如何」。

## 7. 复跑

```bash
npm run build                                  # 产出 dist/
npm pack
npm i -g --prefix /tmp/x ./modou-cli-0.1.0.tgz
PATH=/tmp/x/bin:$PATH modou doctor
```

## 8. 除你我之外，谁能证明

| 证据源 | 证明什么 |
|---|---|
| `dist/` 里的编译产物 | `grep -c "\.ts'" dist/cli.js` = 0，后缀真的改了 |
| 装到临时 prefix 后跑 `doctor` | 不是"源码目录能跑"，是真的安装形态能跑 |
| 独立跑 `node --test` 复核 formatMoney | 不看 agent 自述，测试自己说话 |
| `test/unit.test.ts` 的两条新测试 | 二次解析 bug 有回归保护 |
