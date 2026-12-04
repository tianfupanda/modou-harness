/** 注入块预算：12 §5.4 定的是 ≤300 token/轮。按 3.5 字符/token 估算。 */
export const INJECT_BUDGET_CHARS = Math.floor(300 * 3.5);
/**
 * 把 state 里的事实派生成注入块文本。
 *
 * 预算策略：**按 kind 优先级裁剪**，而不是按条目顺序截断。
 * 为什么：目标丢了整件事就漂了；坑丢了会重复踩。约束比接口更该保住。
 * 顺序截断会在预算紧张时随机丢掉某一类，那是最坏的结果。
 */
export function buildInjectionBlock(state, budgetChars = INJECT_BUDGET_CHARS) {
    const facts = factsFromState(state);
    // 优先级：goal > constraint > pitfall > interface
    const order = ['goal', 'constraint', 'pitfall', 'interface'];
    const rank = (k) => order.indexOf(k);
    const included = [];
    const dropped = [];
    const lines = ['## 必须保持（每轮重建，不进压缩历史）'];
    let used = lines[0].length + 1;
    // 同优先级内保持稳定顺序（按 id），否则每次重建顺序变化会破坏缓存前缀
    const sorted = [...facts].sort((a, b) => rank(a.kind) - rank(b.kind) || a.id.localeCompare(b.id));
    // 先给"有事实未列出"的提示**预留位置**。
    // 否则预算卡死时提示会被一起挤掉，于是模型在不知道信息缺失的情况下继续干活
    // ——这是静默失败，比召回低更危险。实测：预算 60 字符时 2 条约束被丢且无提示。
    const RESERVED_NOTE = 60;
    for (const f of sorted) {
        const line = `- [${f.kind}] ${f.text}`;
        const cost = line.length + 1; // + 换行
        // **目标无条件保住**，不受预留区限制。
        // 12 §0 第 5 条的原话是"压缩最先删掉的是目标与约束"——目标丢了整件事就漂了，
        // 那比超一点预算严重得多。实测：预留区设成"先保提示"后，预算 60 时 goal 被丢，
        // 注入块只剩一句"有 3 条未列出"，等于什么约束都没有。
        if (f.kind === 'goal') {
            lines.push(line);
            included.push(f.id);
            used += cost;
            continue;
        }
        // 其余事实：只在"还够放提示"时才收，否则丢掉并说清
        if (used + cost > budgetChars - RESERVED_NOTE) {
            dropped.push(f.id);
            continue;
        }
        lines.push(line);
        included.push(f.id);
        used += cost;
    }
    if (dropped.length) {
        // 提示优先于任何剩余事实：宁可少一条事实，也不能不说"我丢了东西"
        const note = `（另有 ${dropped.length} 条事实因预算未列出，用 read/query 取）`;
        const cost = note.length + 1;
        // 预算绝对不够时截断提示本身，但保留"有东西丢了"这个信号
        if (used + cost <= budgetChars) {
            lines.push(note);
            used += cost;
        }
        else {
            const short = `（+${dropped.length} 条未列出）`;
            lines.push(short);
            used += short.length + 1;
        }
    }
    return { text: lines.join('\n'), included, dropped, chars: used };
}
/** 从 RunState 提事实：goal + 显式登记的 facts + 从 milestones 派生的接口/坑。 */
export function factsFromState(state) {
    const facts = [{ id: 'goal', kind: 'goal', text: state.goal }];
    // 显式登记的约束/接口/坑（12 §5.4）。没有这个字段时只用 goal/milestones，
    // 不报错——旧 run 的 state.json 里本来就没有它。
    for (const f of state.facts ?? [])
        facts.push({ id: f.id, kind: f.kind, text: f.text });
    for (const m of state.milestones) {
        // 未完成且有验收命令的里程碑才进注入块。
        // 普通交互式会话的 task 清单没有验收命令，全塞进来只会产生 "t1 验收：" 这种空行噪音。
        if (m.status !== 'done' && m.accept.length > 0) {
            facts.push({ id: `accept:${m.id}`, kind: 'interface', text: `${m.id} 验收：${m.accept.join(' && ')}` });
        }
        // 失败过的里程碑是个坑：同一处再犯会被止损拦住
        if (m.status === 'failed') {
            facts.push({ id: `pitfall:${m.id}`, kind: 'pitfall', text: `${m.id} 曾失败，重试前先看 STATE.md 的失败原因` });
        }
    }
    return facts;
}
/**
 * 粗估 token：与 skills.ts 的 estTokens 同一口径（3.5 字符/token）。
 * 不做 BPE：这里只需要"会不会超预算"的量级判断，精确计费由端点返回的 usage 为准。
 */
export const estTokens = (s) => Math.ceil(s.length / 3.5);
