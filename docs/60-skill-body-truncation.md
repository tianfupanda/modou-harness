# 60 `--skill` 加载正文：15 个里 8 个根本装不上

> 状态：**已修复并端到端验证**（2026-12-04）。
> 起因是回答「这些 skill 是否真实生效了」——逐层验下去发现第三条通路是断的。

## 1. 三层验证，第三层断了

| 层 | 判据 | 修复前 |
|---|---|---|
| 1. 模型看得到吗 | 骨架（name + description）进 system prompt | ✅ 默认 5 个全在 |
| 2. 正文能取到吗 | `--skill X` 装载正文 / 默认按需自读 | ✅ 按需自读能通 |
| 3. `--skill` 对大 skill 有效吗 | 超预算时怎么办 | ❌ **15 个里 8 个装不上** |

复现：

```bash
$ modou -C . -p "..." --plain --skill systematic-debugging
skill: 发现 15 个，骨架 599 token，正文 0 个（0 token）
skill 未装载：systematic-debugging → 单 skill 正文 2676 token 超过 2000
```

模型拿到的正文是**空的**，而用户以为装了。

## 2. 两个独立的根因

### 2.1 文档说"截断"，代码做"丢弃"

05 §2 原文：

> 系统提示只放 `name + description + when_to_use`（约 20–50 token/skill）；
> 命中后加载正文（**单 skill ≤ 2K token，超出截断**）

实现是 `continue`——直接丢弃。

后果被放大：内置 15 个里 **8 个超 2000 token**，其中 **3 个是默认启用的**：

| skill | 正文 token | 默认启用 |
|---|---:|---|
| subagent-driven-development | 5567 | |
| executing-plans | 5156 | |
| writing-skills | 4731 | |
| **brainstorming** | **4267** | ✅ |
| writing-plans | 2912 | |
| **test-driven-development** | **2693** | ✅ |
| **systematic-debugging** | **2676** | ✅ |
| finishing-a-development-branch | 2163 | |

最小的是 requesting-code-review 804 token。
**2000 这个上限是 05 章按想象定的，一手实测下它连一半的 skill 都容不下。**

### 2.2 `totalBody` 的 15% 分母是估值，导致总预算只有 600

```ts
const totalBody = Math.min(
  cfg.totalBodyTokens ?? 8000,
  cfg.systemPromptTokens ? Math.floor(cfg.systemPromptTokens * 0.15) : Infinity,
);
// 调用方一直传 systemPromptTokens: 4000 → 15% = 600
```

**600 比最小的 skill 正文（804）还小。** 也就是说即使修好截断，
总预算这一关照样把所有正文挡在外面——`--skill` 在功能上等于被禁用。

`4000` 是 05 章的估值。60 章实测真实系统提示：

```
系统提示（含 skill 骨架）: 819 token
其中 skill 段:              618 token
非 skill 部分:              201 token   ← 15% 该用的分母
```

**非 skill 部分只有 201 token**，比估值小了 20 倍。

## 3. 修法

### 3.1 截断（按文档原意）

```ts
const note = `\n\n<!-- 已截断：原文 ${bodyTokens} token。`
  + `完整内容请 file_read ${s.dir}/SKILL.md -->\n`;
const noteTokens = estTokens(note);
// **落款的 token 必须先扣掉**，否则截完仍超预算
const keepChars = Math.floor(Math.max(perSkill - noteTokens, 100) * 3.5);
```

踩过的坑：第一版先按 `perSkill` 截断、再拼落款 → 2676 → **2021 > 2000**，
照样被总预算丢掉，白忙一场。落款本身占 21 token。

落款还做了两件事：
- 在最后一个换行处断开，避免把一句话截成两半
- 明确告诉模型 `file_read <绝对路径>` 去哪拿完整内容

### 3.2 总预算加下限

```ts
const minBody = cfg.minBodyTokens ?? perSkill;   // 默认 2000
const totalBody = Math.max(Math.min(absolute, byRatio), Math.min(minBody, absolute));
```

15% 的本意是"别让 skill 正文吃掉系统提示太多"，**不是"不许装任何正文"**。
低于一个完整 skill 的量时，按最小可读量算。

## 4. 验证

### 4.1 全部 15 个都能加载了

```
✅ brainstorming                     截断 4267→1994
✅ diagnosing-superpowers            完整装入
✅ dispatching-parallel-agents       完整装入
✅ executing-plans                   截断 5156→1996
✅ finishing-a-development-branch    截断 2163→1978
✅ receiving-code-review             完整装入
✅ requesting-code-review            完整装入
✅ subagent-driven-development       截断 5567→1991
✅ systematic-debugging              截断 2676→1992
✅ test-driven-development           截断 2693→1974
✅ using-git-worktrees               完整装入
✅ using-superpowers                 完整装入
✅ verification-before-completion    完整装入
✅ writing-plans                     截断 2912→1994
✅ writing-skills                    截断 4731→1981
```

修复前：7/15。修复后：**15/15**。

### 4.2 端到端：模型真的读到了正文内容

```
$ modou -C . -p "不要用工具。你收到的 systematic-debugging 正文里，第一步要求做什么？" \
    --plain --skill systematic-debugging

skill: 发现 15 个，骨架 599 token，正文 1 个（1992 token）
skill 正文已截断：systematic-debugging → 2676 → 1992 token

模型回答：
第一步是 **Phase 1: Root Cause Investigation** 的第 1 条 `Read Error Messages Carefully`，
原文中的一句是：「Don't skip past errors or warnings」…
```

模型引用了**截断后正文里的原文**——不是从 description 猜的
（description 只说 "Use when encountering any bug..."，不含 Phase 1 这些字）。

### 4.3 变异验证（3 条，全部能红）

| 变异 | 结果 |
|---|---|
| 退回丢弃 | 34 pass / **3 fail** |
| 落款不扣 token | 35 pass / **2 fail** |
| totalBody 无下限 | 34 pass / **3 fail** |

## 5. 这条缺陷能活这么久的原因

三层验证里，前两层一直是通的，所以「skill 系统可用」这个结论看起来成立。
第三层只有**专门去 activate 一个大 skill** 才会暴露。

而且它失败得很安静：只在 stderr 打一行"未装载"，退出码是 0，
模型正常工作（只是没有方法论）。**这正是 25 章"静默失效"的又一次复现。**

## 6. 诚实的局限

1. **2000 这个上限本身没被重新论证**。我只是把它变成了"截断阈值"而不是"丢弃阈值"。
   合理的上限应该是多少，取决于"正文前 2000 token 够不够用"——这个**没测**。
   截断后模型能否正确执行方法论，也没做 A/B。
2. **`minBodyTokens` 默认等于 `perSkillTokens`**，是个自洽但未经论证的选择。
3. **15% 的分母仍是 `systemPromptTokens: 4000`**，没改成实测的 201。
   我只加了兜底下限，没动调用方传值——因为改了会让总预算从 2000 跳到 8000，
   那是另一个量级的决定，应该单独评估。
4. **`--skill '*'` 仍会因总预算被挡**（一次装 15 个需要 8000+ token）。

## 7. 复跑

```bash
# 全部 15 个可加载
node -e "
Promise.all([import('./src/skills.ts')]).then(([sk])=>{
  const r=sk.discoverSkills(['./skills']);
  for(const s of r.skills){
    const p=sk.planLoad(r.skills,{systemPromptTokens:4000,active:[s.meta.name]});
    console.log(p.bodies.size===1?'✅':'❌', s.meta.name);
  }
});"

# 端到端
modou -C <repo> -p "你收到的 systematic-debugging 正文第一步是什么？" --plain --skill systematic-debugging
```
