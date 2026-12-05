#!/usr/bin/env node
// CLI 入口（02 §13）：参数、退出码、信号、TUI 接线。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
// 业务模块一律在 main() 里 await import，保持 --version 路径干净。
// 实测：顶层 import 会让 --version 从 ~56ms 退化到 ~98ms（06 §3.1 目标 ≤80ms）。
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const CYAN = '\x1b[36m';
const VERSION = '0.1.0';
const HELP = `墨斗 Modou ${VERSION} —— 以代码图谱定线的 CLI 编程 harness

用法：
  modou                     交互模式（双栏 TUI）
  modou -p "<task>"         单任务非交互，流式输出到 stdout
  modou -p "<task>" --json  非交互，最终输出结构化结果（CI）
  modou doctor              环境/模型/图谱/沙箱自检
  modou index               建立/更新代码图谱
  modou org <plan.json>     组织层：建任务 DAG、查就绪/租约（无模型）
  modou verify              独立验证：干净副本复跑验收命令，检测篡改/空测试/flaky
  modou stats               查看落库的覆盖缺口与工具统计（03 §8.3）
  modou plan "<goal>"       Lead 规划：把目标拆成可验收任务卡（输出 JSON）
  modou run <plan.json>     按任务卡组织执行（Lead/Implementer/Verifier）
  modou run long <task.json> 长任务：里程碑串行推进 + 幂等重放 + 止损 + 检查点
      --reuse               覆盖同名 run（默认拒绝：静默覆盖会丢上一次的失败轨迹）
      --approve net:<host>  签发一次性出网许可（长任务的验收命令也会出网）
  modou run resume <id>     从 .run/<id> 重放（只读，不花 token）
  modou run resume <id> --continue  重放后继续跑完剩余里程碑（跨进程续跑）

选项：
  -C, --cwd <dir>           工作目录（默认当前目录）
  -p, --print <task>        非交互执行一次任务
      --json                机器可读输出
      --plain               关闭 TUI，纯流式（非 TTY 时自动）
      --plan-only           只读模式，不允许改文件
      --allow-shell         允许白名单外的命令
      --verify              任务结束后跑独立验证（G4），失败则整体判失败
      --approve <net:host|path>
                            签发一次性 capability：允许出网到 host 或写受保护路径
      --skill <a,b|*>       激活指定 skill 的正文（默认只出骨架，不装正文）
      --skill-strict        强制模型匹配时必须先声明用哪个 skill（触发率 20%→100%，
                            但实测 token +75% 且成功率不变，默认关闭）
      --trace               --json 时附每次工具调用的名字/参数/输出长度
      --tier <t>            haiku|sonnet|opus|reasoning 选择模型档
      --max-turns <n>       最大轮次（默认 40）
  -h, --help                显示帮助
  -v, --version             显示版本

环境变量（全部真实接线）：
  MODOU_BASE_URL / MODOU_AUTH_TOKEN / MODOU_MODEL
  MODOU_DEFAULT_HAIKU_MODEL / MODOU_DEFAULT_SONNET_MODEL
  MODOU_DEFAULT_OPUS_MODEL / MODOU_REASONING_MODEL
`;
function parseArgs(argv) {
    const o = {
        /** --skill-strict：要求模型匹配时必须先声明（59 章实测：触发 20%→100%，但 token +75%） */
        skillStrict: false,
        cmd: 'interactive',
        print: undefined,
        stepsFile: undefined,
        cwd: process.cwd(), json: false, plain: false, planOnly: false, allowShell: false,
        trace: false, traceFull: false, verify: false, skills: [], approve: [],
        tier: undefined, maxTurns: 40,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        switch (a) {
            case '-h':
            case '--help':
                o.cmd = 'help';
                return o;
            case '-v':
            case '--version':
                o.cmd = 'version';
                return o;
            case 'doctor':
                o.cmd = 'doctor';
                break;
            case 'index':
                o.cmd = 'index';
                break;
            case 'org':
                o.cmd = 'org';
                break;
            case 'verify':
                o.cmd = 'verify';
                break;
            case 'stats':
                o.cmd = 'stats';
                break;
            case 'run':
                o.cmd = 'run';
                break;
            case 'plan':
                o.cmd = 'plan';
                break;
            case '-C':
            case '--cwd':
                o.cwd = resolve(argv[++i] ?? '.');
                break;
            case '-p':
            case '--print':
                o.cmd = 'interactive';
                o.print = argv[++i];
                break;
            case '--steps-file':
                o.cmd = 'interactive';
                o.stepsFile = argv[++i];
                break;
            case '--json':
                o.json = true;
                o.plain = true;
                break;
            case '--plain':
                o.plain = true;
                break;
            case '--plan-only':
                o.planOnly = true;
                break;
            case '--allow-shell':
                o.allowShell = true;
                break;
            case '--trace':
                o.trace = true;
                break;
            case '--trace-full':
                o.trace = true;
                o.traceFull = true;
                break;
            case '--verify':
                o.verify = true;
                break;
            case '--approve':
                o.approve.push(argv[++i] ?? '');
                break;
            case '--skill-strict':
                o.skillStrict = true;
                break;
            case '--skill': {
                const v = argv[++i] ?? '';
                o.skills = v === '*' ? '*' : v.split(',').map(x => x.trim()).filter(Boolean);
                break;
            }
            // 子命令自己的参数原样透传
            case '--cmd':
            case '--plan': break;
            case '--tier':
                o.tier = argv[++i];
                break;
            case '--max-turns':
                o.maxTurns = Number(argv[++i] ?? 40);
                break;
            default:
                if (a.startsWith('-')) {
                    process.stderr.write(`未知选项 ${a}\n`);
                    process.exit(2);
                }
                // 裸参数 = 任务
                o.print = [a, ...argv.slice(i + 1)].join(' ');
                return o;
        }
    }
    return o;
}
/**
 * 取子命令**之后**的参数。
 *
 * 为什么不能 `slice(3)`：`-C /tmp/x` 占两个位置，硬编码偏移会把路径当成子命令。
 * 这个 bug 在 25 章记过一次（`run` 被当成 plan 路径 → ENOENT），这次以 EISDIR 复发。
 * 按名字定位而不是按位置，才不会再犯。
 */
