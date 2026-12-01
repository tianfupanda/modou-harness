#!/usr/bin/env node
// 盲区归因分析：把"盲区"拆成两个来源，并验证它们与模块覆盖率的关系。
//
// 要回答的问题：**模块级覆盖率能不能预测单点判别力？**
// 如果能，工程上就可以"先提覆盖率再谈验证"；如果不能，那个做法是无效的。
//
// 结论（本次数据）：**不能。** 覆盖率 100% 的模块里照样有盲区，
// 因为盲区有两种来源，而覆盖率只管得住其中一种：
//   unexecuted  那行代码从没跑过   → 提覆盖率有用
//   unasserted  跑过了但没有断言管它 → 提覆盖率没用，要补断言
//
// 用法：node tools/blind-attribution.mjs <blind-eval.json> <coverage-dir>
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const [,, evalPath, covDir] = process.argv;
if (!evalPath || !covDir) {
  console.error('用法：node tools/blind-attribution.mjs <blind-eval.json> <coverage-dir>');
  console.error('  coverage-dir 由 NODE_V8_COVERAGE=<dir> node --test test/*.test.ts 产出');
  process.exit(2);
}

const data = JSON.parse(readFileSync(evalPath, 'utf8'));

/** 每个源文件的函数级覆盖率。 */
function readCoverage(dir, srcPrefix) {
  const out = new Map();
  let files;
  try { files = readdirSync(dir).filter(f => f.endsWith('.json')); } catch { return out; }
  for (const f of files) {
    let cov;
    try { cov = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { continue; }
    for (const r of cov.result ?? []) {
      if (!r.url.startsWith('file://')) continue;
      const rel = r.url.replace('file://', '');
      const idx = rel.indexOf(srcPrefix);
      if (idx < 0) continue;
      const key = rel.slice(idx);
      const cur = out.get(key) ?? { covered: 0, uncovered: 0 };
      for (const fn of r.functions ?? []) {
        if (!fn.functionName) continue;
        if ((fn.ranges ?? []).some(x => x.count > 0)) cur.covered++;
        else cur.uncovered++;
      }
      out.set(key, cur);
    }
  }
  return out;
}

const srcPrefix = 'src/';
const cov = readCoverage(covDir, srcPrefix);

// Wilson CI
const wilson = (k, n) => {
  if (!n) return null;
  const z = 1.959963984540054, p = k / n, d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const s = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [+((c - s) / d).toFixed(3), +((c + s) / d).toFixed(3)];
};

const blind = data.results.filter(r => r.actual_kind === 'non_discriminating' && !r.skip);
const disc = data.results.filter(r => r.actual_kind === 'discriminating' && !r.skip);

// 1) 盲区按来源拆分
const bySubtype = {
  unexecuted: blind.filter(r => r.location_kind === 'unexecuted').length,
  unasserted: blind.filter(r => r.location_kind === 'unasserted').length,
};

// 2) 按模块覆盖率分桶看盲区比例
const buckets = [
  { name: '高 >60%', test: (x) => x > 0.6 },
  { name: '中 30-60%', test: (x) => x > 0.3 && x <= 0.6 },
  { name: '低 <30%', test: (x) => x <= 0.3 },
];
const rows = buckets.map(b => ({ name: b.name, n: 0, blind: 0 }));
for (const r of [...blind, ...disc]) {
  const c = cov.get(r.file ?? '');
  if (!c) continue;
  const rate = c.covered / (c.covered + c.uncovered);
  const bi = buckets.findIndex(b => b.test(rate));
  if (bi < 0) continue;
  rows[bi].n++;
  if (r.actual_kind === 'non_discriminating') rows[bi].blind++;
}

// 3) 关键反例：覆盖率高的模块里，盲区什么来源？
const highCovBlind = blind.filter(r => {
  const c = cov.get(r.file ?? '');
  return c && c.covered / (c.covered + c.uncovered) > 0.6;
});
const highCovBlindUnasserted = highCovBlind.filter(r => r.location_kind === 'unasserted').length;

// 4) 二分检验：分桶边界是任意的（高/中两桶结果几乎一样说明这点），
//    真正要回答的是"覆盖率在哪个区间才有预测力"。用 30% 切一刀更直接。
const split = (thr) => {
  const hi = [], lo = [];
  for (const r of [...blind, ...disc]) {
    const c = cov.get(r.file ?? '');
    if (!c) continue;
    const rate = c.covered / (c.covered + c.uncovered);
    (rate > thr ? hi : lo).push(r.actual_kind === 'non_discriminating' ? 1 : 0);
  }
  const rate = (a) => (a.length ? +(a.filter(x => x === 1).length / a.length).toFixed(3) : null);
  const cnt = (a) => a.filter(x => x === 1).length;
  return {
    threshold: thr,
    above: { n: hi.length, blind: cnt(hi), rate: rate(hi), wilson95: wilson(cnt(hi), hi.length) },
    below: { n: lo.length, blind: cnt(lo), rate: rate(lo), wilson95: wilson(cnt(lo), lo.length) },
  };
};

const out = {
  schema: 'modou/blind-attribution/v1',
  source_eval: evalPath,
  coverage_source: covDir,
  total: data.results.filter(r => !r.skip).length,
  blind_total: blind.length,
  discriminating_total: disc.length,
  blind_subtypes: {
    ...bySubtype,
    // 这个比例是核心：盲区不是单一来源
    unexecuted_share: blind.length ? +(bySubtype.unexecuted / blind.length).toFixed(3) : null,
  },
  by_module_coverage: rows.map(r => ({
    bucket: r.name, n: r.n, blind: r.blind,
    blind_rate: r.n ? +(r.blind / r.n).toFixed(3) : null,
    wilson95: wilson(r.blind, r.n),
  })),
  // 分桶边界是任意的；这个二分才是结论的依据
  binary_split: split(0.3),
  counterexample: {
    // 最能说明"模块覆盖率预测不了单点判别力"的证据
    high_coverage_blind: highCovBlind.length,
    of_which_unasserted: highCovBlindUnasserted,
    note: highCovBlind.length
      ? `覆盖率 >60% 的模块里仍有 ${highCovBlind.length} 个盲区，其中 ${highCovBlindUnasserted} 个是"执行过但无断言"——提覆盖率对这类无效`
      : '本次样本里高覆盖模块没有盲区（样本可能不足以体现）',
  },
  conclusion: (() => {
    const s = split(0.3);
    const gap = (s.below.rate ?? 0) - (s.above.rate ?? 0);
    const unassertedShare = blind.length ? bySubtype.unasserted / blind.length : 0;
    // 必须先确认"两桶真的有差别"。否则一份全盲区数据也会得到同样的结论——
    // 那是结论写死在代码里，不是从数据推出来的。
    if (gap < 0.2) {
      return `覆盖率上/下两桶的盲区率只差 ${(gap * 100).toFixed(0)} 个百分点，`
        + '本次数据不足以说明模块覆盖率能预测单点判别力';
    }
    // 两桶确实有差别（gap >= 20 个百分点）。结论要先说这个事实，
    // 再按 unasserted 占比补充"高位为什么仍不可靠"。
    const base = `模块级覆盖率只在低区间有预测力（≤30% 时盲区 ${(s.below.rate * 100).toFixed(0)}%`
      + ` vs >30% 时 ${(s.above.rate * 100).toFixed(0)}%）`;
    if (highCovBlindUnasserted > 0 && unassertedShare > 0.3) {
      return base + '；高位不可靠，因为盲区有相当一部分来自"执行过但无断言"，提覆盖率对它无效';
    }
    return base + `；本次样本里 unasserted 仅占 ${(unassertedShare * 100).toFixed(0)}%，`
      + '高位盲区主要来自未执行代码——但样本不足以断言这一点普遍成立';
  })(),
};

process.stdout.write(JSON.stringify(out, null, 2) + '\n');