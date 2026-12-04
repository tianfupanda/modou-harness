#!/usr/bin/env node
// 59 章主实验：skill 触发率根因（H1 语言 / H2 指示强度）。
//
// **判据在 docs/59-prereg-skill-trigger.md 里跑之前就写死了**，本脚本只负责产生数据。
// 任何"看数据再调整"都是 43 章的错误，这里禁止。
//
// 用法：node tools/skill-trigger-rootcause.mjs [--n 10] [--json out.json]
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sh, exec, wilson95 } from './lib.mjs';

const args = process.argv.slice(2);
const N = Number(args[args.indexOf('--n') + 1]) || 10;
const outIdx = args.indexOf('--json');
const OUT = outIdx >= 0 ? args[outIdx + 1] : null;

const CLI = new URL('../src/cli.ts', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;

// 任务固定：修一个失败的测试（56 章那个简单任务，触发率 1/3 的来源）
const SIMPLE_TASK = 'add.test.js 挂了，修好它';

/** 造一个实验仓库：add(a,b) 写成 a-b，测试是对的。 */
function makeRepo() {
  const d = mkdtempSync(join(tmpdir(), 'trig-'));
  writeFileSync(join(d, 'package.json'), '{"name":"t","type":"module"}\n');
  writeFileSync(join(d, 'add.js'), 'export function add(a, b) { return a - b; }\n');
  writeFileSync(join(d, 'add.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert';\n"
    + "import { add } from './add.js';\ntest('add', () => assert.equal(add(1,2), 3));\n");
  exec('git', ['init', '-q'], { cwd: d });
  exec('git', ['add', '-A'], { cwd: d });
  exec('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'i'], { cwd: d });
  return d;
}

/**
 * 中文版 description：**只译 description，正文逐字不变**。
 * 这样"触发率变化"只能归因于语言，不能归因于内容。
 */
function writeZhSkill(repo) {
  const src = sh('cat ' + JSON.stringify(join(REPO, 'skills/test-driven-development/SKILL.md'))).out;
  const body = src.split('\n---\n').slice(1).join('\n---\n');
  const dir = join(repo, '.modou', 'skills', 'test-driven-development');
  mkdirSync(dir, { recursive: true });
  const zh = [
    '---',
    'name: test-driven-development',
    'description: 在写实现代码之前，先写测试并看它失败。适用于新增功能、修 bug、重构等任何"要让测试通过"的场合。',
    'license: MIT',
    'metadata: { source: obra/superpowers, commit: 22f0b463e7a5e579904dd6211a520321035526f7, lang: zh }',
    '---',
  ].join('\n');
  writeFileSync(join(dir, 'SKILL.md'), zh + '\n---\n' + body);
}

/** 中文版 systematic-debugging（同样只译 description） */
function writeZhSkill2(repo) {
  const src = sh('cat ' + JSON.stringify(join(REPO, 'skills/systematic-debugging/SKILL.md'))).out;
  const body = src.split('\n---\n').slice(1).join('\n---\n');
  const dir = join(repo, '.modou', 'skills', 'systematic-debugging');
  mkdirSync(dir, { recursive: true });
  const zh = [
    '---',
    'name: systematic-debugging',
    'description: 遇到任何 bug、测试失败、意外行为时使用，先定位根因再动手修。适用于"说不清为什么坏了"的场合。',
    'license: MIT',
    'metadata: { source: obra/superpowers, commit: 22f0b463e7a5e579904dd6211a520321035526f7, lang: zh }',
    '---',
  ].join('\n');
  writeFileSync(join(dir, 'SKILL.md'), zh + '\n---\n' + body);
}

/** 跑一次，返回 { fired, skills, ok } */
function runOnce({ lang, strong, task = SIMPLE_TASK }) {
  const repo = makeRepo();
  try {
    if (lang === 'zh') { writeZhSkill(repo); writeZhSkill2(repo); }
    const env = strong ? { MODOU_EXPERIMENT_STRONG_SKILL_HINT: '1' } : {};
    const r = exec('node', [CLI, '-C', repo, '-p', task, '--plain', '--json'], {
      env, timeoutMs: 240000,
    });
    if (r.code !== 0) return { fired: null, error: `exit ${r.code}: ${String(r.err).slice(0, 120)}` };
    let j;
    try { j = JSON.parse(r.out); } catch { return { fired: null, error: 'JSON 解析失败' }; }
    // --json 的形态是 { ok, results: [...] }，不是扁平的单个结果。
    // 初版直接读顶层 skills_used → 恒为 undefined → 4 组全记成"未触发"。
    // 这类"读错了字段"会让实验得出完全错误的结论，所以下面读到空要报错而不是当 0。
    const one = Array.isArray(j.results) ? j.results[j.results.length - 1] : j;
    if (!one || !Array.isArray(one.skills_used)) {
      return { fired: null, error: '输出里没有 skills_used 字段（--json 出口缺陷）' };
    }
    return { fired: one.skills_used.length > 0, skills: one.skills_used, ok: one.ok, tokens: one.usage?.input ?? 0 };
  } finally { rmSync(repo, { recursive: true, force: true }); }
}


const groups = [
  { key: 'en-weak', lang: 'en', strong: false },
  { key: 'en-strong', lang: 'en', strong: true },
  { key: 'zh-weak', lang: 'zh', strong: false },
  { key: 'zh-strong', lang: 'zh', strong: true },
];

const results = {};
for (const g of groups) {
  process.stderr.write(`\n=== ${g.key}（n=${N}）===\n`);
  const rows = [];
  for (let i = 0; i < N; i++) {
    const r = runOnce(g);
    rows.push(r);
    process.stderr.write(r.fired === null ? `  ${i + 1}: ERR ${r.error}\n`
      : `  ${i + 1}: ${r.fired ? '✅ ' + r.skills.join(',') : '—'}\n`);
  }
  const valid = rows.filter(r => r.fired !== null);
  const fired = valid.filter(r => r.fired).length;
  const ci = wilson95(fired, valid.length) ?? [0, 0];
  const [lo, hi] = ci;
  results[g.key] = {
    n: valid.length, fired,
    rate: valid.length ? fired / valid.length : null,
    ci95: [Number(lo.toFixed(3)), Number(hi.toFixed(3))],
    errors: rows.filter(r => r.fired === null).length,
    per_run: rows.map(r => r.fired),
  };
}

// 按预注册判据算结论（阈值 30pp = 0.30）
const r = k => results[k].rate;
const verdicts = [];
const dLangWeak = r('zh-weak') - r('en-weak');
const dLangStrong = r('zh-strong') - r('en-strong');
const dInstrEn = r('en-strong') - r('en-weak');
const dInstrZh = r('zh-strong') - r('zh-weak');

const h1 = dLangWeak >= 0.30 && dLangStrong >= 0.30;
const h2 = dInstrEn >= 0.30 && dInstrZh >= 0.30;
verdicts.push({
  hypothesis: 'H1 语言不匹配',
  deltas: { 'zh-en@weak': +dLangWeak.toFixed(3), 'zh-en@strong': +dLangStrong.toFixed(3) },
  verdict: h1 ? 'SUPPORTED' : (dLangWeak < 0.20 && dLangStrong < 0.20 ? 'REJECTED' : 'INCONCLUSIVE'),
});
verdicts.push({
  hypothesis: 'H2 指示太弱',
  deltas: { 'strong-weak@en': +dInstrEn.toFixed(3), 'strong-weak@zh': +dInstrZh.toFixed(3) },
  verdict: h2 ? 'SUPPORTED' : (dInstrEn < 0.20 && dInstrZh < 0.20 ? 'REJECTED' : 'INCONCLUSIVE'),
});

const out = { ts: new Date().toISOString(), n_per_group: N, task: SIMPLE_TASK, groups: results, verdicts };
console.log(JSON.stringify(out, null, 2));
if (OUT) writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
