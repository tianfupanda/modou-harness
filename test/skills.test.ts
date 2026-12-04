// Skill 加载器测试。重点在"能否处理真实上游格式"——
// 03 原则 2：不要用自己的整理稿当素材，要拿原始 SKILL.md 验。
// 下面两个 fixture 直接照抄 anthropics/skills 的真实结构（含 `|-` 块与长 description）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {

  parseFrontmatter, validateMeta, loadSkill, discoverSkills, planLoad, SkillError,
} from '../src/skills.ts';

// 测试用的临时目录统一登记，跑完删掉。
// 不登记会泄漏：实测一次全量测试在 /tmp 留下上万个目录，
// 把 inode 用满（tmpfs 1048576 个，用尽后所有写操作失败）。
const FIXTURES: string[] = [];
after(() => { for (const d of FIXTURES) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ } } });

/** 照抄 anthropics/skills 的 claude-api/SKILL.md 的 frontmatter 结构（`|-` 块 + TRIGGER/SKIP）。 */
const REAL_STYLE = `---
name: claude-api
description: |-
  Reference for the Claude API — model ids, pricing, params, streaming, tool use.
  TRIGGER — read BEFORE opening the target file whenever: the prompt names Claude/Anthropic.
  SKIP only when another provider is being worked on.
license: Complete terms in LICENSE.txt
allowed-tools: [file_read, shell]
metadata: { source: anthropics/skills, commit: abc1234 }
---

# Building LLM-Powered Applications

Body text here.
`;

/** 05 §2.1 的示例格式（内联数组 / 内联映射）。 */
const DESIGN_STYLE = `---
name: test-driven-development
description: 在写实现前先写失败测试，红-绿-重构；适用于新增行为、修 bug
license: MIT
compatibility: [modou>=0.1, claude-code, codex]
metadata: { source: obra/superpowers, commit: deadbee, stars: "328706" }
allowed-tools: [file_read, file_edit, shell, test]
---

（正文：步骤、反模式、验收标准、示例）
`;

const skillDir = (name: string, content: string): string => {
  const root = (() => { const d = mkdtempSync(join(tmpdir(), 'sk-')); FIXTURES.push(d); return d; })();
  mkdirSync(join(root, name));
  writeFileSync(join(root, name, 'SKILL.md'), content);
  return root;
};

// ── frontmatter 解析：必须吃下真实格式 ──────────────────────
test('parseFrontmatter: 解析真实上游的 |- 块 description', () => {
  const { meta, body } = parseFrontmatter(REAL_STYLE);
  assert.equal(meta.name, 'claude-api');
  assert.match(String(meta.description), /TRIGGER/);
  assert.match(String(meta.description), /SKIP only when/);
  assert.equal(meta.license, 'Complete terms in LICENSE.txt');
  assert.deepEqual(meta['allowed-tools'], ['file_read', 'shell']);
  assert.deepEqual(meta.metadata, { source: 'anthropics/skills', commit: 'abc1234' });
  assert.match(body, /Building LLM-Powered Applications/);
});

test('parseFrontmatter: 解析 05 §2.1 的内联数组与映射格式', () => {
  const { meta } = parseFrontmatter(DESIGN_STYLE);
  assert.equal(meta.name, 'test-driven-development');
  assert.deepEqual(meta.compatibility, ['modou>=0.1', 'claude-code', 'codex']);
  assert.equal((meta.metadata as any).source, 'obra/superpowers');
  assert.deepEqual(meta['allowed-tools'], ['file_read', 'file_edit', 'shell', 'test']);
});

test('parseFrontmatter: 没有 frontmatter 抛明确错误', () => {
  assert.throws(() => parseFrontmatter('# just markdown'), (e: any) => e instanceof SkillError && e.code === 'NO_FRONTMATTER');
});

test('parseFrontmatter: 正文里的 --- 不会被当成结束符（只认第一个）', () => {
  const { meta, body } = parseFrontmatter(`---\nname: a-b\ndescription: ${'x'.repeat(50)}\nlicense: MIT\n---\n\n---\n分隔线\n---\n`);
  assert.equal(meta.name, 'a-b');
  assert.match(body, /分隔线/);
});

