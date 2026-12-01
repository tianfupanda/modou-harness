// sd 估计工具的正确性。
//
// 为什么测：这个工具输出一个数字（sd），而那个数字直接决定阶段 1 要花多少钱。
// 算错了不会有任何运行时症状——只会让样本量决策偏掉。
// 所以要用**已知答案**的合成数据钉住统计部分。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TOOL = new URL('../tools/sd-estimate.mjs', import.meta.url).pathname;

test('sd 工具: --dry-run 列出全部任务与配对数（不上真模型）', () => {
  const out = execFileSync('node', [TOOL, '--dry-run'], { encoding: 'utf8' });
  const j = JSON.parse(out);
  assert.equal(j.tasks.length, 7, 'm1-real-eval 的 7 个任务都要解析出来');
  assert.equal(j.pairs, 7 * j.rounds);
  // 第一版正则只解析出 4/7（find/replace 用单引号时匹配不上），这个断言就是防它复发
  assert.ok(j.tasks.includes('wfc-entry-bool'), '单引号字段的任务也要解析到');
  assert.ok(j.tasks.includes('selfupd-slice-offset'));
});

test('sd 工具: 产出里的统计字段齐全且自洽', () => {
  const p = JSON.parse(readFileSync(new URL('../research/evidence/39-sd-estimate.json', import.meta.url), 'utf8'));
  assert.equal(p.schema, 'modou/sd-estimate/v1');
  assert.equal(p.n, p.pairs.length, 'n 必须等于实际配对数');
  assert.ok(p.stats.sd_log_ratio > 0, 'sd 必须为正');
  // CI 必须夹住点估计
  assert.ok(p.stats.sd_ci95[0] <= p.stats.sd_log_ratio);
  assert.ok(p.stats.sd_ci95[1] >= p.stats.sd_log_ratio);
  // 目标必须写清是"估 sd"而不是"测效应"
  assert.match(p.purpose, /NOT an effect test/);
});

test('sd 工具: 逐对数据可重算（自洽性检查）', () => {
  const p = JSON.parse(readFileSync(new URL('../research/evidence/39-sd-estimate.json', import.meta.url), 'utf8'));
  // 用原始 pairs 重算 sd，必须与记录的一致
  const xs = p.pairs.map((x: any) => x.log_ratio);
  const n = xs.length;
  const mean = xs.reduce((a: number, b: number) => a + b, 0) / n;
  const sd = Math.sqrt(xs.reduce((a: number, x: number) => a + (x - mean) ** 2, 0) / (n - 1));
  assert.ok(Math.abs(sd - p.stats.sd_log_ratio) < 0.001,
    `从原始数据重算的 sd=${sd.toFixed(4)} 应与记录的 ${p.stats.sd_log_ratio} 一致`);
  // 每对的 log_ratio 必须等于 log(b/a)
  for (const x of p.pairs) {
    assert.ok(Math.abs(x.log_ratio - Math.log(x.b_tokens / x.a_tokens)) < 0.001,
      `${x.id}: log_ratio 与 b/a 不一致`);
  }
});

test('sd 工具: 两臂都在真干活（省 token 不能靠少做任务）', () => {
  const p = JSON.parse(readFileSync(new URL('../research/evidence/39-sd-estimate.json', import.meta.url), 'utf8'));
  const aOk = p.pairs.filter((x: any) => x.a_ok).length;
  const bOk = p.pairs.filter((x: any) => x.b_ok).length;
  // 如果 B 臂便宜是因为没做完，这个 sd 就毫无意义
  assert.equal(bOk, p.pairs.length, `B 臂必须全部通过（实际 ${bOk}/${p.pairs.length}）`);
  assert.equal(aOk, p.pairs.length, `A 臂必须全部通过（实际 ${aOk}/${p.pairs.length}）`);
});

test('sd 工具: implied n 与 sd 单调（sd 越大，需要的 n 越多）', () => {
  const p = JSON.parse(readFileSync(new URL('../research/evidence/39-sd-estimate.json', import.meta.url), 'utf8'));
  const imp = p.implied_n_for_phase1;
  assert.ok(imp.at_ci_high >= imp.at_point_estimate,
    'CI 上界对应的 n 不该小于点估计的 n');
});
