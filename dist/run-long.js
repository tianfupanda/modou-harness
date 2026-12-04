// `modou run long <task.json>` —— 长任务的 CLI 外壳（61 章从 cli.ts 拆出）。
//
// 为什么单独一个文件：cli.ts 曾 822 行（预算 600），其中 runCmd 一个函数 234 行，
// 装了三件互不相关的事（long / resume / plan）。拆出去的不是"为未来造抽象"——
// 它本来就是一条独立的命令实现，有独立的参数、独立的退出码、独立的失败模式。
//
// 这里只做"参数 → 依赖 → 调用"的接线；机制本身在 longrun.ts / orchestrate.ts。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// ── run long <task.json> ──
//
// 长任务入口（12 §5）。与 `run <plan.json>` 的区别：
//   plan  = 组织层按任务卡并行执行（M3）
//   long  = 里程碑串行推进 + 幂等重放 + 止损 + 检查点（M6）
// 两者是不同机制，刻意不合并——混在一起会让阶段 1 的 A/B 配对多一个变量。
export async function runLongCmd(cwd, argv, 
/** 位置参数（已由调用方去掉选项与其值）：[0] 是 'long'，[1] 是 task.json */
positional) {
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
    // approval：从 run long 自己的 --approve 参数建（顶层 o.approve 在子命令里拿不到）。
    const { ApprovalGate: LongGate } = await import("./approval.js");
    const approveArgs = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--approve' && argv[i + 1])
            approveArgs.push(argv[++i]);
    }
    const gate = approveArgs.length ? new LongGate() : undefined;
    if (gate)
        for (const a of approveArgs) {
            if (a.startsWith('net:'))
                gate.grant(a.slice(4), task.runId ?? 'long', '');
        }
    // store：52 章之前这里漏了，导致 tool_calls / turns / coverage_gaps 全不落库，
    // `modou stats` 对长任务完全失明（53 章问题二）。
    let longStore;
    try {
        const { Store } = await import("./store.js");
        longStore = Store.open(join(cwd, '.modou', 'modou.db'));
    }
    catch (e) {
        process.stderr.write(`store 打开失败（不落库，功能不受影响）：${e.message}\n`);
    }
    const ctx = {
        root: cwd, readOnly: false, tasks: [], onTasks: () => { },
        allowShell: true, sandbox: process.env.MODOU_NO_SANDBOX !== '1', graph,
        facts: task.facts,
        // approval：-p 路径有、run long 之前没有——那意味着 R2/R3 出网判定在这条路径上缺失。
        approval: gate,
    };
    // Skill 装载（58 章）。之前这条路径**完全没有** skill：连骨架都没有，
    // 内置 15 个方法论在长任务里一个都用不上。与 approval 是同一类缺陷
    // （ctx 少传字段 → 能力静默失效），只是那次修的是授权门。
    const { loadSkillsInto } = await import("./skill-load.js");
    const skillLoad = loadSkillsInto(ctx, {
        cwd,
        // 长任务允许通过 --skill 激活正文（与 -p 语义一致）
        activate: argv.includes('--skill')
            ? (argv[argv.indexOf('--skill') + 1] === '*' ? '*'
                : (argv[argv.indexOf('--skill') + 1] ?? '').split(',').filter(Boolean))
            : undefined,
        log: m => process.stderr.write(m + '\n'),
        strict: argv.includes('--skill-strict'),
    });
    let lr;
    try {
        lr = LongRun.start({
            root: cwd, runId: task.runId ?? `long-${Date.now().toString(36)}`,
            goal: task.goal, milestones: task.milestones,
            budget: task.budget ?? { tokens: 2_000_000, minutes: 480 },
            approval: gate,
            // --reuse 才允许覆盖同名 run（53 章问题三：默认拒绝，静默覆盖会丢失败轨迹）
            allowReuse: argv.includes('--reuse'),
            executor: makeMilestoneExecutor(cfg, ctx, {
                onText: (t) => process.stderr.write(t),
                onToolStart: (id, name) => process.stderr.write(`\n[${name}] `),
            }, { store: longStore, evidenceLabel: task.runId ?? 'long', skillSection: skillLoad.section }),
        });
    }
    catch (e) {
        // RUN_EXISTS：runId 冲突（53 章问题三）。拒绝而不是静默覆盖。
        process.stderr.write(`${e.message}\n`);
        return 6;
    }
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
export async function runResumeCmd(cwd, argv, 
/** 位置参数：[0] 是 'resume'，[1] 是 run-id */
positional) {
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
            // 与 run long 同一条接线（53 章问题一、二）：续跑出来的里程碑同样要
            // 落库 + 留证据包，否则"崩了再续"的任务在 stats 和证据里都是空白。
            let resumeStore;
            try {
                const { Store } = await import("./store.js");
                resumeStore = Store.open(join(cwd, '.modou', 'modou.db'));
            }
            catch (e) {
                process.stderr.write(`store 打开失败（不落库，功能不受影响）：${e.message}\n`);
            }
            const rctx = {
                root: cwd, readOnly: false, tasks: [], onTasks: () => { },
                allowShell: true, sandbox: process.env.MODOU_NO_SANDBOX !== '1', graph,
            };
            // 续跑同样要装 skill（58 章）：崩了再续出来的里程碑不该比首跑少方法论。
            const { loadSkillsInto } = await import("./skill-load.js");
            const rSkill = loadSkillsInto(rctx, {
                cwd,
                // 续跑没有 --skill 的位置参数，用同名选项
                activate: argv.includes('--skill')
                    ? (argv[argv.indexOf('--skill') + 1] === '*' ? '*'
                        : (argv[argv.indexOf('--skill') + 1] ?? '').split(',').filter(Boolean))
                    : undefined,
                log: m => process.stderr.write(m + '\n'),
                strict: argv.includes('--skill-strict'),
            });
            executor = makeMilestoneExecutor(cfg, rctx, undefined, { store: resumeStore, evidenceLabel: runId, skillSection: rSkill.section });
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