// ── 校验：error 阻断、warn 放行 ─────────────────────────────
test('validateMeta: 缺 license 是 error（合规强制）', () => {
  const issues = validateMeta({ name: 'a-b', description: 'x'.repeat(50) });
  assert.ok(issues.some(i => i.level === 'error' && /license/.test(i.message)));
});

test('validateMeta: name 必须小写连字符', () => {
  const bad = validateMeta({ name: 'BadName', description: 'x'.repeat(50), license: 'MIT' });
  assert.ok(bad.some(i => i.level === 'error' && /小写连字符/.test(i.message)));
});

test('validateMeta: description 过短只警告，不阻断', () => {
  const issues = validateMeta({ name: 'a-b', description: '太短', license: 'MIT' });
  assert.ok(issues.some(i => i.level === 'warn' && /过短/.test(i.message)));
  assert.equal(issues.filter(i => i.level === 'error').length, 0);
});

test('validateMeta: 缺 metadata.source/commit 只警告', () => {
  const issues = validateMeta({ name: 'a-b', description: 'x'.repeat(50), license: 'MIT' });
  assert.ok(issues.some(i => i.level === 'warn' && /source/.test(i.message)));
  assert.ok(issues.some(i => i.level === 'warn' && /commit/.test(i.message)));
});

// ── 发现：优先级与拒绝加载 ──────────────────────────────────
test('discoverSkills: 高优先级目录的同名 skill 胜出', () => {
  const hi = skillDir('dup', REAL_STYLE.replace('claude-api', 'dup-skill'));
  const lo = skillDir('dup', REAL_STYLE.replace('claude-api', 'dup-skill').replace('Reference for the Claude API', 'LOW PRIORITY'));
  const { skills } = discoverSkills([hi, lo]);
  assert.equal(skills.length, 1);
  assert.match(skills[0].meta.description, /Reference for the Claude API/, '高优先级应先出现并胜出');
});

test('discoverSkills: error 级 skill 被拒绝加载并报告', () => {
  const root = skillDir('bad', `---\nname: bad-skill\ndescription: ${'x'.repeat(50)}\n---\n无 license\n`);
  const { skills, errors } = discoverSkills([root]);
  assert.equal(skills.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].error, /license/);
});

test('discoverSkills: 不存在的目录安静跳过', () => {
  const { skills, errors } = discoverSkills(['/nonexistent-xyz']);
  assert.equal(skills.length, 0);
  assert.equal(errors.length, 0);
});

// ── 预算：这是 05 §2.2 的核心约束 ───────────────────────────
const manySkills = (n: number, descLen = 80) => Array.from({ length: n }, (_, i) => {
  const root = skillDir(`s${i}`, `---\nname: skill-${i}\ndescription: ${'d'.repeat(descLen)}\nlicense: MIT\n---\n${'body '.repeat(100)}\n`);
  return loadSkill(join(root, `s${i}`, 'SKILL.md'));
});

test('planLoad: 骨架超出 600 token 时丢弃并给出原因', () => {
  const skills = manySkills(20, 200);
  const plan = planLoad(skills, { skeletonTokens: 600 });
  assert.ok(plan.usage.skeleton <= 600, `骨架实际 ${plan.usage.skeleton} 超预算`);
  assert.ok(plan.dropped.length > 0, '超预算必须有 dropped 记录');
  assert.match(plan.dropped[0].reason, /骨架预算/);
});

test('planLoad: 默认不装载正文（只出骨架），避免常驻成本失控', () => {
  const plan = planLoad(manySkills(3));
  assert.equal(plan.bodies.size, 0, '未激活时不该装载正文');
  assert.ok(plan.skeleton.length > 0);
});

test('planLoad: 激活后才装载正文，且受单条上限约束', () => {
  const skills = manySkills(3);
  const plan = planLoad(skills, { active: ['skill-0', 'skill-1'], perSkillTokens: 2000 });
  assert.equal(plan.bodies.size, 2);
  assert.ok(!plan.bodies.has('skill-2'), '未激活的不装载');
});

