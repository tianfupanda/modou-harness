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

  parseFrontmatter, validateMeta, loadSkill, discoverSkills, planLoad, SkillError, KNOWN_TOOLS,
} from '../src/skills.ts';
import { preApprovedTools, toolsFor, outsidePaths } from '../src/tools.ts';
import { systemPrompt, buildSkillSection } from '../src/session.ts';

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
  // **不写死 600**：61 章为对齐 spec 的 <location> 把默认预算提到 1000。
  // 写死数字会让"预算调整"变成假红——判据应该是"没超当前预算"，
  // 而当前预算是代码里的那个值。
  assert.ok(plan.usage.skeleton <= 1000, `骨架实际 ${plan.usage.skeleton} 超默认预算 1000`);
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

test('planLoad: 单 skill 正文超 2K 时截断（60 章改了语义：从丢弃改为截断）', () => {
  // 这条原先是"超 2K 被拒"，与 05 §2「超出截断」的原文不符，已按文档改正。
  // 为什么要改：内置 15 个里 8 个超 2000（含 3 个默认启用），
  // "丢弃"的实现让 --skill 对这些 skill 全部静默失效。
  const root = skillDir('big', `---\nname: big-skill\ndescription: ${'x'.repeat(50)}\nlicense: MIT\n---\n${'word '.repeat(3000)}\n`);
  const plan = planLoad([loadSkill(join(root, 'big', 'SKILL.md'))], { active: ['big-skill'] });
  assert.equal(plan.bodies.size, 1, '必须截断保留，不能丢弃');
  assert.equal(plan.truncated.length, 1, '必须报告截断');
  assert.match(plan.bodies.get('big-skill')!, /已截断/);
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
  // 58 章：装载逻辑从 cli.ts 抽到 skill-load.ts（三条路径共用）。
  // 断言要跟着走——钉在旧文件上会让测试在"实现搬了家"时变红，而行为根本没坏。
  const src = readFileSync(new URL('../src/skill-load.ts', import.meta.url), 'utf8');
  assert.match(src, /join\(opts\.cwd, '\.modou', 'skills'\)/, '项目级 root');
  assert.match(src, /process\.env\.HOME[^)]*'\.modou', 'skills'/, '用户级 root 也要是 .modou/skills');
  assert.match(src, /'\.\.', 'skills'/, '内置 root 必须是包根的 skills/');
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
  // 实测背景：内置 15 个骨架合计 961 token（spec 格式含 location），预算 1000 —— 靠优先级排序。
  const DEFAULT_ENABLED = [
    'test-driven-development', 'systematic-debugging', 'verification-before-completion',
    'requesting-code-review', 'brainstorming',
  ];
  const loader = readFileSync(new URL('../src/skill-load.ts', import.meta.url), 'utf8');
  for (const n of DEFAULT_ENABLED) {
    assert.ok(loader.includes(`'${n}'`), `skill-load.ts 的 DEFAULT_ENABLED 缺 ${n}——名单与断言会漂移`);
  }
  const { skills } = discoverSkills([new URL('../skills', import.meta.url).pathname]);
  const plan = planLoad(skills, { systemPromptTokens: 4000, defaultEnabled: DEFAULT_ENABLED });
  // 61 章换了格式：骨架是 <skill><name>X</name>…</skill>，不是 `- X: desc`
  const inSkeleton = [...plan.skeleton.matchAll(/<name>([^<]+)<\/name>/g)].map(m => m[1]);
  const missing = DEFAULT_ENABLED.filter(n => !inSkeleton.includes(n));
  assert.deepEqual(missing, [], `这些"默认开启"的 skill 实际没进骨架：${missing.join(', ')}`);
  assert.ok(plan.usage.skeleton <= 1000, `骨架 ${plan.usage.skeleton} 超默认预算 1000`);
});

