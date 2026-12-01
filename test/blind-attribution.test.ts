// blind-attribution 的结论必须由数据算出，不能是写死的字符串。
//
// 为什么专门测这个：一个永远返回同样结论的分析器，和一个永远 PASS 的检查一样没有价值。
// 第一版就犯了这个错——喂全盲区假数据，它照样返回"覆盖率不能预测判别力"，
// 因为条件是"高覆盖模块里有 unasserted 盲区"，而全盲区数据当然满足。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TOOL = new URL('../tools/blind-attribution.mjs', import.meta.url).pathname;

/** 造一份覆盖率产物：指定文件里 covered/uncovered 的函数数。 */
function makeCov(dir: string, entries: Array<{ file: string; covered: number; uncovered: number }>) {
  const result = entries.map(({ file, covered, uncovered }: { file: string; covered: number; uncovered: number }) => ({
    url: `file:///repo/${file}`,
    functions: [
      ...Array.from({ length: covered }, (_, i) => ({ functionName: `f${i}`, ranges: [{ startOffset: 0, endOffset: 1, count: 1 }] })),
      ...Array.from({ length: uncovered }, (_, i) => ({ functionName: `u${i}`, ranges: [{ startOffset: 0, endOffset: 1, count: 0 }] })),
    ],
  }));
  writeFileSync(join(dir, 'cov-1.json'), JSON.stringify({ result }));
}

/** 造一份 eval 结果：给每个 (file, kind) 生成一条记录。 */
function makeEval(rows: Array<{ file: string; kind: string; location?: string }>) {
  return {
    results: rows.map((r: { file: string; kind: string; location?: string }, i: number) => ({
      id: `m${i}`, file: r.file, line: 1,
      actual_kind: r.kind,
      location_kind: r.location ?? null,
      skip: null,
    })),
  };
}

const run = (evalPath: string, covDir: string) => {
  const out = execFileSync('node', [TOOL, evalPath, covDir], { encoding: 'utf8' });
  return JSON.parse(out);
};

test('归因：两桶有差别时给"低区间有预测力"的结论', () => {
  const dir = mkdtempSync(join(tmpdir(), 'attr-'));
  try {
    const covDir = join(dir, 'cov'); mkdirSync(covDir);
    // 高覆盖文件：90% 覆盖；低覆盖文件：10% 覆盖
    makeCov(covDir, [{ file: 'src/hi.ts', covered: 9, uncovered: 1 }, { file: 'src/lo.ts', covered: 1, uncovered: 9 }]);
    // 高覆盖里 1 blind / 1 disc；低覆盖里 4 blind / 0 disc → 明显差异
    const rows = [
      { file: 'src/hi.ts', kind: 'non_discriminating', location: 'unasserted' },
      { file: 'src/hi.ts', kind: 'discriminating' },
      ...Array.from({ length: 4 }, () => ({ file: 'src/lo.ts', kind: 'non_discriminating', location: 'unexecuted' })),
    ];
    const evalPath = join(dir, 'eval.json');
    writeFileSync(evalPath, JSON.stringify(makeEval(rows)));
    const r = run(evalPath, covDir);
    assert.equal(r.binary_split.threshold, 0.3);
    assert.ok(r.binary_split.below.rate > r.binary_split.above.rate, '低覆盖桶盲区率应更高');
    assert.match(r.conclusion, /只在低区间有预测力/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('归因：两桶没差别时必须说"数据不足"，不能硬下结论', () => {
  const dir = mkdtempSync(join(tmpdir(), 'attr-'));
  try {
    const covDir = join(dir, 'cov'); mkdirSync(covDir);
    makeCov(covDir, [{ file: 'src/hi.ts', covered: 9, uncovered: 1 }, { file: 'src/lo.ts', covered: 1, uncovered: 9 }]);
    // 两边盲区率一样（全盲区）→ 差值 0，不该下"覆盖率能预测"的结论
    const rows = [
      { file: 'src/hi.ts', kind: 'non_discriminating', location: 'unasserted' },
      ...Array.from({ length: 4 }, () => ({ file: 'src/lo.ts', kind: 'non_discriminating', location: 'unexecuted' })),
    ];
    const evalPath = join(dir, 'eval.json');
    writeFileSync(evalPath, JSON.stringify(makeEval(rows)));
    const r = run(evalPath, covDir);
    assert.equal(r.binary_split.above.rate, 1);
    assert.equal(r.binary_split.below.rate, 1);
    assert.match(r.conclusion, /数据不足/, '全盲区数据不能支持"覆盖率有预测力"的结论');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('归因：盲区来源拆分能反映 unasserted 占比', () => {
  const dir = mkdtempSync(join(tmpdir(), 'attr-'));
  try {
    const covDir = join(dir, 'cov'); mkdirSync(covDir);
    makeCov(covDir, [{ file: 'src/hi.ts', covered: 5, uncovered: 5 }, { file: 'src/lo.ts', covered: 5, uncovered: 5 }]);
    const rows = [
      ...Array.from({ length: 3 }, () => ({ file: 'src/hi.ts', kind: 'non_discriminating', location: 'unasserted' })),
      { file: 'src/lo.ts', kind: 'non_discriminating', location: 'unexecuted' },
    ];
    const evalPath = join(dir, 'eval.json');
    writeFileSync(evalPath, JSON.stringify(makeEval(rows)));
    const r = run(evalPath, covDir);
    assert.equal(r.blind_subtypes.unexecuted, 1);
    assert.equal(r.blind_subtypes.unasserted, 3);
    assert.equal(r.blind_subtypes.unexecuted_share, 0.25);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
