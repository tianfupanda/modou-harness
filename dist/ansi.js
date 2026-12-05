// 终端着色辅助（65 章从 cli.ts 抽出）。
//
// 为什么单独一个文件：cli.ts 有顶层 `main()`，任何 import 都会真的启动 CLI。
// 于是里面的纯函数**无法被测试**——只能靠"复刻一份逻辑"去验，而那样
// 变异验证抓不住任何东西（实测：撤掉 >0 判断，测试照样绿）。
//
// 抽出来之后可以直接 import，测试断言的是真实现。
const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const RED = '\x1b[31m';
const BRIGHT_GREEN = '\x1b[38;5;114m';
/**
 * 给测试计数字符串着色。
 *
 * 真实输出形如 `pass=3 fail=0`（见 tools.ts 的 summarizeTestOutput）。
 *
 * **必须把 `=` 带进正则**。实测 bug：原来的 `(\d+)\s*(失败|fail)` 在
 * `pass=3 fail=0` 上命中的是 **`3 fail`**——把 pass 的 3 当成 fail 的数染红了。
 * 现在只认 `key=value` / `N 通过` 这两种形式。
 *
 * 且**只有 > 0 才着色**：0 是好消息，不该用告警色。
 */
export function highlightCounts(s) {
    return s
        .replace(/pass=(\d+)/g, (m, n) => Number(n) > 0 ? `pass=${BRIGHT_GREEN}${n}${RESET}${DIM}` : m)
        .replace(/(\d+)\s*通过/g, (m, n) => Number(n) > 0 ? `${BRIGHT_GREEN}${n} 通过${RESET}${DIM}` : m)
        .replace(/fail=(\d+)/g, (m, n) => Number(n) > 0 ? `fail=${RED}${n}${RESET}${DIM}` : m)
        .replace(/(\d+)\s*失败/g, (m, n) => Number(n) > 0 ? `${RED}${n} 失败${RESET}${DIM}` : m);
}