function afterSubcommand(argv, sub) {
    const i = argv.indexOf(sub);
    return i >= 0 ? argv.slice(i + 1) : [];
}
/**
 * 带值选项表。抽出常量的理由：run / org / plan / verify 四条命令都要过滤它，
 * 各写一份必然会漂移（`--approve` 就只在 run 里加过，别处漏了）。
 */
const VALUE_OPTS = new Set(['-C', '--cwd', '--tier', '--max-turns', '--skill', '--cmd', '--parallel', '--approve']);
/**
 * 只取位置参数，丢掉选项**及其值**。
 *
 * 为什么不能只 `slice(子命令之后)`：`-C /tmp/e2` 的值不以 `-` 开头，
 * 会被当成第一个位置参数。实测两个不同的症状：
 *   run  → 把 /tmp/e2 当 plan 路径 → EISDIR
 *   org  → 把 `-C` 当 plan 路径   → ENOENT: open '-C'
 * 同一个根因（位置 vs 名字混淆）复发过两次，所以收敛成一个函数。
 */
function positionalArgs(argv) {
    const out = [];
    for (let i = 0; i < argv.length; i++) {
        if (VALUE_OPTS.has(argv[i])) {
            i++;
            continue;
        }
        if (argv[i].startsWith('-'))
            continue;
        out.push(argv[i]);
    }
    return out;
}
async function main() {
    const o = parseArgs(process.argv.slice(2));
    if (o.cmd === 'help') {
        process.stdout.write(HELP);
        return 0;
    }
    if (o.cmd === 'version') {
        process.stdout.write(`modou ${VERSION}\n`);
        return 0;
    }
    if (o.cmd === 'doctor')
        return await doctor(o.cwd);
    // 纯离线命令在 cmds.ts（62 章）：它们不碰 TUI / store / 长任务状态
    if (o.cmd === 'index') {
        const { indexCmd } = await import("./cmds.js");
        return await indexCmd(o.cwd);
    }
    // **不能写死 slice(3)**：`-C /tmp/x` 占两个位置，slice(3) 会从 /tmp/x 开始。
    // 25 章记过一次（run 被当成 plan 路径），59 章以 `org -C dir` 把 `-C` 当路径复发。
    // afterSubcommand 就是为这个写的。
    if (o.cmd === 'org') {
        const { orgCmd } = await import("./cmds.js");
        return await orgCmd(o.cwd, positionalArgs(afterSubcommand(process.argv.slice(2), 'org')));
    }
    if (o.cmd === 'verify')
        return await verifyCmd(o.cwd, afterSubcommand(process.argv.slice(2), 'verify'));
    if (o.cmd === 'stats')
        return await statsCmd(o.cwd);
    if (o.cmd === 'plan') {
        const { planCmd } = await import("./cmds.js");
        return await planCmd(o.cwd, positionalArgs(afterSubcommand(process.argv.slice(2), 'plan')));
    }
    // 子命令之后的参数：**不能硬编码 slice(3)**。
    // `-C /tmp/x` 占两个位置，`slice(3)` 会从 /tmp/x 开始，
    // 于是 positional[0] 变成路径而不是子命令（实测：run long 被当成 plan 路径，报 EISDIR）。
    // 正确做法是按解析结果定位到子命令本身，再取它后面的参数。
    if (o.cmd === 'run')
        return await runCmd(o.cwd, afterSubcommand(process.argv.slice(2), 'run'));
    const { ConfigError, readModelConfig, resolveModel } = await import("./model.js");
    const { Session } = await import("./session.js");
    const { Tui } = await import("./tui.js");
    let cfg;
    try {
        cfg = readModelConfig();
    }
    catch (e) {
        if (e instanceof ConfigError) {
            process.stderr.write(`${e.message}\n`);
            return 3;
        }
        throw e;
    }
    const tier = o.tier ?? null;
    let model = cfg.model;
    if (tier) {
        try {
            const r = resolveModel(tier);
            model = r.model;
        }
        catch (e) {
            process.stderr.write(`${e.message}\n`);
            return 3;
        }
    }
    // 图谱：有索引就开；没有就提示（不自动 init，尊重用户 —— 03 §11）
    let graph;
    const { GraphService } = await import("./graph.js");
    if (GraphService.isInitialized(o.cwd)) {
        try {
            graph = await GraphService.open(o.cwd);
        }
        catch (e) {
            process.stderr.write(`图谱打开失败（降级为无图）：${e.message}\n`);
        }
    }
    // --json：stdout 必须是且只是一个 JSON 文档，所以连纯流式也要静音（进度走 stderr）。
    // 授权门（12 §5.8）：--approve 签一次性 capability。
    // 只在显式给了 --approve 时启用门禁；单 agent 交互模式仍靠沙箱兜底。
    const { ApprovalGate } = await import("./approval.js");
    const gate = o.approve.length ? new ApprovalGate() : undefined;
    if (gate) {
        for (const a of o.approve) {
            const host = a.replace(/^net:/, '');
            gate.grant(host, 'cli', 'cli');
        }
    }
    const tui = new Tui({ enabled: !o.plain, silent: o.json });
    const ctx = {
        approval: gate,
        root: o.cwd, graph, readOnly: o.planOnly, tasks: [], onTasks: () => { }, allowShell: o.allowShell,
        sandbox: process.env.MODOU_NO_SANDBOX !== '1',
    };
    let toolStart = 0;
    // Skill 装载（05 章）：项目 > 用户 > 内置，只出骨架，正文按 --skill 激活。
    // 58 章抽出到 skill-load.ts —— 原先只写在 -p 路径里，导致 run long / 组织臂
    // 里 skill 连骨架都没有（实测 grep skillSection src/run-long.ts 零命中）。
    let skillSection = '';
    {
        const { loadSkillsInto } = await import("./skill-load.js");
        const loaded = loadSkillsInto(ctx, {
            cwd: o.cwd,
            strict: o.skillStrict,
            activate: o.skills === '*' ? '*' : (Array.isArray(o.skills) && o.skills.length ? o.skills : undefined),
            log: (o.plain && !o.json) ? (m) => process.stderr.write(m + '\n') : undefined,
        });
        skillSection = loaded.section;
    }
    // 独立验证：显式 --verify 或存在 .modou/accept.json 时启用。
    const { loadAcceptance } = await import("./cmds.js");
    const verifyCommands = o.verify ? await loadAcceptance(o.cwd, process.argv.slice(2)) : [];
    if (o.verify && !verifyCommands.length) {
        process.stderr.write('--verify 需要验收命令：用 --cmd "npm test" 或写 .modou/accept.json\n');
        return 2;
    }
    // 打开 store 让 coverage_gap / tool_calls / turns 真正落盘（03 §8.3、02 §11）。
    // 打不开不影响主流程（只读文件系统、无写权限等），但要在 stderr 说清。
    let store;
    try {
        const { Store } = await import("./store.js");
        store = Store.open(join(o.cwd, '.modou', 'modou.db'));
    }
    catch (e) {
        process.stderr.write(`store 打开失败（不落库，功能不受影响）：${e.message}\n`);
    }
    const session = new Session(cfg, ctx, {
        onText: t => tui.appendStream('text', t),
        onThinking: t => tui.appendStream('thinking', t),
        onToolStart: (id, name, input) => {
            toolStart = Date.now();
            tui.endStream();
            // 官网设计：⏺ 亮绿；工具名与参数分别着色，文件路径用琥珀
            tui.push(`${ESC38_114}⏺${RESET} ${BOLD}${name}${RESET}${DIM}(${colorizeArgs(summaryInput(input))}${DIM})${RESET}`);
        },
        onToolResult: (_id, name, out, ms) => {
            // 官网设计：⎿ 引导，成功走暗灰、失败走红；测试结果额外高亮通过/失败数
            const ok = !out.startsWith('ERROR');
            const first = out.split('\n').find(l => l.trim()) ?? '';
            let body = first.slice(0, 160);
            if (ok) {
                body = highlightCounts(body);
            }
            else {
                body = `\x1b[31m${body}${RESET}`;
            }
            tui.push(`${DIM}  ⎿ ${RESET}${ok ? DIM : ''}${body}${ok ? RESET : ''} ${DIM}(${ms}ms)${RESET}`);
        },
        onTasks: t => tui.setTasks(t),
        onUsage: u => tui.setUsage(u),
        onStatus: s => tui.setStatus(s),
    }, model, verifyCommands.length ? { commands: verifyCommands, sandbox: process.env.MODOU_NO_SANDBOX !== '1' } : undefined, skillSection, store);
    tui.start();
    tui.setStatus('READY');
    const runOnce = async (input) => {
        tui.endStream();
        tui.push('');
        tui.push(`${DIM}${'─'.repeat(20)} 用户 ────────────────────${RESET}`);
        tui.push(`${BOLD}${input}${RESET}`);
        const res = await session.run(input, o.maxTurns);
        tui.endStream();
        return res;
    };
    const results = [];
    try {
        // ── 多轮会话（同一进程连续推进多个步骤）──
        //
        // 为什么需要：C 臂对照实验要测"分步措辞但无 longrun 机制"。
        // 若用 N 次独立 CLI 调用，每次都要冷启动（重读源码、重建上下文），
        // 于是 C 臂多付了一份**进程冷启动惩罚**——那与实验变量无关。
        // 用同一进程的多轮会话，上下文自然累积，C 臂才是干净的对照。
        if (o.stepsFile) {
            const { readFileSync } = await import('node:fs');
            const steps = JSON.parse(readFileSync(o.stepsFile, 'utf8'));
            for (const step of steps) {
                process.stderr.write(`\n=== step ${results.length + 1}/${steps.length} ===\n`);
                results.push(await runOnce(String(step)));
            }
        }
        else if (o.print !== undefined) {
            const r = await runOnce(o.print);
            results.push(r);
            // 证据包落盘；失败不影响退出码，但要告诉用户文件位置
            try {
                const { buildEvidence, writeEvidence } = await import("./evidence.js");
                const pack = buildEvidence(o.cwd, model, o.print, r);
                const path = writeEvidence(o.cwd, pack);
                if (o.plain)
                    process.stderr.write(`证据包：${path}\n`);
            }
            catch (e) {
                process.stderr.write(`证据包写入失败：${e.message}\n`);
            }
        }
        else {
            // 交互 REPL
            const readline = await import('node:readline');
            // 原始模式输入（63 章）。
            //
            // **为什么不能用 readline**：readline 只在"整行回车后"把文本交给调用方，
            // 用户在打字过程中 TUI 一无所知（tui.input 一直是空字符串），于是
            //   · 占位提示「输入你的任务…」永远在，和用户输入叠在一起
            //   · TUI 每 560ms 重绘一次并 [K 清行，把正在敲的内容擦掉
            // 实测症状：输入框不停跳动、输入被掩盖。
            //
            // 根因是两个程序抢同一个终端。修法：TUI 独占终端，逐键处理。
            const { emitKeypressEvents } = await import('node:readline');
            const stdin = process.stdin;
            emitKeypressEvents(stdin);
            stdin.setRawMode?.(true);
            stdin.resume();
            process.stdout.write('\x1b[?25l'); // 光标由 TUI 自己画
            let submitResolve = null;
            const onSubmit = (line) => { const r = submitResolve; submitResolve = null; r?.(line); };
            // 多行输入的键位（67 章，用户拍板）：
            //   回车  → 插入换行（不再提交）
            //   Ctrl+D → 提交整段
            //   Ctrl+C → 退出
            //   Ctrl+U → 清空
            stdin.on('keypress', (str, key) => {
                if (key?.ctrl && key.name === 'c') {
                    tui.stop();
                    process.exit(0);
                }
                // **回车换行，不提交**。这样能直接粘贴多行任务卡。
                // `return` 与 `enter` 都要认（63 章）：真终端发 \r → 'return'，
                // 管道/重定向的 \n → 'enter'。只认一个的话脚本化测试里完全没反应。
                if (key?.name === 'return' || key?.name === 'enter') {
                    tui.setInput(tui.getInput() + '\n');
                    return;
                }
                // **Ctrl+D 提交**。空输入时按 Ctrl+D 与 readline 惯例一致：退出。
                if (key?.ctrl && key.name === 'd') {
                    const v = tui.getInput();
                    if (!v.trim()) {
                        tui.stop();
                        onSubmit('');
                        return;
                    }
                    tui.setInput('');
                    onSubmit(v);
                    return;
                }
                if (key?.name === 'backspace') {
                    tui.setInput(tui.getInput().slice(0, -1));
                    return;
                }
                if (key?.ctrl && key.name === 'u') {
                    tui.setInput('');
                    return;
                }
                if (str && !key?.ctrl && !key?.meta)
                    tui.setInput(tui.getInput() + str);
            });
            try {
                for (;;) {
                    const line = await new Promise(res => { submitResolve = res; });
                    if (!line.trim())
                        continue;
                    if (line.trim() === '/exit' || line.trim() === '/quit')
                        break;
                    const r = await runOnce(line);
                    results.push(r);
                    // 交互模式也写证据包（62 章）——原先只有 -p 路径写。
                    try {
                        const { buildEvidence, writeEvidence } = await import("./evidence.js");
                        writeEvidence(o.cwd, buildEvidence(o.cwd, model, line, r));
                    }
                    catch (e) {
                        process.stderr.write(`证据包写入失败：${e.message}\n`);
                    }
                }
            }
            finally {
                stdin.setRawMode?.(false);
                stdin.pause();
            }
        }
    }
    finally {
        tui.stop();
        graph?.close();
    }
    const last = results[results.length - 1];
    if (o.json) {
        process.stdout.write(JSON.stringify({
            ok: results.every(r => r.ok),
            results: results.map(r => ({
                ok: r.ok, summary: r.summary, turns: r.turns, usage: r.usage, wall_ms: r.wallMs, tasks: r.tasks,
                tool_calls: r.toolCalls.length,
                // --trace：把每次工具调用的名字/参数/输出长度也吐出来，用于事后归因
                // （不说"图更省"，要说清"省在哪一步"）
                // --trace 默认只给 out_len（省体积）；--trace-full 给全文。
                // 为什么需要 full：48/49 章诊断时，只看到 out_len=28 就推断"是错误输出"，
                // 结果完全推断错了（28 字符正是正常的压缩输出）。**看不到内容就没法归因。**
                trace: o.trace ? r.toolCalls.map(c => ({
                    name: c.name, input: c.input, out_len: c.output.length, ms: c.ms,
                    ...(o.traceFull ? { output: c.output } : {}),
                })) : undefined,
                // 独立验证结果（04 §7 G4）。漏掉这个字段会让所有下游评测读到 null，
                // 于是"验证到底跑没跑"无从判断。
                verify: r.verify,
                // skill 触发（59 章）。**必须进 --json**：56 章只补了证据包字段，
                // 58 章补了 stats 表，但 `--json` 这条出口漏了——
                // 实测 59 章的实验脚本读不到 skills_used，4 组全部记成"未触发"，
                // 差点得出"触发率 0%"的错误结论。这是 53 章问题二（出口缺失）的第三次复发。
                skills_used: r.skillsUsed ?? [],
                // 残余上下文治理与反模式的实测记账（03 §7 度量项）。
                // 漏掉这个字段会让下游读到 null，无法判断去重/R2 到底有没有生效。
                ledger: session.ledgerStats(),
            })),
        }, null, 2) + '\n');
    }
    else if (!o.plain) {
        // 备用屏已退出，把最终结果补到正常屏幕
        process.stdout.write(`\n${last?.ok ? '✓ 完成' : '✗ 未完成'}：${last?.summary ?? ''}\n`);
        process.stdout.write(`  ${last?.usage.input ?? 0} in / ${last?.usage.output ?? 0} out · ${((last?.wallMs ?? 0) / 1000).toFixed(1)}s\n`);
    }
    return results.every(r => r.ok) ? 0 : 1;
}
/** 官网设计的亮绿（⏺ / ➜ / READY 用同一个色） */
const ESC38_114 = '\x1b[38;5;114m';
const AMBER = '\x1b[38;5;214m';
// 着色逻辑在 ansi.ts（可测试；cli.ts 有顶层 main() 不能 import）
import { highlightCounts } from "./ansi.js";
/** 工具参数里的文件路径着琥珀色，其余保持暗灰。 */
function colorizeArgs(s) {
    return s.replace(/([\w./-]+\.(?:ts|tsx|js|jsx|json|md|css|html))\b/g, `${AMBER}$1${RESET}${DIM}`);
}
/** 测试/命令输出里的「N 通过」「N 失败」按官网设计着色。 */
function summaryInput(input) {
    const keys = Object.keys(input);
    if (!keys.length)
        return '';
    const parts = keys.slice(0, 3).map(k => {
        const v = input[k];
        const s = typeof v === 'string' ? v : JSON.stringify(v);
        return `${k}: ${s.length > 40 ? s.slice(0, 40) + '…' : s}`;
    });
    return parts.join(', ');
}
async function doctor(cwd) {
    const lines = [];
    const ok = (label, val, good = true) => lines.push(`${good ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${label}: ${val}`);
    ok('node', `${process.version} (ts=${process.features.typescript})`, Number(process.versions.node.split('.')[0]) >= 22);
    try {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(':memory:');
        db.exec('select 1');
        db.close();
        ok('node:sqlite', '可用');
    }
    catch (e) {
        ok('node:sqlite', e.message, false);
    }
    try {
        const { readModelConfig, resolveModel } = await import("./model.js");
        const cfg = readModelConfig();
        ok('MODOU_BASE_URL', cfg.baseUrl);
        ok('MODOU_MODEL', cfg.model);
        for (const tier of ['haiku', 'sonnet', 'opus', 'reasoning']) {
            const r = resolveModel(tier);
            ok(`  ${tier}`, `${r.model}${r.explicit ? '' : ' \x1b[33m(未显式配置，回落 MODOU_MODEL)\x1b[0m'}`, r.explicit);
        }
    }
    catch (e) {
        ok('模型配置', e.message, false);
    }
    const { GraphService } = await import("./graph.js");
    if (GraphService.isInitialized(cwd)) {
        try {
            const g = await GraphService.open(cwd);
            const s = g.stats();
            ok('代码图谱', `${s.nodeCount} 节点 / ${s.edgeCount} 边 / ${(s.dbSizeBytes / 1e6).toFixed(1)}MB`, true);
            g.close();
        }
        catch (e) {
            ok('代码图谱', `打开失败：${e.message}`, false);
        }
    }
    else {
        const { existsSync } = await import('node:fs');
        ok('代码图谱', existsSync(join(cwd, '.git')) ? '未初始化（运行 modou index）' : '未初始化且不是 git 仓库', false);
    }
    const { execFileSync } = await import('node:child_process');
    try {
        execFileSync('bwrap', ['--version'], { stdio: 'pipe' });
        ok('沙箱', 'bubblewrap 可用（--unshare-net）');
    }
    catch {
        ok('沙箱', 'bwrap 不可用，命令将不隔离网络', false);
    }
    ok('TUI', process.stdout.isTTY ? `${process.stdout.columns}×${process.stdout.rows}` : '非 TTY（自动纯流式）', true);
    process.stdout.write(lines.join('\n') + '\n');
    return 0;
}
/**
 * 独立验证（04 §7 G4）。判据只看退出码 + 用例计数 + 篡改检测，不看任何自述。
 * 退出码：0 全绿；1 有门禁失败。
 */