test('planLoad: 单 skill 正文超 2K 被拒', () => {
  const root = skillDir('big', `---\nname: big-skill\ndescription: ${'x'.repeat(50)}\nlicense: MIT\n---\n${'word '.repeat(3000)}\n`);
  const plan = planLoad([loadSkill(join(root, 'big', 'SKILL.md'))], { active: ['big-skill'] });
  assert.equal(plan.bodies.size, 0);
  assert.match(plan.dropped[0].reason, /单 skill 正文/);
});

test('planLoad: 正文总预算受系统提示 15% 限制（取更严者）', () => {
  const skills = manySkills(10);
  // 系统提示 10000 token → 15% = 1500，比默认 8000 更严
  const plan = planLoad(skills, { active: skills.map(s => s.meta.name), systemPromptTokens: 10000, perSkillTokens: 2000 });
  assert.ok(plan.usage.bodies <= 1500, `正文 ${plan.usage.bodies} 应 ≤1500（系统提示 15%）`);
});

test('planLoad: 预算充足时全部装载且 usage 可复算', () => {
  const skills = manySkills(3);
  const plan = planLoad(skills, { active: skills.map(s => s.meta.name), skeletonTokens: 100000, perSkillTokens: 100000, totalBodyTokens: 100000 });
  assert.equal(plan.bodies.size, 3);
  assert.equal(plan.dropped.length, 0);
  let sum = 0;
  for (const b of plan.bodies.values()) sum += Math.ceil(b.length / 3.5);
  assert.equal(sum, plan.usage.bodies, 'usage.bodies 必须等于各正文估算之和');
});

// ── 55 章：产品层的断言（之前 20 例全是单元测试，没有一例问"默认有几个"）──
//
// 25 章 `plan/run/resume` 有库无入口是同一类：组件都对，产品层面是空的。
// 这两条断言的共同点是**站在用户的位置问问题**：
//   - 装完之后，默认能用的 skill 有几个？
//   - 文档说的内置目录，在仓库里真的存在吗？

test('产品: 默认配置下的内置 skill 数必须与 package.json 声明一致', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const declaresSkills = (pkg.files ?? []).some((f: string) => f.replace(/\/$/, '') === 'skills');
  const builtinDir = new URL('../skills', import.meta.url).pathname;
  const exists = existsSync(builtinDir);
  const count = exists ? readdirSync(builtinDir).filter(d => existsSync(join(builtinDir, d, 'SKILL.md'))).length : 0;

  // 要么"声明了且真有"，要么"没声明"。
  // **不允许"声明了但没有"**——那正是 55 章查出的状态：
  // files 里写着 skills/，打包出来 0 个，用户以为内置了 11 个方法论。
  if (declaresSkills) {
    assert.ok(exists, `package.json 的 files 声明了 skills/，但仓库里没有这个目录——发布包里会是空的`);
    assert.ok(count > 0, `skills/ 存在但一个 SKILL.md 都没有`);
  } else {
    assert.equal(exists, false, `skills/ 目录存在但没在 files 里声明，会被 npm 漏掉`);
  }
});

test('产品: 三个搜索根目录必须与代码里写的一致（防漂移）', () => {
  // CLI 里的三个 root 是"项目 > 用户 > 内置"。任何一处改名，
  // 都会让某一层静默失效（没有报错，只是永远发现不到）。
  const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  assert.match(cli, /join\(o\.cwd, '\.modou', 'skills'\)/, '项目级 root');
  assert.match(cli, /'\.modou', 'skills'\)\s*,?\s*$/m, '用户级 root 也要是 .modou/skills');
  assert.match(cli, /'\.\.', 'skills'/, '内置 root 必须是包根的 skills/');
});

// ── 56 章：vendor 落地后的硬约束 ────────────────────────────
//
// 这几条守的是"vendor 进仓的东西真的能用"，不是"文件存在"。
// 55 章查出的教训：20 例单测全是解析逻辑，没有一例问"装完之后能用吗"。

