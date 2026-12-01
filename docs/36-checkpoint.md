# 36 影子 ref 检查点

> 状态：**已实现并验证**（2026-12-01）。对应 12 §5.2 与 §7.1 的验收项。
> 复跑：`node --test test/checkpoint.test.ts`

## 1. 要解决的风险

17 章列的第二个缺口：

> **影子 ref 完全没做**。`commit-tree` + `refs/modou/*` + 快照排除表都没有实现。
> "48 次检查点后 HEAD/暂存区副作用为零"这条无法验证，因为检查点本身不存在。

风险编号 R21：**影子 ref 污染用户仓库或重复 commit**。

传统做法（`git stash` / `git add -A && git commit`）会动三样东西：

| 副作用 | 后果 |
|---|---|
| 移动 HEAD | 用户回到分支时发现自己"被提交了" |
| 弄脏暂存区 | 用户精心准备的 `git add` 被覆盖 |
| 跑 hook | pre-commit hook 可能改文件、发通知、甚至推远端 |

外加一个更隐蔽的：`git add -A` 会把 `.run/`（日志里可能有 token）、
`.codegraph/`（41–43MB 索引库）、`.modou/` 一起带进快照。

## 2. 做法（照抄 12 §5.2，因为设计是对的）

```
临时 GIT_INDEX_FILE
  → git read-tree HEAD
  → 从临时索引里 rm --cached 排除目录   ← 关键，见 §4.1
  → git add -f 要进快照的文件
  → git write-tree
  → git commit-tree（固定 author/committer/date）
  → git update-ref refs/modou/<run>/<seq>
```

全程不碰 HEAD、不碰用户 index、不跑 hook。

### 2.1 确定性是幂等的前提

`commit-tree` 的 SHA 依赖 tree + parent + message + **author/committer 的名字与时间**。
默认会用当前时间，于是同样的内容每次得到不同 SHA——「重复 resume 不产生第二个 commit」就无从谈起。

所以固定时间戳：

```ts
const FIXED_DATE = '2000-01-01T00:00:00 +0000';
```

实测验证：同内容两次 commit，SHA 完全相同（`257cff60...`）。

## 3. 实现（`src/checkpoint.ts`，约 170 行）

| 导出 | 作用 |
|---|---|
| `snapshot(root, runId, seq, message?)` | 建快照，返回 `{commit, ref, skipped, reused}` |
| `listCheckpoints(root, runId)` | 按 seq 升序列出 |
| `repoFingerprint(root)` | HEAD / 暂存区 / 脏文件 / lock 残留——验收口径 |
| `canSnapshot(root)` | 是否 git 仓库且有 HEAD |
| `SNAPSHOT_EXCLUDES` | `.run` / `.modou` / `.codegraph` / `node_modules` |

快照过滤（12 §5.2）：

| 规则 | 处理 |
|---|---|
| 单文件 >8MB | 跳过，记 `skipped: {reason:'too-large'}` |
| 命中 `*.pem` / `.env*` / `id_*` / `*.key` | 跳过，记 `reason:'secret'` |
| 排除目录 | 完全不入快照 |

**跳过不阻断执行**——快照是增强，不是验收的一部分。

## 4. 过程中修掉的 3 个缺陷

### 4.1 排除目录仍会进快照

只在"新增文件列表"里过滤是不够的：`read-tree HEAD` 会把**已经提交进 HEAD 的**
`.run/e.jsonl` 一起带进临时索引。

实测：

```
$ git ls-tree -r --name-only HEAD
.run/e.jsonl     ← 已提交，read-tree 会带进来
src/a.ts
```

修法：在 `read-tree` 之后、`write-tree` 之前，从**临时索引**里 `rm -r --cached`
排除目录。这样无论文件是新增的还是早已提交的，都不会进快照。

### 4.2 测试与被测对象共享同一事实来源（假绿）

修完 4.1 后，我写了「排除表里的目录不进快照」的测试，然后**把 `.run` 从
`SNAPSHOT_EXCLUDES` 里删掉**验证它能失败——**它没有失败，仍然 11/11 通过**。

原因是测试这样写：

```ts
for (const dir of SNAPSHOT_EXCLUDES) { ... }   // 测试遍历常量本身
```

把 `.run` 从常量删掉后，循环就不再检查 `.run`。**测试跟着实现一起变，永远通过。**

更糟的是 fixture 也犯了同一个错：

