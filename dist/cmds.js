// 纯离线命令（62 章从 cli.ts 拆出）：index / org / plan，以及验收命令加载。
//
// 为什么这几个在一起：它们都**不碰 TUI、不碰 store、不碰长任务状态**——
// 输入是 argv + cwd，输出是 stdout + 退出码。放在 cli.ts 里时那个文件
// 822 行（预算 600），而 main() 一个函数 209 行、runCmd 234 行，
// 四个东西挤在一起，改任何一条命令都要读一遍无关的 700 行。
//
// 刻意**没有**把 verify/stats 也搬过来：它们紧连 store 与 TUI 的输出格式，
// 搬走会逼着把 tui 也一起抽象——那是"为拆分而拆分"，违反最小改动。
import { join } from 'node:path';
export async function indexCmd(cwd) {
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
export async function loadAcceptance(cwd, argv = []) {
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
export async function orgCmd(cwd, argv) {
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
 * `modou plan "<goal>"` —— Lead 规划（04 §4）。
 * 只出任务卡，不执行。输出 JSON 便于 `modou run` 直接吃。
 */
export async function planCmd(cwd, argv) {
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
