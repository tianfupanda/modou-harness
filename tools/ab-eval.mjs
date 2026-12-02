#!/usr/bin/env node
// 图检索 vs 文本检索 的配对 A/B（03 §13 / 07 §4）。
// 主指标 = 每任务读入 token（连续量，配对设计）；判定用配对 log 比的几何均值与 bootstrap CI。
// 关键设计：同一 fixture、同一 prompt、同一模型；两臂唯一差别是「有没有图谱工具」。
import { sh, exec } from './lib.mjs';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MODOU = new URL('../src/cli.ts', import.meta.url).pathname;
const TRACE = process.env.AB_TRACE === '1';
const WORK = '/tmp/ab-eval';

// 构造一个「必须跨文件追踪」的仓库：bug 在 util 里，但调用链穿过 3 层。
// 这正是图谱该赢的场景；单文件小改两臂打平是预期的（诚实记录）。
function buildRepo(scale = 40) {
  const root = join(WORK, 'repo');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src/core'), { recursive: true });
  mkdirSync(join(root, 'src/api'), { recursive: true });
  mkdirSync(join(root, 'src/util'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });

  const files = {
    'src/util/format.ts': `export function formatAmount(cents: number): string {\n  return (cents / 10).toFixed(2);\n}\n`,
    'src/util/money.ts': `import { formatAmount } from './format.ts';\nexport function toDisplay(cents: number): string {\n  return '$' + formatAmount(cents);\n}\n`,
    'src/core/price.ts': `import { toDisplay } from '../util/money.ts';\nexport type Price = { cents: number };\nexport function renderPrice(p: Price): string {\n  return toDisplay(p.cents);\n}\n`,
    'src/api/handler.ts': `import { renderPrice } from '../core/price.ts';\nexport function handleQuote(cents: number): { body: string } {\n  return { body: renderPrice({ cents }) };\n}\n`,
    'test/quote.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { handleQuote } from '../src/api/handler.ts';\ntest('quote renders cents as dollars', () => {\n  assert.equal(handleQuote(1234).body, '$12.34');\n  assert.equal(handleQuote(100).body, '$1.00');\n});\n`,
  };
  // 干扰文件：让纯文本检索必须读更多东西才能定位
  for (let i = 0; i < scale; i++) {
    files[`src/util/filler${i}.ts`] = `export function helper${i}(x: number): number {\n  return x * ${i};\n}\n\nexport function other${i}(y: number): number {\n  return helper${i}(y) + ${i};\n}\n`;
  }
  files['package.json'] = JSON.stringify({ name: 'ab-repo', type: 'module' }, null, 2);
  for (const [p, c] of Object.entries(files)) {
    const abs = join(root, p);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, c);
  }
  return root;
}

// 统一 helper（强制 pipefail，见 tools/lib.mjs）。

function bootstrapCI(vals, iters = 5000) {
  const n = vals.length;
  const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
  const stats = [];
  for (let i = 0; i < iters; i++) {
    const s = Array.from({ length: n }, () => vals[Math.floor(Math.random() * n)]);
    stats.push(mean(s));
  }
  stats.sort((a, b) => a - b);
  return { lo: stats[Math.floor(iters * 0.025)], hi: stats[Math.floor(iters * 0.975)], mean: mean(vals) };
}

const PROMPTS = [
  '接口返回的金额不对（分转美元算错了），修好并跑测试确认。',
  '金额计算少了一位，从 API 往下追到根因修掉，跑测试确认。',
  '测试 quote 挂了，先定位再修，用测试确认全绿。',
  'cents 转 dollars 的地方有问题，修好并验证。',
  '报价里的金额显示错误，定位根因修复，跑测试验证。',
  'handleQuote 的输出和预期不符，修好跑测试。',
  '金额格式化有 bug，找到并修复，测试要绿。',
  '美元金额少了一位，追踪计算链并修复，跑测试。',
  '报价接口返回的数值不对，修掉并验证。',
];