```ts
for (const dir of SNAPSHOT_EXCLUDES) { mkdirSync(dir); ... }   // 目录都不创建了
```

修法：**测试里的清单必须写死**（`['.run', '.modou', '.codegraph', 'node_modules']`），
不能引用被测常量。修完后同样删掉 `.run`，测试立刻红（10 pass / 1 fail）。

这是本仓库第三次遇到"检查与被检查对象共享事实来源"：
前两次是 `check-consistency` 自己算错、`graph-correctness` 用静态数当实测数。
**一个自己会跟着实现变的检查，等于没有检查。**

### 4.3 错误码在属性里，不在 message 里

`assert.throws(() => ..., /NO_GIT_HEAD/)` 匹配的是 `message`，
而 `SnapshotError` 把 code 放在 `error.code` 属性上。

这不算 bug，但值得记：断言要看对地方。改成谓词形式
`(e) => e.code === 'NO_GIT_HEAD'`。

## 5. 验收结果（12 §7.1 的口径）

`48 次检查点后检查用户仓库 → HEAD/暂存区/index/hook 副作用为零`

| 项 | 结果 |
|---|---|
| HEAD 未移动 | ✅（48 次前后 SHA 相同） |
| 暂存区未脏 | ✅（`staged = 0`） |
| 无 `index.lock` 残留 | ✅ |
| 48 个检查点全部建立 | ✅ |
| 排除目录未入快照 | ✅（`.run`/`.modou`/`.codegraph`/`node_modules` 都不在 tree 里） |
| 密钥文件被跳过并记录 | ✅（`server.pem`、`.env`） |
| 同内容复用 commit | ✅（`reused: true`，不产生第二个 ref） |
| 内容变化产生新 commit | ✅（没有错误复用） |
| 确定性 | ✅（删掉 ref 重建，SHA 相同） |

存储开销：48 次快照只产生 **52 个 git 对象**（内容不变时 git 复用 blob/tree），约 208KB。

## 6. 接线（防"有库无入口"）

`src/longrun.ts` 的 `step()` 在**验收通过后**建快照：

```ts
this.rd.append({ ..., note: snapshotNote });
return { ok: true, cached: false, code: 0 };
```

三个设计选择：

1. **放在成功分支**——只在"验收通过"的状态建快照，失败状态的回滚点没有意义。
2. **失败不拖垮 step**——快照是可回溯性增强，不是验收的一部分。catch 住并记进事件。
3. **记录 note**——`snapshot 4f95d34f` 或 `snapshot 失败：<原因>`，否则事后无从查"为什么这步没快照"。

实测端到端：

```
step ok: true
HEAD 未动: true | 暂存区: 0
检查点: [{"seq":0,"commit":"4f95d34f..."}]
```

## 7. 诚实的局限

1. **ref 无限增长。** 每个 seq 一个 ref，长任务跑到 1000 步就有 1000 个 ref。
   设计没要求清理（每次检查点都要能回溯），但也没有 compaction 策略。
2. **`.run/` 若已提交会留在历史里。** 我们能保证它不进**新快照**，
   但如果用户之前提交过 `.run/`，旧 commit 里仍有。快照是叠加在 HEAD 之上的。
3. **没有"恢复到某个检查点"的入口。** 本次只做"建快照"。
   回滚需要 `git checkout <ref> -- .` 之类的操作，涉及覆盖用户工作区，
   风险等级不同，应该单独设计。
4. **只测了本地文件系统。** 没测 Windows（路径分隔符）、没测大仓库（41MB 索引库的排除是逻辑上验证的，没在真实大库上跑）。

## 8. 复跑

```bash
node --test test/checkpoint.test.ts      # 13 例，含 48 次副作用验证

# 手工看一次
node -e "
import('./src/checkpoint.ts').then(m => {
  console.log(m.repoFingerprint('/path/to/repo'));
});
"
```

## 9. 除你我之外，谁能证明

| 证据源 | 证明什么 |
|---|---|
| `test/checkpoint.test.ts` 的 48 次用例 | 副作用为零是可复现的，不是一次性观察 |
| `git ls-tree` 的输出 | 快照内容可以直接看，排除是否生效一目了然 |
| git 的 SHA 本身 | 确定性由 sha 保证，不靠我们自述 |
| 已验证能失败（§4.2） | 测试有判定力，不是跟着实现变 |