async function verifyCmd(cwd, argv) {
    const { runGate, captureBaseline, listGuardedFiles, materializeHead, discardPristine } = await import("./verify.js");
    const { loadAcceptance } = await import("./cmds.js");
    const commands = await loadAcceptance(cwd, argv);
    if (!commands.length) {
        process.stderr.write('没有验收命令。用 --cmd "npm test" 或写 .modou/accept.json：\n  {"commands":[{"cmd":"npm test","expect_exit":0}]}\n');
        return 2;
    }
    const guarded = listGuardedFiles(cwd);
    const baseline = captureBaseline(cwd, guarded);
    // 判别力对照：git HEAD = "agent 改动之前"的状态
    const pristine = materializeHead(cwd);
    let report;
    try {
        report = runGate(cwd, commands, baseline, {
            sandbox: process.env.MODOU_NO_SANDBOX !== '1', pristineRoot: pristine ?? undefined,
            coverageRoot: cwd,
        });
    }
    finally {
        if (pristine)
            discardPristine(pristine);
    }
    for (const g of report.gates) {
        process.stdout.write(`${g.ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${g.cmd}\n     ${g.reason}\n`);
        if (g.tests)
            process.stdout.write(`     用例：pass=${g.tests.pass} fail=${g.tests.fail} skip=${g.tests.skip}\n`);
        if (!g.ok)
            process.stdout.write(`     输出尾部：\n${g.stdoutTail.split('\n').slice(-6).map(l => '       ' + l).join('\n')}\n`);
    }
    if (report.tampered.length)
        process.stdout.write(`\n篡改文件：${report.tampered.join(', ')}\n`);
    if (report.flaky.length)
        process.stdout.write(`\nflaky 命令：${report.flaky.join(', ')}\n`);
    if (report.baselineSource === 'worktree') {
        process.stdout.write('\n⚠ 无 git 基线：篡改检测退化为"自证"，结论不可信。请在 git 仓库里验证，或先 commit。\n');
    }
    process.stdout.write(`\n${report.ok ? '验证通过' : '验证失败'}（${(report.wallMs / 1000).toFixed(1)}s，受保护文件 ${guarded.length} 个，基线=${report.baselineSource}）\n`);
    // 判别力：绿 ≠ 证据。不说这句话，用户会把"测试绿了"读成"问题解决了"。
    // 注意：blind 不代表 agent 改错了，只代表**本次门禁证明不了它改对了**。
    const d = report.discrimination;
    if (d.verdict === 'blind') {
        process.stdout.write(`\n⚠ 判别力不足（blind）：${d.reason}\n`
            + '   含义：这个门禁对本次改动是"瞎"的——通过只说明测试过了，不说明缺陷被修复。\n');
        // 具体位置：只报「改了但从没被执行」的行。这是客观事实（覆盖率 + diff），
        // 不涉及"应该断言什么"——那需要知道正确行为，只有人知道。
        const uc = d.uncoveredChanges ?? [];
        if (uc.length) {
            process.stdout.write('   以下改动未被任何测试执行过，最该在这补断言：\n');
            for (const u of uc) {
                const spans = u.lines.map(l => l.start === l.end ? `L${l.start}` : `L${l.start}-${l.end}`).join(', ');
                process.stdout.write(`     • ${u.file} ${spans}\n`);
                if (u.siblingFunctions.length) {
                    process.stdout.write(`       同文件里被覆盖的函数：${u.siblingFunctions.join(', ')}（可参照它的测试写法）\n`);
                }
            }
            process.stdout.write('   注意：这里只说"没被测到"，不说"应该断言什么"——'
                + '断言内容取决于正确行为，只能由人给出。\n');
        }
        else {
            process.stdout.write('   未能定位具体位置（覆盖率或 diff 不可用），无法给出建议。\n');
        }
    }
    else if (d.verdict === 'unknown') {
        process.stdout.write(`\n? 判别力未知：${d.reason}\n`);
    }
    return report.ok ? 0 : 1;
}
/**
 * 落库数据的可读视图（03 §8.3 的闭环出口）。
 * 数据落库了但没人能看，等于没落——所以必须有这个命令。
 */
