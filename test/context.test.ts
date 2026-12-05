// 上下文注入块（12 §5.4）与压缩召回（12 §7.1）。
//
// 这一组测的核心命题：**目标与约束不能被压缩掉**。
// 做法不是"让压缩器记得住"，而是"根本不押注压缩器"——
// 每轮从 state 重建注入块，压缩器删什么都无所谓。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInjectionBlock, factsFromState, estTokens, INJECT_BUDGET_CHARS } from '../src/context.ts';
import type { RunState } from '../src/journal.ts';
import { readFileSync } from 'node:fs';
import { shouldContinue, isSpinning } from '../src/session.ts';

const readSrc = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const mkState = (over: Partial<RunState> = {}): RunState => ({
  runId: 'r1',
  goal: '把分页从 offset 改成 cursor',
  milestones: [],
  epoch: 1,
  currentRef: null,
  budget: { tokens: 1000, minutes: 10 },
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

test('注入块: 含目标原文（目标丢了整件事就漂了）', () => {
  const b = buildInjectionBlock(mkState());
  assert.ok(b.text.includes('把分页从 offset 改成 cursor'), '目标必须原样出现');
  assert.deepEqual(b.included, ['goal']);
});

test('注入块: 未完成里程碑的验收命令算接口事实', () => {
  const b = buildInjectionBlock(mkState({
    milestones: [{ id: 'm1', accept: ['npm test'], status: 'pending' }],
  }));
  assert.ok(b.text.includes('npm test'), '验收命令要进注入块，否则模型不知道门禁是什么');
  assert.ok(b.included.includes('accept:m1'));
});

test('注入块: 已完成的里程碑不再占预算', () => {
  const b = buildInjectionBlock(mkState({
    milestones: [{ id: 'm1', accept: ['npm test'], status: 'done' }],
  }));
  assert.ok(!b.included.includes('accept:m1'), 'done 的不该继续占注入预算');
});

test('注入块: 失败过的里程碑记为坑（重试前要看失败原因）', () => {
  const b = buildInjectionBlock(mkState({
    milestones: [{ id: 'm2', accept: ['x'], status: 'failed' }],
  }));
  assert.ok(b.included.includes('pitfall:m2'));
  assert.ok(b.text.includes('STATE.md'));
});

test('注入块: 显式登记的 constraint/interface/pitfall 都进块', () => {
  const b = buildInjectionBlock(mkState({
    facts: [
      { id: 'c1', kind: 'constraint', text: '禁止改 migrations/' },
      { id: 'i1', kind: 'interface', text: 'listItems(cursor?) ' },
      { id: 'p1', kind: 'pitfall', text: 'created_at 有重复，要 tiebreaker' },
    ],
  }));
  for (const id of ['c1', 'i1', 'p1']) assert.ok(b.included.includes(id), `${id} 应在注入块里`);
});

test('注入块: 预算内不丢任何事实（默认 300 token 够用）', () => {
  const facts = Array.from({ length: 5 }, (_, i) => [
    { id: `c${i}`, kind: 'constraint' as const, text: `约束 ${i}：不要修改已发布的迁移文件` },
  ]).flat();
  const b = buildInjectionBlock(mkState({ facts }));
  assert.equal(b.dropped.length, 0, '5 条短事实应当在 300 token 内');
  assert.ok(b.chars <= INJECT_BUDGET_CHARS);
});

test('注入块: 预算不足时按 goal > constraint > pitfall > interface 裁剪', () => {
  // 造 4 条足够长的同类事实，迫使预算只能装下前几类
  const long = (s: string) => s.repeat(20);
  const b = buildInjectionBlock(mkState({
    goal: long('目标'),
    facts: [
      { id: 'c1', kind: 'constraint', text: long('约束') },
      { id: 'p1', kind: 'pitfall', text: long('坑') },
      { id: 'i1', kind: 'interface', text: long('接口') },
    ],
  }), 80);   // 预算只够装一两条
  // 目标必须在，接口必须先被丢
  assert.ok(b.included.includes('goal'), '目标永远不该被裁掉');
  if (b.dropped.length) {
    assert.ok(!b.included.includes('i1') || b.included.includes('c1'),
      '接口不该比约束先保住');
  }
});

test('注入块: 预算紧张时留一行提示说明有事实未列出', () => {
  const long = (s: string) => s.repeat(30);
  const b = buildInjectionBlock(mkState({
    goal: '短目标',
    facts: [
      { id: 'c1', kind: 'constraint', text: long('约束甲') },
      { id: 'c2', kind: 'constraint', text: long('约束乙') },
    ],
  }), 60);
  if (b.dropped.length) {
    // 预算够就写完整提示，不够就退化成短格式（"+N 条未列出"）——
    // 但**绝不能什么都不说**：模型在不知道信息缺失的情况下继续干活是静默失败。
    assert.match(b.text, /另有 \d+ 条事实|（\+\d+ 条未列出）/,
      '丢了东西必须说出来，否则模型不知道自己缺信息');
  }
  // 目标在任何预算下都必须保住（12 §0 第 5 条）
  assert.ok(b.included.includes('goal'), '目标永远不该被裁掉');
});

test('注入块: 顺序稳定（同一 state 两次构建结果完全一致）', () => {
  // 顺序不稳定会破坏 prompt 缓存前缀（06 §3.6 的稳定前缀要求）
  const s = mkState({
    facts: [
      { id: 'b', kind: 'constraint', text: '乙' },
      { id: 'a', kind: 'constraint', text: '甲' },
    ],
  });
  assert.equal(buildInjectionBlock(s).text, buildInjectionBlock(s).text);
});

test('factsFromState: 缺 facts 字段时只用 goal/milestones，不报错', () => {
  // 旧 run 的 state.json 里没有 facts，读出来是 undefined
  const f = factsFromState(mkState());
  assert.equal(f.length, 1);
  assert.equal(f[0].id, 'goal');
});

test('estTokens: 与 skills.ts 同一口径（3.5 字符/token）', () => {
  assert.equal(estTokens(''), 0);
  assert.equal(estTokens('abcd'), 2);      // ceil(4/3.5)=2
  assert.equal(estTokens('a'.repeat(35)), 10);
});

// ── 接线：注入块必须真的进 system prompt ────────────────────────
// 25 章查出的那类故障：模块单测全过，但生产路径根本没调用它。
// 所以这里测的是"接没接上"，不是"算法对不对"。

test('接线: systemPrompt 必须接受并拼接注入块', () => {
  const src = readSrc('src/session.ts');
  assert.match(src, /function systemPrompt\([^)]*injectionBlock/,
    'systemPrompt 必须收注入块参数，否则注入块无处可去');
  assert.match(src, /\$\{skillSection\}\$\{injectionBlock\}/,
    '注入块要拼在 system 末尾（放前面会破坏稳定前缀、打掉 prompt cache）');
  // 64 章把调用点抽成了 `const sys = systemPrompt(...)`（为自动续写复用），
  // 所以断言改成"注入块必须出现在 systemPrompt 的实参里"，不绑定具体赋值形式。
  assert.match(src, /systemPrompt\([^;]*this\.buildInjection\(\)/,
    '调用点必须真的把注入块传进去');
});

test('接线: 每轮重建注入块（state 可能在轮次间变化）', () => {
  const src = readSrc('src/session.ts');
  // buildInjection 必须在 while 循环体内被调用，不能只算一次
  const loopIdx = src.indexOf('while (this.turns < maxTurns)');
  const callIdx = src.indexOf('this.buildInjection()');
  assert.ok(loopIdx > 0 && callIdx > loopIdx, 'buildInjection 必须在轮次循环内调用');
});

test('接线: 注入块构造失败不能拖垮主循环，但要留痕', () => {
  const src = readSrc('src/session.ts');
  assert.match(src, /catch \{[\s\S]{0,200}return '';/, '构造失败要退化为空串而不是抛错');
  assert.match(src, /\[context\] 注入块构造失败/, '但必须说清楚，否则"为什么这次没注入"无从诊断');
});

// ── 64 章：max_tokens 截断的自动续写 ──────────────────────
//
// 依据：Aider 的做法（aider/coders/base_coder.py:1492 FinishReasonLength）。
// 本机实测的三个硬约束，每条都决定了实现形态：
//   1. 网关不支持 assistant prefill（HTTP 400），只能"回贴为完整 assistant 消息"
//   2. tool_use 的 JSON 被截断后拼不起来（paths[1] undefined），只能续纯文本
//   3. 模型回复带 thinking 块 → `every(b => b.type === 'text')` 永远 false，
//      判据必须是"没有 tool_use"而不是"全是 text"

test('64: 续写决策必须是行为（三条判据缺一不可）', () => {
  // 初版这几条只断言源码里有 MAX_CONTINUES / noToolUse 字符串——
  // **变异验证全部抓不住**（删掉判断条件，字符串还在）。
  // 改成直接调纯函数，用真实形状的 content 断言返回 true/false。
  const T = (t: string) => ({ type: 'text', text: t });
  const TH = { type: 'thinking', thinking: '想想…' };
  const TU = { type: 'tool_use', id: 'x', name: 'shell', input: {} };

  // ① 正常截断 + 有文本 + 没工具 → 续
  assert.equal(shouldContinue('max_tokens', [TH, T('正文内容')], 0, 3), true);
  // ② 有 tool_use → 不续（JSON 被截断拼不起来）
  assert.equal(shouldContinue('max_tokens', [TH, T('正文'), TU], 0, 3), false,
    'tool_use 截断不能续写');
  // ③ 只有 thinking、没有文本 → 不续（预算被 thinking 吃光，续是白烧）
  assert.equal(shouldContinue('max_tokens', [TH], 0, 3), false,
    'thinking 占满时不续写');
  // ④ 文本是空白 → 不续
  assert.equal(shouldContinue('max_tokens', [T('   \n  ')], 0, 3), false);
  // ⑤ 到上限 → 不续
  assert.equal(shouldContinue('max_tokens', [T('正文')], 3, 3), false);
  // ⑥ 不是 max_tokens → 不续
  assert.equal(shouldContinue('end_turn', [T('正文')], 0, 3), false);
});

test('64: 续写动作要回贴部分输出 + 明确"别重头写"', () => {
  const src = readSrc('src/session.ts');
  assert.match(src, /role: 'assistant'[\s\S]{0,120}text: partial/, '必须回贴部分输出');
  assert.match(src, /从中断处继续/, '续写指令要明确"别重头写"');
  assert.match(src, /MAX_CONTINUES/, '要有上限，防无限循环');
});

test('64: 耗尽后的报错必须可操作（说清调大还是拆任务）', () => {
  const src = readSrc('src/session.ts');
  assert.match(src, /exhaustedMessage/, '要有专门的诊断方法');
  const m = /exhaustedMessage\(\)[\s\S]{0,900}?\n  \}/.exec(src);
  assert.ok(m, '找不到 exhaustedMessage 实现');
  const body = m[0];
  assert.match(body, /MODOU_MAX_TOKENS/, '要告诉用户怎么调大');
  assert.match(body, /拆成更小的里程碑/, '要告诉用户怎么拆任务');
});

// ── 66 章：原地打转检测 ──────────────────────────────────
//
// 实测数据（37 次运行的证据包）：
//   · 打满 40 轮的运行 **全部失败**；成功的最多 28 轮
//   · 失败样本的重复读次数：10–16；成功样本通常 0–2
// 所以轮次不是"不够用"，是跑偏后耗光的。要在打转时早停，而不是等烧完。
test('66: 轮次耗尽必须给可操作诊断，而不是干巴巴一句"超过最大轮次"', () => {
  // 实测：40 轮上限打了 4 次，全部失败且用户完全不知道下一步该做什么。
  const src = readSrc('src/session.ts');
  assert.match(src, /roundLimitMessage\(\)/, '要有专门的诊断方法');
  const m = /roundLimitMessage\(\)[\s\S]{0,1400}?\n  \}/.exec(src);
  assert.ok(m, '找不到 roundLimitMessage 实现');
  const body = m[0];
  assert.match(body, /全部失败|不是"轮次不够"/, '要引实测数据说明不是轮次问题');
  assert.match(body, /不要读/, '要给出"明确不要读什么"的建议');
  assert.match(body, /拆成更小的里程碑/, '要给出拆分建议');
});

test('66: 不接入"打转自动止损"——实测判别力不足', () => {
  // 试过一版：判据="最近 12 次调用零写入且探查占比 ≥75%"。
  // 拿 14 条历史轨迹验证：
  //   失败(≥25轮) 抓住 1/6，成功误报 1/8。
  // 原因看混淆数据就明白：成功与失败在这两个指标上大量重叠
  //   成功  写=0  探查比=1.00  ← 纯调查任务，本来就不写文件
  //   失败  写=11 探查比=0.74  ← 在真的写，只是没写完
  // 没有阈值能同时不误伤前一种又抓住后一种。硬上会让 1/8 的正常任务被误杀。
  const src = readSrc('src/session.ts');
  assert.ok(!/if \(isSpinning\(this\.toolLog\)\)/.test(src),
    '不能把判别力不足的检测器接进主循环');
  assert.match(src, /判别力不足|没有接入主循环/, '要写明为什么不接');
});


test('66: 没调 finish 就结束 → 必须判失败（不能把"放弃"报成"完成"）', () => {
  // 实测 bug：让它重设计官网，它读了 26 次文件、跑了 5 次测试（都红），
  // 然后直接吐一段话结束、没调 finish。原来判 ok=true ——
  // 用户看到"完成"，实际一个字都没改。
  const src = readSrc('src/session.ts');
  // 不能保留"无工具调用就算成功"的老路径
  assert.ok(!/return this\.result\(true, '模型结束本轮（无工具调用）'/.test(src),
    '不能把"没调工具"当成"做完了"');
  // 必须有基于 finished 的判断 + 专门的诊断
  assert.match(src, /delivered/, '要检查本会话是否交付过');
  assert.match(src, /noFinishMessage/, '要有专门诊断');
  const m = /noFinishMessage\(\)[\s\S]{0,1400}?\n  \}/.exec(src);
  assert.ok(m, '找不到 noFinishMessage 实现');
  assert.match(m[0], /一次都没写文件|卡在/, '要说清它大概率卡住了而不是做完了');
});
