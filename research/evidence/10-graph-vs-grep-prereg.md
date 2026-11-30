# 实验 10：图查询 vs grep+read（最小反证）

目的：检验 `docs/00:36` 的"文件读取 −60%、token −35%"在本机是否成立。
仓库：`dataforge-studio`（web/src，266 文件，TS/TSX 约 49k 行，M 规模）。
日期：2026-11-28。执行：lead（单人，非盲）——这是本实验最大的内部效度威胁，已在第 6 节声明。

## 1. 时间线（诚实记录）

1. 读代码，人工确定 5 个 gold 答案（file + symbol）。
2. 跑 Arm A（grep+read 基线）。
3. **冻结本文件**（哈希见文末），然后才跑 Arm B。
4. Arm B 结果回填第 4 节。

## 2. 问题与 gold（跑臂之前已固定）

| id | 问题 | gold 文件 | gold 符号 |
|---|---|---|---|
| q1 | CSV 导出的核心函数在哪 | web/src/api/csv.ts | toCsv |
| q2 | 全局快捷键在哪注册 | web/src/composables/useGlobalKeys.ts | useGlobalKeys |
| q3 | 模态框焦点陷阱在哪 | web/src/composables/useModalFocus.ts | useModalFocus |
| q4 | 告警阈值类型定义在哪 | web/src/api/alertThresholds.ts | AlertThresholds |
| q5 | 侧边栏 live 树失败重试在哪 | web/src/features/sidebar/store.ts | retryLiveTree |

## 3. 协议（两臂同一上限）

- 共同上限：每问工具输出 ≤ 25,000 字符（设计自己的 explore 预算）。
- Arm A：`grep -rn <kw> src | head -200` + `grep -n -A12 -B4 <symbol> <file> | head -200`。
- Arm B：`codegraph explore "<问题>"`（若 CLI 无 explore 则 `search`），输出截到 25,000 字符。
- 判定：输出同时包含 gold 文件路径与 gold 符号 = 正确。
- 指标：字符数（token 代理，两臂同口径）、正确数。

## 4. 结果

### Arm A（已完成）

| id | 字符 | 正确 |
|---|---|---|
| q1 | 4,615 | 是 |
| q2 | 820 | 是 |
| q3 | 4,843 | 是 |
| q4 | 3,638 | 是 |
| q5 | 2,922 | 是 |
| 合计 | **16,838** | 5/5 |

### Arm B（**未执行**）

环境阻塞：`@colbymchenry/codegraph-linux-x64@1.6.5` 解包 309,660,910 B（1,653 文件），本机拉取约 12KB/s，30 分钟仅 71MB。未伪造结果。
判定：**未判定**（既未证实也未否证）。

## 5. 判定规则（跑 B 之前写死）

- 设计声明"读取 −60%、token −35%"。本实验以字符数为代理。
- **若 `chars_B ≥ chars_A` 或 `correct_B < correct_A` ⇒ 该声明在本仓库被否证。**
- 若 `chars_B ≤ 0.65 × chars_A` 且 `correct_B = 5/5` ⇒ 方向成立，可进入 60 任务配对试验。
- 两者之间 ⇒ 方向成立但幅度不足，需调工具描述/结果信封。

## 6. 内部效度威胁（必须先说）

- 单人非盲：我知道 gold，可能无意识地给 A 臂更多优势（A 臂的 follow-up 文件由我选）。
- 样本 5 问、1 仓库、1 模型：只能否证，不能证实。
- 字符数是 token 的代理，中文/代码混合会偏差。

## 7. 冻结哈希

`bb1c13c7fca5d0ba01719374d2a584f10066832531d508149764086305c1fce8`（本文件在跑 Arm B 之前的内容哈希；回填第 4 节后哈希会变，原始值即此）。