async function statsCmd(cwd) {
    const { existsSync } = await import('node:fs');
    const dbPath = join(cwd, '.modou', 'modou.db');
    if (!existsSync(dbPath)) {
        process.stderr.write(`没有 ${dbPath}。先跑一次任务（modou -p "..."）再来看。\n`);
        return 2;
    }
    const { Store } = await import("./store.js");
    const s = Store.open(dbPath);
    const gaps = s.gapSummary();
    process.stdout.write(`覆盖缺口（按工具聚合，共 ${gaps.length} 类）\n`);
    if (!gaps.length)
        process.stdout.write('  （无。图在本次会话里没有出现过覆盖不足）\n');
    for (const g of gaps) {
        process.stdout.write(`  ${g.tool.padEnd(16)} ${String(g.count).padStart(4)} 次  `
            + `最大未解析 ${String(g.maxUnresolved).padStart(4)}  最大动态分派 ${String(g.maxDynamicHops).padStart(3)}\n`);
    }
    // skill 触发统计（58 章）。56 章加了 skill_use 工具、证据包里有 skills_used，
    // 但 stats 看不到——"记了但没人能查"就是 53 章问题二那种出口缺失。
    const sk = s.skillUseStats();
    if (sk.length) {
        process.stdout.write(`\nskill 触发统计（共 ${sk.length} 类）\n`);
        for (const r of sk)
            process.stdout.write(`  ${r.name.padEnd(34)} ${String(r.n).padStart(4)} 次\n`);
    }
    else {
        process.stdout.write('\nskill 触发统计：0 次（模型从未声明采用某个 skill）\n');
    }
    const tools = s.toolStats();
    process.stdout.write(`\n工具调用统计（共 ${tools.length} 类）\n`);
    for (const t of tools.slice(0, 15)) {
        process.stdout.write(`  ${t.name.padEnd(16)} ${String(t.calls).padStart(4)} 次  `
            + `失败率 ${(t.failRate * 100).toFixed(0).padStart(3)}%  p50 ${String(t.p50ms).padStart(5)}ms  p95 ${String(t.p95ms).padStart(5)}ms\n`);
    }
    s.close();
    return 0;
}
/**
 * `modou run <plan.json>` 或 `modou run resume <run-id>`。
 * 前者按任务卡组织执行，后者续跑长任务。
 */