test('vendor: 每个内置 skill 都必须有可追溯的 license 与 pin commit', () => {
  // 上游 obra/superpowers 的 15 个 SKILL.md **全部没有** license 字段，
  // 直接拷过来会被 validateMeta 判 error 并拒绝加载（实测 15/15 被拒）。
  // 所以 vendor 时必须补，且补的内容要能追溯——"内置"不等于"随手抓的快照"。
  const dir = new URL('../skills', import.meta.url).pathname;
  const names = readdirSync(dir).filter(d => existsSync(join(dir, d, 'SKILL.md')));
  assert.ok(names.length > 0, 'skills/ 里一个 SKILL.md 都没有');
  const bad: string[] = [];
  for (const n of names) {
    const s = loadSkill(join(dir, n, 'SKILL.md'));
    if (!s.meta.license) bad.push(`${n}: 缺 license`);
    const md = s.meta.metadata as any;
    if (!md?.source) bad.push(`${n}: 缺 metadata.source`);
    if (!md?.commit) bad.push(`${n}: 缺 metadata.commit`);
    // commit 必须是真 sha（40 位十六进制），不是 "pin-needed" 这种占位
    if (md?.commit && !/^[0-9a-f]{40}$/.test(String(md.commit))) bad.push(`${n}: commit 不是 40 位 sha`);
    const errs = s.issues.filter(i => i.level === 'error');
    if (errs.length) bad.push(`${n}: ${errs.map(i => i.message).join(';')}`);
  }
  assert.deepEqual(bad, [], `内置 skill 元数据不合格：\n${bad.join('\n')}`);
});

test('vendor: 默认开启的 skill 必须真的进得了骨架预算', () => {
  // 这是"默认开启"四个字唯一有意义的判据：装不进骨架就等于没开。
  // 实测背景：内置 15 个骨架合计 877 token，而预算只有 600 —— 必须靠优先级。
  const DEFAULT_ENABLED = [
    'test-driven-development', 'systematic-debugging', 'verification-before-completion',
    'requesting-code-review', 'brainstorming',
  ];
  const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  for (const n of DEFAULT_ENABLED) {
    assert.ok(cli.includes(`'${n}'`), `cli.ts 的 DEFAULT_ENABLED 缺 ${n}——名单与断言会漂移`);
  }
  const { skills } = discoverSkills([new URL('../skills', import.meta.url).pathname]);
  const plan = planLoad(skills, { systemPromptTokens: 4000, defaultEnabled: DEFAULT_ENABLED });
  const inSkeleton = plan.skeleton.split('\n').map(l => l.replace(/^- /, '').split(':')[0]);
  const missing = DEFAULT_ENABLED.filter(n => !inSkeleton.includes(n));
  assert.deepEqual(missing, [], `这些"默认开启"的 skill 实际没进骨架：${missing.join(', ')}`);
  assert.ok(plan.usage.skeleton <= 600, `骨架 ${plan.usage.skeleton} 超预算 600`);
});

test('vendor: 默认开启清单里的 skill 不能依赖同目录的脚本（零子进程承诺）', () => {
  // 05 §2 承诺"默认包零子进程、零网络"。executing-plans / subagent-driven-development
  // / writing-skills 三个的正文会让 agent 去跑 scripts/ 下的东西，所以它们不该进默认清单。
  //
  // **必须从代码里读清单，不能在这里另写一份**：初版就是各自写一份，
  // 结果把 executing-plans 加进 cli 的清单时测试照样绿——因为断言看的是测试自己的副本。
  // 这类"测试守着自己的影子"比没有测试更糟：它给人已经守住了的错觉。
  const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  const m = /const DEFAULT_ENABLED = \[([\s\S]*?)\];/.exec(cli);
  assert.ok(m, '找不到 cli.ts 里的 DEFAULT_ENABLED 清单');
  const DEFAULT_ENABLED = [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]);
  assert.ok(DEFAULT_ENABLED.length > 0, 'DEFAULT_ENABLED 是空的');

  const dir = new URL('../skills', import.meta.url).pathname;
  const offenders: string[] = [];
  for (const n of DEFAULT_ENABLED) {
    const p = join(dir, n, 'SKILL.md');
    if (!existsSync(p)) continue;
    // 正文（不含 frontmatter）里出现 scripts/ 引用即视为依赖子进程
    const body = readFileSync(p, 'utf8').split('\n---\n').slice(1).join('\n---\n');
    if (/\bscripts\//.test(body)) offenders.push(n);
  }
  assert.deepEqual(offenders, [], `这些默认 skill 依赖脚本，违反零子进程承诺：${offenders.join(', ')}`);
});
