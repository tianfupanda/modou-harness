# 64 max_tokens 截断自动续写（学 Aider）

> 状态：**已实现并真机验证**（2026-12-05）。

## 现象

`✗ 未完成：达到 max_tokens 上限  106725 in / 28517 out` —— 27k token 的输出白费。

根因：撞上限时 Session **直接判失败退出**，不续写。

## 业界做法（一手源码）

Aider `aider/coders/base_coder.py:1492`：撞上限 → 抛 `FinishReasonLength` →
若模型支持 prefill，把已生成内容回贴为 `assistant(prefix: true)` → 再请求接着写；
不支持则 exhausted，并**分别诊断**"输出超限"还是"上下文耗尽"。

## 本机三个硬约束（实测）

1. **网关不支持 assistant prefill**
   `HTTP 400: Model 'deepseek-v4.1-flash-261017' has no declared support for assistant prefill`
   → 只能"回贴为完整 assistant 消息 + 追加指令"。

2. **`tool_use` 的 JSON 被截断就拼不起来**
   实测 `The "paths[1]" argument must be of type string. Received undefined`
   → 续写只对纯文本生效。

3. **模型回复带 `thinking` 块**
   `every(b => b.type === 'text')` 永远 false，续写不触发。
   判据必须是"没有 tool_use"。且 `max_tokens=300` 时预算全被 thinking 吃光、
   text 是空串 → 还要判"有没有真文本"。

## 实现

```ts
shouldContinue(stopReason, content, continues, maxContinues)
// ① max_tokens ② 没 tool_use ③ 有真文本 ④ 未到上限
```

最多 3 轮，内容拼接，usage 累加。耗尽后给可操作诊断。

## 验证

| 场景 | 结果 |
|---|---|
| 预算够（4000） | 续写 0 次，正常完成 |
| 预算不足（700） | 续写 1/3→2/3→3/3，输出连贯（第 7–11 点接着写，没重头） |

变异验证：去掉三条判据中任一条 → 各 1 fail。