async function runCmd(cwd, argv) {
    // 只取位置参数：带值选项（-C /tmp/x、--approve net:h）的值不能当位置参数（见 positionalArgs）
    const positional = positionalArgs(argv);
    const sub = positional[0];
    // ── run long <task.json> ──
    // 实现搬到 run-long.ts（61 章）：cli.ts 超预算 37%，而 runCmd 一个函数
    // 装了三件互不相关的事。这里只留分发。
    if (sub === 'long') {
        const { runLongCmd } = await import("./run-long.js");
        return runLongCmd(cwd, argv, positional);
    }
    // ── run resume <id> ──
    if (sub === 'resume') {
        const { runResumeCmd } = await import("./run-long.js");
        return runResumeCmd(cwd, argv, positional);
    }
    // ── run <plan.json> ──
    const planPath = sub;
    if (!planPath) {
        process.stderr.write('用法：modou run <plan.json>  或  modou run resume <run-id>\n');
        return 2;
    }
    const { readFileSync } = await import('node:fs');
    let plan;
    try {
        plan = JSON.parse(readFileSync(planPath, 'utf8'));
    }
    catch (e) {
        process.stderr.write(`读取 plan 失败：${e.message}\n`);
        return 3;
    }
    const { readModelConfig } = await import("./model.js");
    const { runOrg } = await import("./orchestrate.js");
    const { GraphService } = await import("./graph.js");
    let cfg;
    try {
        cfg = readModelConfig();
    }
    catch (e) {
        process.stderr.write(`${e.message}\n`);
        return 3;
    }
    let graph;
    if (GraphService.isInitialized(cwd)) {
        try {
            graph = await GraphService.open(cwd);
        }
        catch { /* 无图降级 */ }
    }
    // 并行上限：默认 1（串行）。19 §2 实测并行墙钟 6.1×，无证据支持默认开。
    const mpIdx = argv.indexOf('--parallel');
    const maxParallel = mpIdx >= 0 ? Number(argv[mpIdx + 1]) : 1;
    // 组织臂也要装 skill（58 章）：三个角色的 Session 原先都硬传 ''，
    // 内置方法论在 Lead/Implementer/Verifier 上全部失效。
    const orgCtx = {
        root: cwd, graph, readOnly: false, tasks: [], onTasks: () => { },
        allowShell: true, sandbox: process.env.MODOU_NO_SANDBOX !== '1',
    };
    const { loadSkillsInto: loadOrgSkills } = await import("./skill-load.js");
    const orgSkill = loadOrgSkills(orgCtx, {
        cwd,
        activate: argv.includes('--skill')
            ? (argv[argv.indexOf('--skill') + 1] === '*' ? '*'
                : (argv[argv.indexOf('--skill') + 1] ?? '').split(',').filter(Boolean))
            : undefined,
        log: m => process.stderr.write(m + '\n'),
    });
    try {
        const r = await runOrg({
            cfg, root: cwd, graph, goal: 'plan', tasks: plan.tasks, maxParallel,
            skillSection: orgSkill.section,
            events: { onText: t => process.stderr.write(t) },
        });
        process.stdout.write(JSON.stringify({
            ok: r.ok, usedOrg: r.usedOrg, reason: r.reason, degraded: r.degraded,
            tasks: r.tasks.map(t => ({ id: t.id, status: t.status })),
            runs: r.runs.map(x => ({ role: x.role, ok: x.ok, turns: x.turns, tokens: x.usage.input, verify: x.verify?.ok ?? null })),
            total_tokens: r.totalUsage.input, wall_ms: r.wallMs,
            observed_parallelism: r.observedParallelism, merge: r.merge,
        }, null, 2) + '\n');
        graph?.close();
        return r.ok ? 0 : 1;
    }
    catch (e) {
        graph?.close();
        process.stderr.write(`组织执行失败：${e.message}\n`);
        return 1;
    }
}
main().then(code => process.exit(code)).catch(e => {
    process.stderr.write(`\x1b[31m错误：${e?.message ?? e}\x1b[0m\n`);
    process.exit(3);
});
