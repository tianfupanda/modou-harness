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
    if (o.cmd === 'index')
        return await indexCmd(o.cwd);
    if (o.cmd === 'org')
        return await orgCmd(o.cwd, process.argv.slice(3));
    if (o.cmd === 'verify')
        return await verifyCmd(o.cwd, process.argv.slice(3));
    if (o.cmd === 'stats')
        return await statsCmd(o.cwd);
    if (o.cmd === 'plan')
        return await planCmd(o.cwd, process.argv.slice(3));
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
    // 默认不装正文——常驻正文会吃掉任务上下文（05 §2.2）。
    let skillSection = '';
    try {
        const { discoverSkills, planLoad } = await import("./skills.js");
        const { buildSkillSection } = await import("./session.js");
        const roots = [
            join(o.cwd, '.modou', 'skills'),
            join(process.env.HOME ?? '', '.modou', 'skills'),
            join(import.meta.dirname ?? '.', '..', 'skills'),
        ];
        const found = discoverSkills(roots);
        if (found.skills.length) {
            const plan = planLoad(found.skills, {
                active: o.skills === '*' ? '*' : (Array.isArray(o.skills) && o.skills.length ? o.skills : undefined),
                systemPromptTokens: 4000,
            });
            skillSection = buildSkillSection(plan.skeleton, plan.bodies);
            if (o.plain && !o.json) {
                process.stderr.write(`skill: 发现 ${found.skills.length} 个，骨架 ${plan.usage.skeleton} token，正文 ${plan.bodies.size} 个（${plan.usage.bodies} token）\n`);
            }
            for (const e of found.errors)
                process.stderr.write(`skill 加载失败：${e.path} → ${e.error}\n`);
            for (const d of plan.dropped)
                process.stderr.write(`skill 未装载：${d.name} → ${d.reason}\n`);
        }
    }
    catch (e) {
        process.stderr.write(`skill 加载异常（不影响主流程）：${e.message}\n`);
    }
    // 独立验证：显式 --verify 或存在 .modou/accept.json 时启用。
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
            tui.push(`${CYAN}⏺${RESET} ${name}(${summaryInput(input)})`);
        },
        onToolResult: (_id, name, out, ms) => {
            const ok = !out.startsWith('ERROR');
            const first = out.split('\n').find(l => l.trim()) ?? '';
            tui.push(`  ${ok ? '' : ''}${ok ? '⎿' : '⎿'} ${ok ? '' : '\x1b[31m'}${first.slice(0, 160)}${ok ? '' : '\x1b[0m'} ${DIM}(${ms}ms)${RESET}`);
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
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
            // TUI 自己画输入行；这里用 readline 只取行
            for await (const line of rl) {
                if (!line.trim())
                    continue;
                if (line.trim() === '/exit' || line.trim() === '/quit')
                    break;
                tui.setInput(line);
                results.push(await runOnce(line));
            }
            rl.close();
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
async function indexCmd(cwd) {
    const { GraphService } = await import("./graph.js");
    try {
        const g = await GraphService.open(cwd);
        const t0 = performance.now();
        const r = await g.index();
        const s = g.stats();
        process.stdout.write(`索引完成：${r.files} 文件 / ${r.nodes} 节点 / ${(performance.now() - t0).toFixed(0)}ms\n`);
        // 库体积必须报出来：预算 ≤10× 源码字节，但该预算只在「自然代码」上成立。
        // 实测同一 10 万行，真实仓库 7.7×、高符号密度合成仓库 15.0×——沉默地超预算
        // 比超预算本身更糟，所以这里主动算并告警。
        const { execSync } = await import('node:child_process');
        let srcBytes = 0;
        try {
            srcBytes = Number(execSync(`find . \\( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.jsx' -o -name '*.py' -o -name '*.go' -o -name '*.rs' \\) -type f -not -path './node_modules/*' -print0 | du -cb --files0-from=- | tail -1 | cut -f1`, { cwd, encoding: 'utf8', shell: '/bin/bash' }).trim()) || 0;
        }
        catch { /* 没有 du/find 的平台只是不报比例 */ }
        const ratio = srcBytes ? s.dbSizeBytes / srcBytes : null;
        // 比例只在样本足够大时有意义：SQLite 有固定开销（一个 2 文件小仓库也会出 0.2MB 库，
        // 算出来 420×）。实测中位数：小仓库 <1MB 源码时该比值无判别力，所以不报、也不告警。
        const MEANINGFUL_MIN_BYTES = 1_000_000;
        const ratioShown = ratio !== null && srcBytes >= MEANINGFUL_MIN_BYTES ? ratio : null;
        process.stdout.write(`${s.nodeCount} 节点 / ${s.edgeCount} 边 / 库 ${(s.dbSizeBytes / 1e6).toFixed(1)}MB` +
            (ratioShown
                // 分档（22 §5 实测支撑）：
                //   真实仓库 7.6×（ACEHarness 12.7MB 源码 / 32,894 节点）
                //   合成高密度 15.0×（每 75 字节一个符号，真实代码是每 380 字节）
                // 所以 10× 只在「自然代码」上成立；超过 15× 提示密度异常，而不是判失败。
                ? ` / ${ratioShown.toFixed(2)}× 源码字节${ratioShown > 15
                    ? '  ⚠ 符号密度异常（>15×），常见于生成代码/大量导出；非缺陷，仅供评估'
                    : ratioShown > 10
                        ? '  （高符号密度仓库，06 §3.3 的 10× 基准面向自然代码）'
                        : ''}`
                : `（源码 ${(srcBytes / 1e3).toFixed(0)}KB，样本过小不计算体积比）`) + '\n');
        g.close();
        return 0;
    }
    catch (e) {
        process.stderr.write(`索引失败：${e.message}\n`);
        return 3;
    }
}
/**
 * 验收命令来源：--cmd 显式给 > .modou/accept.json。
 */
async function loadAcceptance(cwd, argv = []) {
    const i = argv.indexOf('--cmd');
    if (i >= 0 && argv[i + 1])
        return [{ cmd: argv[i + 1], expect_exit: 0 }];
    const { readFileSync } = await import('node:fs');
    try {
        const spec = JSON.parse(readFileSync(join(cwd, '.modou', 'accept.json'), 'utf8'));
        if (Array.isArray(spec.commands) && spec.commands.length)
            return spec.commands;
    }
    catch { /* 没有就返回空 */ }
    return [];
}
/**
 * 组织层 CLI：只做确定性的部分（建图、看就绪、看租约）。
 * 不触发任何模型调用——04 §1.1 的阈值判定和 04 §5 的租约可以离线验证。
 */
async function orgCmd(cwd, argv) {
    const { readFileSync } = await import('node:fs');
    const { TaskGraph, shouldUseOrg } = await import("./org.js");
    const planPath = argv[0];
    if (!planPath) {
        process.stderr.write('用法：modou org <plan.json>\n');
        return 2;
    }
    let plan;
    try {
        plan = JSON.parse(readFileSync(planPath, 'utf8'));
    }
    catch (e) {
        process.stderr.write(`读取 plan 失败：${e.message}\n`);
        return 3;
    }
    try {
        const g = TaskGraph.from(plan.tasks ?? []);
        process.stdout.write(`任务图：${g.all().length} 个任务\n`);
        for (const t of g.all())
            process.stdout.write(`  ${t.status.padEnd(8)} ${t.id.padEnd(12)} ${t.goal.slice(0, 50)}\n`);
        const ready = g.ready();
        process.stdout.write(`就绪：${ready.length ? ready.map(t => t.id).join(', ') : '（无）'}\n`);
        for (const t of g.all()) {
            const singleFile = t.writeScope.length === 1 && !/[*?]/.test(t.writeScope[0]);
            if (singleFile)
                process.stdout.write(`  提示：${t.id} 写域是单个具体文件，按 04 §1.1 阈值应走单 agent。\n`);
        }
        return 0;
    }
    catch (e) {
        process.stderr.write(`组织图构建失败：${e.message}\n`);
        return 2;
    }
}
/**
 * 独立验证（04 §7 G4）。判据只看退出码 + 用例计数 + 篡改检测，不看任何自述。
 * 退出码：0 全绿；1 有门禁失败。
 */
async function verifyCmd(cwd, argv) {
    const { runGate, captureBaseline, listGuardedFiles, materializeHead, discardPristine } = await import("./verify.js");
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
 * `modou plan "<goal>"` —— Lead 规划（04 §4）。
 * 只出任务卡，不执行。输出 JSON 便于 `modou run` 直接吃。
 */
async function planCmd(cwd, argv) {
    const goal = argv.filter(a => !a.startsWith('-')).join(' ').trim();
    if (!goal) {
        process.stderr.write('用法：modou plan "<目标>"\n');
        return 2;
    }
    const { readModelConfig } = await import("./model.js");
    const { planTasks } = await import("./planner.js");
    let cfg;
    try {
        cfg = readModelConfig();
    }
    catch (e) {
        process.stderr.write(`${e.message}\n`);
        return 3;
    }
    const r = await planTasks({ cfg, goal, root: cwd, maxTasks: 4 });
    if (!r.ok) {
        // 规划失败不重试：一次不成说明目标太模糊，重试只会花更多钱得到同样模糊的结果
        process.stderr.write(`规划失败：${r.reason}\n`);
        return 1;
    }
    process.stdout.write(JSON.stringify({ tasks: r.tasks }, null, 2) + '\n');
    process.stderr.write(`规划出 ${r.tasks.length} 个任务（${r.usage.input} in / ${r.usage.output} out）\n`);
    return 0;
}
/**
 * `modou run <plan.json>` 或 `modou run resume <run-id>`。
 * 前者按任务卡组织执行，后者续跑长任务。
 */
async function runCmd(cwd, argv) {
    // 过滤掉带值的选项，否则 `-C /tmp/p2` 的 /tmp/p2 会被当成 plan 路径
    // （实测：报 EISDIR: illegal operation on a directory）。
    const VALUE_OPTS = new Set(['-C', '--cwd', '--tier', '--max-turns', '--skill', '--cmd', '--parallel']);
    const positional = [];
    for (let i = 0; i < argv.length; i++) {
        if (VALUE_OPTS.has(argv[i])) {
            i++;
            continue;
        }
        if (argv[i].startsWith('-'))
            continue;
        positional.push(argv[i]);
    }
    const sub = positional[0];
    // ── run long <task.json> ──
    //
    // 长任务入口（12 §5）。与 `run <plan.json>` 的区别：
    //   plan  = 组织层按任务卡并行执行（M3）
    //   long  = 里程碑串行推进 + 幂等重放 + 止损 + 检查点（M6）
    // 两者是不同机制，刻意不合并——混在一起会让阶段 1 的 A/B 配对多一个变量。
    if (sub === 'long') {
        const taskPath = positional[1];
        if (!taskPath) {
            process.stderr.write('用法：modou run long <task.json>\n');
            return 2;
        }
        const { readFileSync } = await import('node:fs');
        let task;
        try {
            task = JSON.parse(readFileSync(taskPath, 'utf8'));
        }
        catch (e) {
            process.stderr.write(`读取 task 失败：${e.message}\n`);
            return 3;
        }
        // 12 §5.1 规则②：无 accept 的里程碑在解析期直接报错，不等到执行时才发现
        const bad = (task.milestones ?? []).filter((m) => !Array.isArray(m.accept) || !m.accept.length);
        if (bad.length) {
            process.stderr.write(`里程碑缺 accept：${bad.map((m) => m.id).join(', ')}（12 §5.1：必须给可执行命令）\n`);
            return 3;
        }
        const { LongRun } = await import("./longrun.js");
        const { makeMilestoneExecutor } = await import("./orchestrate.js");
        const { readModelConfig } = await import("./model.js");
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
        const ctx = {
            root: cwd, readOnly: false, tasks: [], onTasks: () => { },
            allowShell: true, sandbox: process.env.MODOU_NO_SANDBOX !== '1', graph,
            facts: task.facts,
        };
        const lr = LongRun.start({
            root: cwd, runId: task.runId ?? `long-${Date.now().toString(36)}`,
            goal: task.goal, milestones: task.milestones,
            budget: task.budget ?? { tokens: 2_000_000, minutes: 480 },
            executor: makeMilestoneExecutor(cfg, ctx, {
                onText: (t) => process.stderr.write(t),
                onToolStart: (id, name) => process.stderr.write(`\n[${name}] `),
            }),
        });
        let ok = 0;
        try {
            for (const m of task.milestones) {
                process.stderr.write(`\n=== 里程碑 ${m.id}: ${m.intent ?? '(无 intent)'}\n`);
                const r = await lr.step(m.id, `${m.id}:${m.intent ?? ''}`, m.accept);
                process.stderr.write(`\n→ ${r.ok ? '通过' : '失败'}${r.cached ? '（缓存命中，未重跑）' : ''}${r.error ? '：' + r.error.slice(0, 200) : ''}\n`);
                if (!r.ok) {
                    process.stderr.write(`\n${m.id} 未通过，停止（后续里程碑依赖前序状态）\n`);
                    return 4;
                }
                ok++;
            }
            process.stdout.write(`完成 ${ok}/${task.milestones.length} 个里程碑\n`);
            return 0;
        }
        catch (e) {
            // 止损：StopError 的 code 是 SAME_FAILURE_STREAK / TOO_MANY_FAILURES
            const code = e?.code;
            process.stderr.write(`\n已止损（${code ?? 'UNKNOWN'}）：${e.message}\n`);
            return 3;
        }
        finally {
            lr.finish();
        }
    }
    // ── run resume <id> ──
    if (sub === 'resume') {
        const runId = positional[1];
        if (!runId) {
            process.stderr.write('用法：modou run resume <run-id>\n');
            return 2;
        }
        const { LongRun } = await import("./longrun.js");
        const doContinue = argv.includes('--continue');
        try {
            // --continue 需要执行器（要真跑模型）。不给就退化成纯重放。
            let executor;
            if (doContinue) {
                const { makeMilestoneExecutor } = await import("./orchestrate.js");
                const { readModelConfig } = await import("./model.js");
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
                executor = makeMilestoneExecutor(cfg, {
                    root: cwd, readOnly: false, tasks: [], onTasks: () => { },
                    allowShell: true, sandbox: process.env.MODOU_NO_SANDBOX !== '1', graph,
                });
            }
            const { run, replayed } = LongRun.resume(cwd, runId, executor ? { executor } : {});
            process.stdout.write(`已续跑 run ${runId}：重放 ${replayed} 个已完成步骤（不重复执行）\n`);
            if (doContinue) {
                const r = await run.continueRemaining();
                process.stdout.write(`执行 ${r.ran.length} 个里程碑${r.ran.length ? '：' + r.ran.join(', ') : ''}\n`);
                if (r.skipped.length)
                    process.stdout.write(`跳过 ${r.skipped.length} 个已完成：${r.skipped.join(', ')}\n`);
                // corrected：事件日志说完成过、state.json 的 status 落后，本次只修状态没重跑
                if (r.corrected.length)
                    process.stdout.write(`修正 ${r.corrected.length} 个落后状态（未重跑）：${r.corrected.join(', ')}\n`);
                // 预算用量每轮都打（r.budget 只在耗尽时返回，正常情况从 run 上取）
                const u = r.budget ?? run.budgetUsage();
                process.stdout.write(`预算：token ${u.tokens}${u.budgetTokens ? '/' + u.budgetTokens : '（不限）'} · 墙钟 ${u.minutes}${u.budgetMinutes ? '/' + u.budgetMinutes : '（不限）'} 分钟\n`);
                if (r.failed) {
                    const isBudget = r.failed.startsWith('__BUDGET_');
                    process.stderr.write(isBudget
                        ? `预算耗尽（${r.failed.replace('__BUDGET_', '').replace('__', '').toLowerCase()}），停止\n`
                        : `里程碑 ${r.failed} 失败，停止（后续里程碑依赖前序状态）\n`);
                    run.finish();
                    return isBudget ? 5 : 4;
                }
            }
            run.finish();
            return 0;
        }
        catch (e) {
            // 拒绝场景一律不猜：lock 被占 / ref 不一致 / seq 不连续 都直接失败
            process.stderr.write(`续跑被拒绝：${e.message}\n`);
            return 1;
        }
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
    try {
        const r = await runOrg({
            cfg, root: cwd, graph, goal: 'plan', tasks: plan.tasks, maxParallel,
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
