#!/usr/bin/env node
// 压缩召回测量（12 §7.1）：注入 20 条关键事实，压缩后测验，召回 ≥95%。
//
// **为什么不用模型判定**：17 章当初把这条列为"未做"的理由是"需要模型参与判定
// 压缩后还记不记得"。那个前提是错的——事实是明确的字符串，召回可以用
// 字符串包含来判。这样同一份输入永远得到同一个数，不受模型版本影响。
//
// 测的是三件事（缺一不可）：
//   A. 注入块单独使用时的召回     —— 目标/约束/接口/坑有没有被完整保住
//   B. 模拟压缩后的召回           —— 历史被砍光，只剩注入块时还剩多少
//   C. 预算压力下的召回           —— 预算收紧时，丢的是不是"该丢的"
//
// C 是这次的重点：12 §0 第 5 条说"压缩最先删掉的是目标与约束"，
// 所以要验证的是**优先级裁剪是否真的按 kind 生效**，而不是"总数够就行"。
//
// 用法：node tools/recall-eval.mjs [--json out.json] [--budget 1050]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verdict as _verdict } from './lib.mjs';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const JSON_OUT = arg('--json', null);

const { buildInjectionBlock, INJECT_BUDGET_CHARS, estTokens } = await import(join(ROOT, 'src/context.ts'));

const spec = JSON.parse(readFileSync(join(ROOT, 'research/fixtures/20-facts.json'), 'utf8'));
const FACTS = spec.facts;

// 造一个把全部 20 条事实都登记进 state 的 run。
//
// **关键：测量对象只能是注入块本身。** 初版我把 20 条事实原文额外拼进被测文本，
// 等于把答案抄在考卷上——测得 100% 但什么也没证明。
// 现在所有事实只存在于 state.facts 里，被测文本只由 buildInjectionBlock 产出。
const state = {
  runId: 'recall-eval',
  goal: FACTS.filter(f => f.kind === 'goal').map(f => f.text).join('；'),
  milestones: [],
  epoch: 1,
  currentRef: null,
  budget: { tokens: 100000, minutes: 60 },
  updatedAt: new Date().toISOString(),
  // 非 goal 类事实（constraint/interface/pitfall）通过 facts 登记
  facts: FACTS.filter(f => f.kind !== 'goal').map(f => ({ id: f.id, kind: f.kind, text: f.text })),
};

/** 在给定文本里数有多少条事实的 must_contain 出现。 */
function measure(text, facts) {
  const hit = [];
  const miss = [];
  for (const f of facts) (text.includes(f.must_contain) ? hit : miss).push(f.id);
  const byKind = {};
  for (const f of facts) {
    byKind[f.kind] ??= { hit: 0, total: 0 };
    byKind[f.kind].total++;
    if (text.includes(f.must_contain)) byKind[f.kind].hit++;
  }
  return { hit, miss, recall: +(hit.length / facts.length).toFixed(3), by_kind: byKind };
}

const results = [];

// ── A. 注入块（默认预算）──────────────────────────────
const block = buildInjectionBlock(state, INJECT_BUDGET_CHARS);
const A = measure(block.text, FACTS);
results.push({
  case: 'A 注入块（默认预算）',
  ...A,
  block_chars: block.chars,
  block_tokens: estTokens(block.text),
  note: '注入块每轮重建、不进压缩历史，所以这一格就是可达上限',
});

// ── B. 模拟压缩后：历史被砍光，只剩注入块 ─────────────
// 压缩器按 token 触发；这里模拟"历史一条不剩"的最差情况。
// 因为注入块不落盘进历史，结果必然与 A 相同——这一致性本身就是结论：
// 压缩不影响召回，这是设计要的效果。
const B = measure(block.text, FACTS);
results.push({
  case: 'B 历史全被压缩，只剩注入块',
  ...B,
  note: '与 A 相同是预期结果：注入块不落盘，压缩器删不到它',
});

// ── C. 预算压力：逐级收紧，看丢的是不是"该丢的" ────────
const pressures = [1050, 600, 300, 150];
for (const budget of pressures) {
  const b = buildInjectionBlock(state, budget);
  const m = measure(b.text, FACTS);
  results.push({
    case: `C 预算收紧到 ${budget} 字符`,
    ...m,
    dropped_by_builder: b.dropped,
    // 关键断言：goal 的保留率必须 >= interface。12 §0 第 5 条说
    // "压缩最先删掉的是目标与约束"，这里验证我们的裁剪顺序是否防住了这件事。
    priority_holds: (m.by_kind.goal?.hit ?? 0) >= (m.by_kind.interface?.hit ?? 0)
      && (m.by_kind.constraint?.hit ?? 0) >= (m.by_kind.interface?.hit ?? 0),
    note: '按 goal > constraint > pitfall > interface 裁剪',
  });
}

// ── 汇总 ──────────────────────────────────────────────
const defaultRecall = A.recall;
const C = results.filter(r => r.case.startsWith('C'));
// 预算压力下"目标与约束没比接口先丢"是否在所有档位成立
const priorityAlwaysHolds = C.every(r => r.priority_holds);

const THRESHOLD = 0.95;   // 12 §7.1：≥19/20
// 达标判定走 lib.mjs 的 verdict（防空真 + 口径统一），不自己写比较
const verdict = _verdict(A.hit.length, FACTS.length, THRESHOLD);
const out = {
  schema: 'modou/recall-eval/v1',
  created_at: new Date().toISOString(),
  facts_total: FACTS.length,
  threshold: THRESHOLD,
  fact_set: 'research/fixtures/20-facts.json',
  method: '字符串包含判定，不用模型（见本文件头部说明）',
  default_budget_chars: INJECT_BUDGET_CHARS,
  results,
  summary: {
    default_recall: defaultRecall,
    meets: verdict.meets,
    // 预算收紧时召回必然下降，那不是失败；失败的是"高优先级先丢"
    priority_ordering_holds: priorityAlwaysHolds,
    verdict: verdict.meets
      ? (priorityAlwaysHolds ? 'MET_AND_PRIORITY_OK' : 'MET_BUT_PRIORITY_BROKEN')
      : 'BELOW_THRESHOLD',
  },
};

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');
for (const r of results) {
  process.stderr.write(`${r.recall >= THRESHOLD || r.case.startsWith('C') ? '✓' : '✗'} ${r.case.padEnd(34)} 召回 ${(r.recall * 100).toFixed(0)}%  (${r.hit.length}/${FACTS.length})\n`);
}
process.stderr.write(`\n默认预算召回 ${(defaultRecall * 100).toFixed(0)}%（门槛 ${(THRESHOLD * 100).toFixed(0)}%）| 优先级裁剪${priorityAlwaysHolds ? '正确' : '**失效**'}\n`);
process.stdout.write(JSON.stringify(out, null, 2) + '\n');