// 规模是自变量：小仓库里 grep 一次就解决，图只会多绕几圈（首轮实测 delta=+2.0%）。
// 大仓库里搜索空间才是成本来源，图应该赢——这里把规模做成可调，用来验这条机制。
const argPairs = process.argv.includes('--pairs') ? Number(process.argv[process.argv.indexOf('--pairs') + 1]) : 0;
const scale = Number(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 40);
const root = buildRepo(scale);
const gateBefore = sh('node --test test/quote.test.ts', root);
if (gateBefore.code === 0) { console.error('基线就是绿的，实验无效'); process.exit(2); }

// 建索引（B 臂需要）
const indexed = sh(`node ${MODOU} index -C ${root}`, root);
process.stderr.write(`索引：${indexed.out.trim().split('\n')[0]}\n`);

// n≥57 是 07 §4.1 的判定样本量。跨规模（200/400/800 干扰文件）× 跨 prompt 轮转，
// 让样本不来自单一配置；规模是真实难度轴，不是随机噪声。
const SCALES = [200, 400, 800];
const pairs = argPairs || PROMPTS.length;
const results = [];
for (let i = 0; i < pairs; i++) {
  const prompt = PROMPTS[i % PROMPTS.length];
  const wantScale = argPairs ? SCALES[i % SCALES.length] : scale;
  const arms = {};
  for (const arm of ['A', 'B']) {
    // 两臂必须从"完全相同"的仓库快照重建。
    // 旧实现只重置 src/util/format.ts，arm A 顺手改过的其他文件会残留给 arm B——
    // 配对设计的前提（两臂唯一差别是工具面）就不成立了，而这正是配对设计的全部意义。
    // 重建 405 个文件约 1s，比一个被污染的一小时实验便宜得多。
    buildRepo(wantScale);
    if (arm === 'B') sh(`node ${MODOU} index -C ${root}`, root, 600000);

    // 用 exec（数组传参）：prompt 里的反引号/$() 不能被 shell 解释
    const r = exec('node', [MODOU, '-C', root, '-p', prompt, '--json', ...(TRACE ? ['--trace'] : [])], { cwd: root });
    let ev = null;
    try { ev = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch { /* 失败留证 */ }
    arms[arm] = {
      input_tokens: ev?.results?.[0]?.usage?.input ?? null,
      turns: ev?.results?.[0]?.turns ?? null,
      tool_calls: ev?.results?.[0]?.tool_calls ?? null,
      ok: ev?.ok ?? null,
      trace: ev?.results?.[0]?.trace ?? null,
    };
  }
  const gate = sh('node --test test/quote.test.ts', root);
  results.push({ prompt, A: arms.A, B: arms.B, gate_green: gate.code === 0 });
  process.stderr.write(`[${i + 1}/${pairs}] scale=${wantScale} A=${arms.A.input_tokens} B=${arms.B.input_tokens} gate=${gate.code === 0 ? 'green' : 'RED'}\n`);
}

const paired = results.filter(r => r.A.input_tokens && r.B.input_tokens);
const logs = paired.map(r => Math.log(r.B.input_tokens / r.A.input_tokens));
const geo = Math.exp(logs.reduce((a, b) => a + b, 0) / logs.length);
const ci = bootstrapCI(logs);
const sumA = paired.reduce((a, r) => a + r.A.input_tokens, 0);
const sumB = paired.reduce((a, r) => a + r.B.input_tokens, 0);

const out = {
  schema: 'modou/ab-eval/v1',
  created_at: new Date().toISOString(),
  model: process.env.MODOU_MODEL,
  n_pairs: paired.length,
  design: 'paired, same fixture/prompt/model; A = no graph (file_read/file_search), B = graph (modou_*)',
  totals: { A: sumA, B: sumB, delta_pct: +(((sumB - sumA) / sumA) * 100).toFixed(1) },
  paired_log_ratio: {
    geometric_mean: +geo.toFixed(3),
    ci95: [+Math.exp(ci.lo).toFixed(3), +Math.exp(ci.hi).toFixed(3)],
    interpretation: 'B/A；<1 表示图臂更省 token',
  },
  gate: '门禁 ≥−25% 且 CI 上界 <1.0（03 §13）',
  meets_gate: ((sumB - sumA) / sumA) <= -0.25 && Math.exp(ci.hi) < 1.0,
  results,
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');