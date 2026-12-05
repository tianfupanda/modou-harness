# 63 输入框：readline 与 TUI 抢同一个终端

> 状态：**已修复并量化验证**（2026-12-05）。

## 现象

用户报两条：
1. 输入框不能去掉占位提示 `输入你的任务…`，而且还在不停跳动，输入的内容会被掩盖
2. （同上，抖动问题）

## 根因（两层）

**a) readline 只在"整行回车后"交付文本。** 打字过程中 TUI 一无所知，
`tui.input` 一直是空字符串 → 占位提示永远显示，叠在用户输入上。

**b) TUI 每 560ms 重绘并 `\x1b[K` 清行** → 把 readline 的回显擦掉。

根因是两个程序抢同一个终端。

## 修法

**放弃 readline，改原始模式逐键处理**：

```ts
stdin.setRawMode?.(true);
stdin.on('keypress', (str, key) => {
  if (key?.name === 'return' || key?.name === 'enter') { /* 提交 */ }
  else if (key?.name === 'backspace') { /* 删一个字符 */ }
  else if (str && !key?.ctrl && !key?.meta) tui.setInput(tui.getInput() + str);
});
```

TUI 独占终端，`input` 是唯一真相（空才出占位），回显由 TUI 自己画。

顺带删掉光标闪烁定时器——**闪烁是装饰，抖动是缺陷，冲突时选不抖**。

## 附带的坑：回车键名

真终端发 `\r` → `name='return'`；管道/重定向的 `\n` → `name='enter'`。
只认 `return` 的话，脚本化和 CI 里回车**完全没反应**（"打了字但任务不执行"）。

## 验证

| 指标 | 改前 | 改后 |
|---|---:|---:|
| 占位提示出现次数 | 每帧 | 1 |
| 占位与输入叠加 | 有（`➜ 输入你的任务… ▌test`） | **0** |
