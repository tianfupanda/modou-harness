#!/usr/bin/env node
// --version / --help 快速路径。
//
// 为什么要单独一个 .mjs：TypeScript 类型剥离本身要 25–35ms
// （实测空 .ts 49ms vs 空 .mjs 22ms），所以只要入口是 .ts，
// `--version` 的 p95 就不可能稳定压到 80ms 以内。
//
// 这个文件**不 import 任何 .ts**：只打印字符串然后退出。
// 其余子命令动态转发到真正的 CLI（.ts），那时才付类型剥离的成本。
const VERSION = '0.1.0';

const HELP = `墨斗 Modou ${VERSION} —— 以代码图谱定线的 CLI 编程 harness

用法：
  modou                     交互模式（双栏 TUI）
  modou -p "<task>"         单任务非交互，流式输出到 stdout
  modou -p "<task>" --json  非交互，最终输出结构化结果（CI）
  modou doctor              环境/模型/图谱/沙箱自检
  modou index               建立/更新代码图谱
  modou org <plan.json>     组织层：建任务 DAG、查就绪/租约（无模型）
  modou run <plan.json>     按任务卡组织执行（Lead/Implementer/Verifier）
  modou run long <task.json> 长任务：里程碑串行推进 + 幂等重放 + 止损 + 检查点
      --reuse               覆盖同名 run（默认拒绝：静默覆盖会丢上一次的失败轨迹）
  modou run resume <id>     从 .run/<id> 重放（只读，不花 token）
  modou run resume <id> --continue  重放后继续跑完剩余里程碑（跨进程续跑）
  modou plan "<goal>"       Lead 规划：把目标拆成可验收任务卡（输出 JSON）
  modou verify              独立验证：干净副本复跑验收命令，检测篡改/空测试/flaky
  modou stats               查看落库的覆盖缺口与工具统计

选项：
  -C, --cwd <dir>           工作目录（默认当前目录）
  -p, --print <task>        非交互执行一次任务
      --json                机器可读输出
      --plain               关闭 TUI，纯流式
      --plan-only           只读模式，不允许改文件
      --allow-shell         允许白名单外的命令
      --verify              任务结束后跑独立验证（G4）
      --approve <net:host|path>
                            签发一次性 capability：允许出网到 host 或写受保护路径
      --skill <a,b|*>       激活指定 skill 的正文
      --skill-strict        强制匹配时必须先声明用哪个 skill（触发 20%→100%，但 token +75%）
      --tier <t>            haiku|sonnet|opus|reasoning
      --max-turns <n>       最大轮次（默认 40）
      --trace               --json 时附工具调用明细
  -h, --help                显示帮助
  -v, --version             显示版本

环境变量（全部真实接线）：
  MODOU_BASE_URL / MODOU_AUTH_TOKEN / MODOU_MODEL
  MODOU_DEFAULT_HAIKU_MODEL / MODOU_DEFAULT_SONNET_MODEL
  MODOU_DEFAULT_OPUS_MODEL / MODOU_REASONING_MODEL
`;

const argv = process.argv.slice(2);
if (argv.includes('-v') || argv.includes('--version')) {
  process.stdout.write(`modou ${VERSION}\n`);
  process.exit(0);
}
if (argv.includes('-h') || argv.includes('--help') || argv.length === 0 && !process.stdin.isTTY) {
  // 空参数且非 TTY 时也走帮助：避免 CI 里误触发交互模式
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(HELP);
    process.exit(0);
  }
}

// 其余情况：加载真正的 CLI。
//
// **优先加载 dist/（编译产物）**：npm 全局安装后整个包在 node_modules 下，
// 而 Node 的类型剥离**不作用于 node_modules 里的文件**——
// 只 import ../src/cli.ts 会直接报 "Stripping types is currently unsupported
// for files under node_modules"。这个缺陷只有在真正 npm i -g 之后才暴露，
// 所有源码目录里的测试都发现不了。
//
// 退回 .ts 是为了源码目录直接跑（git clone + npm link 的开发场景），
// 那时没有 dist/ 或者 dist 过期，走类型剥离反而更快。
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, sep } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
// 优先级：**源码优先**，dist 兜底。
// 反过来的话，开发时改了 src 却跑的是过期 dist——那是最难查的一类"改了没生效"。
//
// 58 章：发布包里**不再带 src/**（它和 dist 是同一份代码编译前后的两份，
// 白占 283KB 解压体积）。所以"源码优先"只在源码目录里成立——那里 src/ 一定存在。
// 安装包里 src/ 不存在，existsSync 直接为假，自然走 dist。
// inNodeModules 判断仍然保留：它兜的是"有人把 src/ 也塞进包里"的情况。
const srcTs = join(here, '..', 'src', 'cli.ts');
const built = join(here, '..', 'dist', 'cli.js');
const inNodeModules = here.includes(`${sep}node_modules${sep}`);
const target = (!inNodeModules && existsSync(srcTs)) ? srcTs : built;
// **路径要说清楚**：发布包缺 dist 时，报"找不到 /path/dist/cli.js"比报
// "Cannot find module" 有用得多——后者不会告诉用户"这是包构建问题，不是你用错了"。
if (!existsSync(target)) {
  process.stderr.write(
    `\x1b[31m启动失败：找不到 ${target}\x1b[0m\n`
    + '这个包缺少编译产物（dist/）。如果你是开发者，先跑 `npm run build`；\n'
    + '如果是通过 npm 安装的，说明这个发布包有问题，请反馈。\n',
  );
  process.exit(3);
}

import(target).catch((e) => {
  process.stderr.write(`\x1b[31m启动失败：${e?.message ?? e}\x1b[0m\n`);
  process.exit(3);
});
