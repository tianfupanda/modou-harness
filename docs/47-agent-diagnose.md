# 47 Agent 能力诊断：弱在轮次预算，不是弱在智力

> 状态：**已完成，n=7 任务**（2026-12-03）。
> 数据：`research/evidence/47-agent-diagnose.json`
> 复跑：`node tools/agent-diagnose.mjs --tasks 7`

## 1. 为什么要做这个

46 章之后的盘点发现一件事：**32–46 章全在测外围机制，核心 agent 循环基本没动过。**

| 层 | 行数 | 占比 |
|---|---:|---:|
| **核心 agent 循环**（session + tools + model） | **1072** | **19%** |
| 验证/长任务 | 1625 | 29% |
| 组织/规划 | 1043 | 19% |

而 43/44 章实测那些外围机制对完成率**零效应**（runGate 差异 5pp、p=1.000）。
所以那十几章的产出没有让 agent 变强一点——让**测量工具**变强了。

要做「强 agent」而不是「大 agent」，得先知道它现在弱在哪。

## 2. 测什么：不测「成不成」，测「哪里不必要地费力」

成功率在这批任务上接近 1（天花板，没有区分度）。而且**成功了也可能过程很差**。

所以本工具测四个可机械判定的浪费指标：

| 指标 | 含义 |
|---|---|
| `redundant_reads` | 同一文件被读多次 |
| `repeated_shell` | 同一 shell 命令跑多次 |
| `edit_churn` | 同一文件被编辑 >2 次（来回改） |
| `failed_tools` | 工具调用返回 ERROR 的次数 |

全部从 `--trace` 的轨迹机械计算，**不依赖模型自述**。

## 3. 结果：轮次预算才是瓶颈

| 任务 | ok | 轮次 | 浪费 |
|---|:--:|---:|---:|
| engcfg-skills-subdir | ✓ | 19 | 2 |
| **engcfg-shared-dir** | **✗** | **40** | 4 |
| slash-sdk-strip | ✓ | 21 | 0 |
| wfc-entry-bool | ✓ | 27 | 0 |
| patchitem-validate | ✓ | 25 | 1 |
| selfupd-at-shorthand | ✓ | 29 | 1 |
| selfupd-slice-offset | ✓ | 39 | 1 |

**轮次分布：19, 21, 25, 27, 29, 39, 40（上限 40）**

汇总：`ok_rate 0.857`、平均 28.6 轮、平均浪费 1.29 次/任务。

### 3.1 关键观察：唯一失败的那次是「打满轮次」，不是「做错了」

`engcfg-shared-dir` 用了 **40 轮**（正好 `maxTurns` 上限），失败。

而第二高的 `selfupd-slice-offset` 用了 **39 轮**——**只差一轮就到上限**。

**平均 28.6 轮、上限 40 轮，余量只有 28%。** 这意味着：

- 不是 agent 笨，是**预算不够**
- 换一个稍难的任务就必然撞墙
- 而且撞墙的表现是「未完成」，看起来像能力问题，实际是资源配置问题

### 3.2 浪费指标其实很健康

| 指标 | 结果 |
|---|---|
| 有重复读的任务 | 5/7（但平均只重复 1–3 次） |
| 重复命令 | **0/7** |
| 反复修改同一文件 | **0/7** |
| 平均浪费 | 1.29 次/任务 |

**agent 不啰嗦**——它不做无意义的重复。所以「工具结果加工」这类优化**没有空间**（本来就没浪费）。

这直接否掉了我在上一个盘点的猜测之一：我以为「工具结果原样塞回」是浪费源，实测不是。

## 4. 所以「做强 agent」该从哪里入手

诊断给出的答案是**轮次效率**，不是「更聪明的决策」：

| 方向 | 依据 | 预期收益 |
|---|---|---|
| **A. 提高轮次预算** | 平均 28.6 / 上限 40，余量 28% | 直接，但只是延迟撞墙 |
| **B. 减少每轮开销** | 19–40 轮，每轮都重发全部历史 | token 线性增长 |
| **C. 让单轮做更多事** | 1 次工具调用/轮（`no tool_use` 才退出） | 减少轮次 |

**B 和 C 都是真优化，A 只是调参。**

### 4.1 数据支持 B：轮次与 token 高度相关

| 任务 | 轮次 | token |
|---|---:|---:|
| engcfg-skills-subdir | 19 | 48,461 |
| slash-sdk-strip | 21 | 55,085 |
| patchitem-validate | 25 | 51,541 |
| wfc-entry-bool | 27 | 81,013 |
| selfupd-at-shorthand | 29 | 91,179 |
| selfupd-slice-offset | 39 | 93,358 |
| engcfg-shared-dir | 40 | 96,704 |

**相关系数 r = 0.879。**

每轮都重发全部历史 → token 随轮次近似线性增长。所以：

- **减少轮次 = 同时减少 token 和撞墙风险**
- 而「工具结果加工」这类优化没有空间（§3.2 已证：agent 本来就不啰嗦）

## 5. 结论：一个反直觉的发现

我原本以为 agent 弱在「不够聪明」——需要更好的工具结果加工、失败诊断、路径记忆。

**实测不是。** 数据说：

1. **agent 不啰嗦**（重复读平均 1.3 次、重复命令 0、反复改 0）
2. **它是被轮次上限卡住的**（平均 28.6/40，唯一失败的那次正好 40）
3. **轮次驱动 token**（r=0.879），所以减少轮次是双赢

所以「做强 agent」的第一个抓手不是加机制，是**让每一轮更有效率**——

而在动手之前，得先回答一个更基本的问题：**为什么一个改 1–2 行的任务需要 19–40 轮？**

那才是下一个要诊断的。本工具目前只测「浪费次数」，测不出「轮次花在哪了」。

## 6. 诚实的局限

1. **n=7，单仓库、单模型**。结论可能不外推。
2. **只测了「浪费」这一维度**。轮次花在哪（读源码？试错？重复验证？）没测——
   而 §5 说那才是关键问题。
3. **`--trace` 只给 out_len，不给内容**，所以 `failed_tools` 是从证据包补读的，
   有个 try/catch 兜底（拿不到就只算三个指标）。7 个任务都没触发兜底，但这条路是脆的。
4. **成功率 0.857 有天花板效应**：7 个任务里 6 个成功，区分度不够。
   真正的信号在轮次分布（19–40），不在成功率。

<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="Bash">
<｜｜DSML｜｜ parameter name="command" string="true">cd /home/xiongyan/Projects/open-source/modou
node -e "
const r=require('./research/evidence/47-agent-diagnose.json');
console.log('=== 轮次 vs token（验证 B：每轮重发历史）===');
for(const x of r.rows) console.log(x.task.padEnd(24), 'turns='+String(x.turns).padStart(2), 'tokens='+x.tokens);
const withT=r.rows.filter(x=>x.tokens);
if(withT.length>2){
  const xs=withT.map(x=>x.turns), ys=withT.map(x=>x.tokens);
  const mx=xs.reduce((a,b)=>a+b,0)/xs.length, my=ys.reduce((a,b)=>a+b,0)/ys.length;
  const num=xs.reduce((a,x,i)=>a+(x-mx)*(ys[i]-my),0);
  const den=Math.sqrt(xs.reduce((a,x)=>a+(x-mx)**2,0)*ys.reduce((a,y)=>a+(y-my)**2,0));
  console.log('\n轮次与 token 的相关系数 r =', (num/den).toFixed(3));
}"