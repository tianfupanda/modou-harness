#!/usr/bin/env node
// Skill 触发准确率（05 §7 M4 退出标准：≥90%）。
//
// 重要局限（不要忽略）：这 8 条用例是**我们自己写的**，不是第三方标注集。
// 所以 100% 只说明"description 写得够清楚时模型能判断"，
// 不能说明"在真实任务流里会被正确触发"——后者需要从真实会话日志里抽样。
// 这一点写在 docs/21，不允许对外宣称"触发准确率 100%"。
//
// 用法：node tools/skill-trigger-eval.mjs [--json out.json]
import { streamMessage, withRetry, readModelConfig } from '../src/model.ts';
import { discoverSkills, planLoad } from '../src/skills.ts';

// 建两个真实 skill
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'trig-'));
const mk = (name, desc, body) => { mkdirSync(join(root,name)); writeFileSync(join(root,name,'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\nlicense: MIT\n---\n${body}\n`); };
mk('test-driven-development', '在写实现前先写失败测试，红-绿-重构。当任务涉及"让测试通过"或"加一个功能"时使用；纯调查/只读任务不使用。', 'TDD body');
mk('systematic-debugging', '系统化定位 bug：先复现、再二分、后修复。当测试失败原因不明、或需要追查跨文件调用链时使用；已知根因的简单修复不使用。', 'debug body');

const { skills } = discoverSkills([root]);
const plan = planLoad(skills, { skeletonTokens: 600 });
const cfg = readModelConfig();

// 标注集：每条都有明确的正解（或"都不用"）
const CASES = [
  { task: '为 add 函数补一个测试，然后实现它使测试通过', expect: 'test-driven-development' },
  { task: '测试挂了但不知道原因，需要定位根因', expect: 'systematic-debugging' },
  { task: '已知是 a-b 写成了 a+b，直接改过来', expect: 'none' },
  { task: '这个模块没有任何测试，我要先写测试再实现新功能', expect: 'test-driven-development' },
  { task: '跨了 3 个文件的调用链断了，需要追踪', expect: 'systematic-debugging' },
  { task: '把 README 里的错别字改掉', expect: 'none' },
  { task: '给 parse 函数加边界测试并让它通过', expect: 'test-driven-development' },
  { task: 'CI 上偶发失败，本地复现不了，要查', expect: 'systematic-debugging' },
];

let correct = 0;
const rows = [];
for (const c of CASES) {
  let text = '';
  const res = await withRetry(() => streamMessage(cfg, {
    system: `你能用的方法论 skill：\n${plan.skeleton}\n\n任务来了，判断该用哪个 skill。只回答 skill 的 name；如果都不匹配，回答 none。不要解释。`,
    messages: [{ role: 'user', content: c.task }],
    tools: [],
  }, e => { if (e.type === 'text') text += e.text; }));
  const got = (text.trim().toLowerCase().match(/[a-z-]+/)?.[0] ?? 'none');
  const ok = got === c.expect || (c.expect === 'none' && !skills.some(s => s.meta.name === got));
  if (ok) correct++;
  rows.push({ task: c.task.slice(0,30), expect: c.expect, got, ok });
}
for (const r of rows) console.log(`${r.ok?'✓':'✗'} ${r.expect.padEnd(24)} → ${r.got.padEnd(24)} | ${r.task}`);
const acc = correct / CASES.length;
console.log(`\n触发准确率: ${correct}/${CASES.length} = ${(acc*100).toFixed(0)}%  (M4 门槛 ≥90%)`);
console.log('注意：用例由本仓库自建，非第三方标注集；结论仅限于"description 清晰时模型可判断"。');
if (process.argv.includes('--json')) {
  writeFileSync(process.argv[process.argv.indexOf('--json')+1], JSON.stringify({
    schema: 'modou/skill-trigger/v1', created_at: new Date().toISOString(),
    model: process.env.MODOU_MODEL, n: CASES.length, correct, accuracy: +acc.toFixed(3),
    caveat: '自建用例，非第三方标注集；不代表真实任务流中的触发率',
    skills: skills.map(s => s.meta.name), rows,
  }, null, 2) + '\n');
}