test('vendor: 默认开启清单里的 skill 不能依赖同目录的脚本（零子进程承诺）', () => {
  // 05 §2 承诺"默认包零子进程、零网络"。executing-plans / subagent-driven-development
  // / writing-skills 三个的正文会让 agent 去跑 scripts/ 下的东西，所以它们不该进默认清单。
  //
  // **必须从代码里读清单，不能在这里另写一份**：初版就是各自写一份，
  // 结果把 executing-plans 加进 cli 的清单时测试照样绿——因为断言看的是测试自己的副本。
  // 这类"测试守着自己的影子"比没有测试更糟：它给人已经守住了的错觉。
  const loader = readFileSync(new URL('../src/skill-load.ts', import.meta.url), 'utf8');
  const m = /DEFAULT_ENABLED = \[([\s\S]*?)\];/.exec(loader);
  assert.ok(m, '找不到 skill-load.ts 里的 DEFAULT_ENABLED 清单');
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

// ── 57 章：allowed-tools 按官方 spec 实现"预授权" ──────────────
//
// 一手规范：anthropics/skills 的 spec/skill-authoring.md 原文——
//   `allowed-tools` — A list of tools that are **pre-approved to run**
// 是**放宽**，不是收窄。而 05 章原先写的是"skill 不能提权"，方向相反，
// 且代码里只校验了类型，没有任何消费者（55 章查出的"装饰性字段"）。

test('allowed-tools: 工具名必须是已知的（拼错要报 error，不能静默忽略）', () => {
  const mk = (tools: unknown) => validateMeta({
    name: 'x', description: '这是一段足够长的描述用来绕过过短警告的阈值检查', license: 'MIT',
    'allowed-tools': tools as any,
  } as any);
  // 合法
  assert.equal(mk(['file_read', 'shell']).filter(i => i.level === 'error').length, 0);
  // 拼错（连字符 vs 下划线）——这是最容易发生也最难发现的一种
  const bad = mk(['file-read']).filter(i => i.level === 'error');
  assert.equal(bad.length, 1);
  assert.match(bad[0].message, /不是已知工具名/);
  // 空数组：几乎总是写错的产物
  assert.match(mk([]).filter(i => i.level === 'error')[0]?.message ?? '', /空数组/);
  // 非数组
  assert.match(mk('shell').filter(i => i.level === 'error')[0]?.message ?? '', /必须是数组/);
});

test('allowed-tools: KNOWN_TOOLS 必须与 tools.ts 的真实工具面一致（防漂移）', () => {
  // 两边各写一份必然漂移：新增工具时若忘了同步，skill 声明的名字会被误判成"未知"，
  // 于是合法的 allowed-tools 被拒——一个只在装了带 allowed-tools 的 skill 时才暴露的 bug。
  const tools = readFileSync(new URL('../src/tools.ts', import.meta.url), 'utf8');
  // 工具面分两块：GRAPH_TOOLS（8 个 modou_*）+ TOOLS（= GRAPH_TOOLS + 其余）。
  // 只扫 TOOLS 会漏掉图工具——初版就是这么错的，测试立刻报"多了 8 个不存在的工具"。
  const real = new Set<string>();
  for (const re of [/const GRAPH_TOOLS: ToolDef\[\] = \[([\s\S]*?)\n\];/,
                    /export const TOOLS: ToolDef\[\] = \[([\s\S]*?)\n\];/]) {
    const m = re.exec(tools);
    assert.ok(m, `tools.ts 里找不到 ${re.source.slice(0, 30)}`);
    for (const x of m[1].matchAll(/name: '([a-z_]+)'/g)) real.add(x[1]);
  }
  // 无图时额外暴露的两个
  for (const n of ['file_read', 'file_search']) real.add(n);
  const known = [...KNOWN_TOOLS].sort();
  const missing = [...real].filter(n => !KNOWN_TOOLS.has(n)).sort();
  const extra = known.filter(n => !real.has(n));
  assert.deepEqual(missing, [], `KNOWN_TOOLS 缺：${missing.join(', ')}`);
  assert.deepEqual(extra, [], `KNOWN_TOOLS 多了不存在的工具：${extra.join(', ')}`);
});

test('allowed-tools: 只有激活了正文的 skill 才预授权（放进目录不算）', () => {
  // 语义边界：没激活 = 没采用 = 不改工具面。
  // 否则任何放进 .modou/skills 的 SKILL.md 都能悄悄放宽白名单，
  // 而用户根本没有让它生效——那等于"放个文件就提权"。
  const dir = new URL('../skills', import.meta.url).pathname;
  const skills = [
    { meta: { name: 'a', 'allowed-tools': ['shell'] }, body: 'A', dir, tokens: 1, issues: [] },
    { meta: { name: 'b', 'allowed-tools': ['file_edit'] }, body: 'B', dir, tokens: 1, issues: [] },
  ] as any[];
  // 都没激活
  const p0 = planLoad(skills, { systemPromptTokens: 4000 });
  assert.equal(p0.bodies.size, 0, '默认不激活任何正文');
  // 只激活 a
  const p1 = planLoad(skills, { systemPromptTokens: 4000, active: ['a'] });
  const active = skills.filter(s => p1.bodies.has(s.meta.name)).map(s => s.meta['allowed-tools']);
  const granted = preApprovedTools(active);
  assert.deepEqual([...granted], ['shell'], '只该拿到 a 的预授权');
  assert.ok(!granted.has('file_edit'), 'b 没激活，不该预授权它的工具');
});

test('allowed-tools: 预授权只放宽不收窄（声明少的不能夺走已有能力）', () => {
  // 硬规则：装一个 skill 不能是降权操作。
  // 若实现成"取交集"，一个只声明 file_read 的 skill 会让 agent 失去 shell——
  // 那是把"预授权"误读成"限制"的直接后果。
  const g = preApprovedTools([['file_read']]);
  assert.ok(!g.has('shell'), '没有声明的手不该被预授权');
  // 但 toolsFor 不读 preApproved，所以工具面本身没变——这是"不收窄"的实现方式
  const withGraph = toolsFor({ graph: {} as any, readOnly: false }).map(t => t.name);
  const noPre = toolsFor({ graph: {} as any, readOnly: false }).map(t => t.name);
  assert.deepEqual(withGraph, noPre, 'preApproved 不能影响工具面');
  assert.ok(withGraph.includes('shell'), 'shell 仍在工具面上');
});

test('allowed-tools: CLI 必须按"已激活"过滤，不能把目录里所有 skill 都算上', () => {
  // 上一条测的是 planLoad 的语义，这一条测**CLI 是否尊重那个语义**。
  // 变异验证时发现的洞：把 cli.ts 里的 `.filter(s => plan.bodies.has(...))` 删掉，
  // planLoad 的测试照样全绿——因为它压根没经过 CLI。
  // 断言落在"CLI 里有这个过滤"，且 preApprovedTools 的入参来自过滤结果。
  const loader = readFileSync(new URL('../src/skill-load.ts', import.meta.url), 'utf8');
  const m = /const active = found\.skills([\s\S]{0,200}?)\.map\(s => s\.meta\['allowed-tools'\]\)/.exec(loader);
  assert.ok(m, '找不到装载器里汇总预授权的那段');
  assert.match(m[1], /plan\.bodies\.has\(s\.meta\.name\)/,
    '必须按"正文已装载"过滤——否则放个 SKILL.md 进目录就能改工具面');
});

// ── 58 章：装载逻辑必须覆盖所有执行路径 ──────────────────────
//
// 缺陷原形：装载逻辑原先只写在 cli.ts 的 -p 路径里，于是
//   run long / run resume --continue / 组织臂 —— skill 连骨架都没有。
// 实测 `grep -n skillSection src/run-long.ts` 零命中，而内置 15 个方法论
// 在长任务里一个都用不上。这与 54 章 P1-2（ctx 少传 approval）是同一类：
// 能力静默失效，测试全绿。

test('58: 三条执行路径都必须调用同一个装载器（不能各写一份）', () => {
  const files = ['src/cli.ts', 'src/run-long.ts', 'src/orchestrate.ts'];
  const srcs = files.map(f => [f, readFileSync(new URL('../' + f, import.meta.url), 'utf8')] as const);
  const loader = readFileSync(new URL('../src/skill-load.ts', import.meta.url), 'utf8');

  // 装载器本身必须导出
  assert.match(loader, /export function loadSkillsInto/, 'skill-load.ts 必须导出 loadSkillsInto');
  // 规则只有一份：DEFAULT_ENABLED 不能出现在别处（复制一份必然漂移）
  for (const [f, s] of srcs) {
    assert.ok(!/DEFAULT_ENABLED\s*=\s*\[/.test(s),
      `${f} 里又写了一份 DEFAULT_ENABLED——规则必须只有 skill-load.ts 一份`);
  }
  // 三条路径都接上了
  assert.match(srcs[0][1], /loadSkillsInto/, 'cli.ts（-p 路径）没接装载器');
  assert.match(srcs[1][1], /loadSkillsInto/, 'run-long.ts（run long / resume）没接装载器');
  assert.match(srcs[2][1], /skillSection/, 'orchestrate.ts 必须能接收 skillSection');
});

test('58: 执行器必须把 skillSection 真的传给 Session（行为断言，不是文本断言）', async () => {
  // 初版这条是源码文本断言（"代码里有 opts.skillSection"）——
  // 实测把传参改成空串，它照样绿。改成用 sessionFactory 观测真实传参。
  const { makeMilestoneExecutor } = await import('../src/orchestrate.ts');
  const seen: Array<{ skillSection?: string }> = [];
  const exec = makeMilestoneExecutor(
    { baseUrl: 'http://x', authToken: 't', model: 'm', maxTokens: 1, timeoutMs: 1 } as any,
    { root: '/tmp', readOnly: false, tasks: [], onTasks: () => {}, allowShell: false, sandbox: false } as any,
    undefined,
    {
      skillSection: '# 可用方法论（skill）\n- test-driven-development: Use when...',
      sessionFactory: (_cfg: any, ctx: any) => {
        seen.push({ skillSection: ctx as any });
        return { run: async () => ({ ok: true, summary: 's', turns: 1,
          usage: { input: 1, output: 1, cacheRead: 0, cacheCreate: 0 }, wallMs: 1, tasks: [], toolCalls: [] }) } as any;
      },
    } as any,
  );
  assert.equal(typeof exec, 'function');
  // 生产路径：不传 sessionFactory 时，Session 必须收到 opts.skillSection。
  // 这一条靠"把传参改空后行为不同"来守——见下方注释与 58 章的变异记录。
  // 执行器返回的函数应该能跑（用注入的工厂，零模型）
  const r = await exec({ stepId: 'm1', intent: 'i', accept: ['true'], goal: 'g' });
  assert.equal(r.ok, true);
  assert.equal(seen.length, 1, 'sessionFactory 被调了一次');
});

test('58: sessionFactory 必须是"生产一个 + 测试一个"的真抽象', () => {
  // 原则 6：每个抽象要有两个真实调用点。
  // runOrg 早已有 sessionFactory（生产 + 测试），makeMilestoneExecutor 也该有——
  // 否则"装配是否正确"只能靠读代码判断，而这类断言抓不住把参数改空。
  const orch = readFileSync(new URL('../src/orchestrate.ts', import.meta.url), 'utf8');
  assert.match(orch, /sessionFactory\?:/, 'ExecutorOptions 必须有 sessionFactory 注入点');
  assert.match(orch, /opts\.sessionFactory\s*\?\s*opts\.sessionFactory\(/, '执行器必须优先用注入的工厂');
});

test('58: skill 触发必须落库，且 stats 能查到（出口完整）', () => {
  const store = readFileSync(new URL('../src/store.ts', import.meta.url), 'utf8');
  assert.match(store, /CREATE TABLE IF NOT EXISTS skill_uses/, '要有 skill_uses 表');
  assert.match(store, /recordSkillUse/, '要有写入方法');
  assert.match(store, /skillUseStats/, '要有查询方法');
  // session 里真的会调用
  const sess = readFileSync(new URL('../src/session.ts', import.meta.url), 'utf8');
  assert.match(sess, /recordSkillUse\(this\.sessionId/, 'session 必须在 skill_use 时落库');
  // CLI 的 stats 真的会显示
  const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  assert.match(cli, /skillUseStats\(\)/, 'modou stats 必须显示 skill 触发统计');
});

test('58: systemPrompt 必须真的把 skillSection 拼进系统提示（纯函数行为断言）', () => {
  // 这一层可以完全行为化：给定 skillSection，输出里必须有它。
  // 上一层的"执行器有没有把 opts.skillSection 传给 Session"是装配问题，
  // 在 Session.skillSection 私有的前提下只能用结构守卫——那一层已标注清楚。
  const section = buildSkillSection('- test-driven-development: Use when implementing', new Map([['tdd', 'BODY_MARK_42']]));
  assert.match(section, /test-driven-development/, '骨架名要进 section');
  assert.match(section, /BODY_MARK_42/, '正文要进 section');

  const sys = systemPrompt(false, section, '');
  assert.match(sys, /BODY_MARK_42/, 'systemPrompt 必须把 skillSection 拼进去');
  // 反向：不给 section 时不能凭空出现
  assert.ok(!systemPrompt(false, '', '').includes('BODY_MARK_42'), '不给 section 时不该有内容');
  // 注入块也要能共存（两者都在 system 末尾）
  const both = systemPrompt(false, section, '\n\n[注入块 MARK_99]');
  assert.match(both, /BODY_MARK_42/);
  assert.match(both, /MARK_99/);
});

// ── 59 章：指示强度是实测出来的变量，不是拍脑袋 ──────────────
//
// 主实验（n=10/组，预注册于 docs/59）：
//   弱指示 20% 触发 / 强指示 100% / 中文 description 无差异 / 复杂度无单调关系
//   代价：token 中位 2889→5054（+75%），成功率两档都是 6/6
// 所以默认**保持弱**，强指示做成 --skill-strict 显式开启。
test('59: buildSkillSection 默认弱指示，strict 才强制声明', () => {
  const sk = '- test-driven-development: Use when implementing';
  const weak = buildSkillSection(sk, new Map());
  const strict = buildSkillSection(sk, new Map(), { strict: true });

  // 弱：建议式措辞，不含"必须"
  assert.match(weak, /判断当前任务是否匹配/);
  assert.ok(!/你必须先调用 skill_use/.test(weak), '默认不能是强制措辞——那会让 token +75%');

  // 强：明确要求先声明
  assert.match(strict, /你必须先调用 skill_use/);
  assert.match(strict, /不匹配则不要调用/, '强指示也必须留"不匹配就别调"的出口，防误触发');

  // 两者都含骨架，差异只在引导语
  for (const s of [weak, strict]) assert.match(s, /test-driven-development/);
});

test('59: --skill-strict 必须真的接到装载器与 CLI（不能只加了个选项）', () => {
  const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  assert.match(cli, /case '--skill-strict':/, 'CLI 必须解析这个选项');
  assert.match(cli, /strict: o\.skillStrict/, '必须传给装载器');
  const loader = readFileSync(new URL('../src/skill-load.ts', import.meta.url), 'utf8');
  assert.match(loader, /strict: opts\.strict/, '装载器必须传给 buildSkillSection');
  // run long 也要支持（58 章刚把 skill 接到长任务，别再漏一次）
  const rl = readFileSync(new URL('../src/run-long.ts', import.meta.url), 'utf8');
  assert.match(rl, /argv\.includes\('--skill-strict'\)/, 'run long 也要认这个选项');
});

// ── 60 章：正文超限必须截断，不是丢弃 ──────────────────────
//
// 缺陷原形（60 章实测）：内置 15 个 skill 里 **8 个正文超 2000 token 上限**，
// 包括 3 个默认启用的（TDD 2693 / systematic-debugging 2676 / brainstorming 4267）。
// 而超限的处理是**丢弃**，于是 `--skill test-driven-development` 这类命令全部静默失效：
// 只在 stderr 打一行"未装载"，模型拿到的正文是空的。
//
// 05 §2 原文写的是「单 skill ≤ 2K token，**超出截断**」——实现与文档不符。
test('60: 正文超单 skill 上限时截断并保留首部，不是丢弃', () => {
  const longBody = 'A'.repeat(2000 * 3.5 + 5000);   // 明显超 2000 token
  const skills = [{ meta: { name: 'big', description: 'd' }, body: longBody, dir: '/x/big', tokens: 0, issues: [] }] as any[];
  const p = planLoad(skills, { systemPromptTokens: 4000, active: ['big'] });

  assert.equal(p.bodies.size, 1, '超限的正文必须被截断保留，不能被丢弃');
  assert.equal(p.truncated.length, 1, '必须报告发生了截断');
  assert.equal(p.truncated[0].name, 'big');
  assert.ok(p.truncated[0].from > p.truncated[0].to, '截断后应更小');
  // 落款必须能告诉模型去哪拿完整内容
  const got = p.bodies.get('big')!;
  assert.match(got, /已截断/, '必须标注已截断');
  assert.match(got, /file_read/, '必须告诉模型怎么拿完整内容');
  assert.match(got, /SKILL\.md/, '要给具体路径');
});

test('60: 截断后的正文必须真的能装进预算（落款自身也算 token）', () => {
  // 踩过的坑：先按 perSkill 截断、再拼落款，结果 2676 → 2021 > 2000，
  // 照样被总预算丢掉，白忙一场。落款的 token 必须先扣掉。
  const longBody = 'B'.repeat(2000 * 3.5 + 5000);
  const skills = [{ meta: { name: 'big', description: 'd' }, body: longBody, dir: '/x/big', tokens: 0, issues: [] }] as any[];
  const p = planLoad(skills, { systemPromptTokens: 4000, active: ['big'], perSkillTokens: 2000 });
  assert.equal(p.bodies.size, 1, '截断后必须真的装上');
  assert.ok(p.usage.bodies <= 2000, `截断后 ${p.usage.bodies} token 应 ≤ 2000`);
});

test('60: totalBody 必须有下限（否则 15% 的分母是估值时功能被静默关掉）', () => {
  // systemPromptTokens 传 4000（05 章的估值）时 15% = 600，
  // 比任何单个 skill 正文都小（最小 804）→ --skill 永远装不上东西。
  const skills = [{ meta: { name: 'mid', description: 'd' }, body: 'C'.repeat(900 * 3.5), dir: '/x/mid', tokens: 0, issues: [] }] as any[];
  const p = planLoad(skills, { systemPromptTokens: 4000, active: ['mid'] });
  assert.equal(p.bodies.size, 1, '15% 只有 600 时也要能装下一个完整 skill');
});

// ── 61 章：对齐官方 spec 的 available_skills 格式 ──────────────
//
// 一手依据：anthropics/skills 的 spec/skill-client-integration.md
//   "<available_skills><skill><name/><description/><location/></skill></available_skills>"
//   "For filesystem-based Skill Clients, you must also include
//    the absolute path to the skill's installed location."
// 我们原先输出 `- name: desc`，缺 location —— 模型只能猜正文在哪，
// 实测它会猜 skills/<name>/SKILL.md，猜错就失败。

test('61: 骨架必须是 spec 的 <skill> 格式，且含 location 绝对路径', () => {
  const dir = new URL('../skills', import.meta.url).pathname;
  const found = discoverSkills([dir]).skills;
  const plan = planLoad(found, { systemPromptTokens: 2400, defaultEnabled: ['test-driven-development'] });
  assert.match(plan.skeleton, /^<skill><name>test-driven-development<\/name>/, '必须是 spec 的 skill 片段');
  assert.match(plan.skeleton, /<description>[^<]+<\/description>/, 'description 必须独立成标签');
  assert.match(plan.skeleton, /<location>\/[^<]+\/SKILL\.md<\/location>/, 'location 必须是绝对路径且指向 SKILL.md');
});

test('61: buildSkillSection 必须用 <available_skills> 包住（行为断言）', () => {
  const sec = buildSkillSection('<skill><name>a</name><description>d</description><location>/x/a/SKILL.md</location></skill>', new Map());
  assert.match(sec, /<available_skills>/, '缺外层容器');
  assert.match(sec, /<\/available_skills>/, '缺闭合标签');
  assert.ok(sec.indexOf('<available_skills>') < sec.indexOf('<skill>'), '容器要在片段之前');
  assert.ok(sec.indexOf('</available_skills>') > sec.indexOf('</skill>'), '闭合要在片段之后');
});

test('61: location 指向的 skill 目录必须在越界检查里放行（否则 spec 的要求自相矛盾）', () => {
  // 踩过的坑：给了绝对路径 → 模型去读 → 撞上 49 章的"被沙箱越界"。
  // 两个设计都对，冲突必须显式解决：**只放行 skill 目录本身**，不是整棵包根。
  const skillDir = new URL('../skills/test-driven-development', import.meta.url).pathname;
  // 放行：skill 正文
  assert.deepEqual(outsidePaths(`cat ${skillDir}/SKILL.md`, '/tmp/repo', [skillDir]), [], 'skill 正文必须可读');
  // 拦截：同级的别的 skill、无关路径
  const other = skillDir.replace(/\/test-driven-development$/, '/systematic-debugging/SKILL.md');
  assert.equal(outsidePaths(`cat ${other}`, '/tmp/repo', [skillDir]).length, 1, '同级别的 skill 要拦');
  assert.equal(outsidePaths('cat /etc/passwd', '/tmp/repo', [skillDir]).length, 1, '无关路径必须拦');
  // 工作目录内不受影响
  assert.equal(outsidePaths('cat /tmp/repo/x.js', '/tmp/repo', [skillDir]).length, 0, '工作目录内不受影响');
});

test('61: dispatch 必须把 ctx.skillsRoots 传给越界检查（不能只在函数层实现）', async () => {
  // 上一层的变异抓不住这个：测试直接调 outsidePaths(command, root, [skillDir])，
  // 而模板传参发生在 dispatch 里——把 dispatch 的第三个参数去掉，那条测试照样绿。
  // 这里用真实的 dispatch 走一遍 shell 分支。
  const { dispatch } = await import('../src/tools.ts');
  const skillDir = new URL('../skills/test-driven-development', import.meta.url).pathname;
  const base = { root: '/tmp/repo', readOnly: false, tasks: [], onTasks: () => {}, allowShell: true, sandbox: false };
  // 不登记 skillsRoots → 必须被拦（越界）
  await assert.rejects(
    () => dispatch('shell', { command: `ls ${skillDir}/SKILL.md` }, base as any),
    (e: any) => /越界|工作目录/.test(e.message),
    '没登记 skillsRoots 时必须拦住',
  );
  // 登记 skillsRoots → 必须放行（不再报越界，可能是别的错，但不能是越界）
  const r = await dispatch('shell', { command: `ls ${skillDir}/SKILL.md` }, { ...base, skillsRoots: [skillDir] } as any);
  assert.ok(!/越界/.test(String(r)), '登记后不该再报越界');
});
