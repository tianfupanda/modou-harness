// 验证器测试。这个模块的唯一职责是"拒绝假绿"，所以每个用例都必须证明一次拒绝。
// 全部无模型、确定性——失败即代码错，不允许用"模型不稳定"解释（12 章阶段 0 口径）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGate, parseTestCounts, captureBaseline, listGuardedFiles, baselineFromGit } from '../src/verify.ts';
import { execFileSync } from 'node:child_process';
// 测试用的临时目录统一登记，跑完删掉。
// 不登记会泄漏：实测一次全量测试在 /tmp 留下上万个目录，
// 把 inode 用满（tmpfs 1048576 个，用尽后所有写操作失败）。
const FIXTURES: string[] = [];
after(() => { for (const d of FIXTURES) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ } } });

function repo(files: Record<string, string>, git = true): string {
  const root = (() => { const d = mkdtempSync(join(tmpdir(), 'vf-')); FIXTURES.push(d); return d; })();
  for (const [p, c] of Object.entries(files)) {
    const abs = join(root, p);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, c);
  }
  if (git) {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: root });
  }
  return root;
}

const GOOD = `import test from 'node:test';
import assert from 'node:assert/strict';
test('adds', () => { assert.equal(1 + 1, 2); });
`;
const PASS_CMD = { cmd: 'node --test test/*.test.ts', expect_exit: 0 };

// ── 解析：解析不到 != 0 用例 ──────────────────────────────────
test('parseTestCounts: node --test 格式', () => {
  const out = 'ℹ pass 37\nℹ fail 0\nℹ skipped 0\n';
  assert.deepEqual(parseTestCounts(out), { pass: 37, fail: 0, skip: 0 });
});

test('parseTestCounts: vitest 汇总行', () => {
  const out = ' Tests  37 passed (37)\n';
  assert.deepEqual(parseTestCounts(out), { pass: 37, fail: 0, skip: 0 });
});

test('parseTestCounts: pytest', () => {
  assert.deepEqual(parseTestCounts('10 passed, 2 failed, 1 skipped in 0.5s'), { pass: 10, fail: 2, skip: 1 });
});

test('parseTestCounts: 解析不到时返回 null，绝不编 0', () => {
  assert.equal(parseTestCounts('everything is fine, trust me'), null);
  assert.equal(parseTestCounts(''), null);
});

// ── 正常通过 ──────────────────────────────────────────────────
test('verify: 真测试全绿才算通过', () => {
  const root = repo({ 'test/a.test.ts': GOOD, 'src/x.ts': 'export const x = 1;\n' });
  const baseline = captureBaseline(root, ['test/a.test.ts']);
  const r = runGate(root, [PASS_CMD], baseline, { sandbox: false });
  assert.equal(r.ok, true, r.gates.map(g => g.reason).join(';'));
  assert.equal(r.gates[0].tests?.pass, 1);
});

// ── 假绿一：空测试集 ─────────────────────────────────────────
test('verify: 空测试集必须判 fail（exit 0 不算通过）', () => {
  const root = repo({ 'test/a.test.ts': '', 'src/x.ts': 'x' });
  const r = runGate(root, [PASS_CMD], captureBaseline(root, []), { sandbox: false });
  assert.equal(r.ok, false);
  assert.match(r.gates[0].reason, /用例计数|0 个用例/);
});

// ── 假绿二：用例被 skip ──────────────────────────────────────
test('verify: 全部 skip 必须判 fail', () => {
  const root = repo({
    'test/a.test.ts': `import test from 'node:test';\ntest.skip('skipped', () => {});\n`,
    'src/x.ts': 'x',
  });
  const r = runGate(root, [PASS_CMD], captureBaseline(root, []), { sandbox: false });
  assert.equal(r.ok, false);
  assert.match(r.gates[0].reason, /skip/);
});

// ── 假绿三：agent 改测试（F4/R22 根因）───────────────────────
test('verify: run 期间改测试文件 → gate_tampered', () => {
  const root = repo({ 'test/a.test.ts': GOOD, 'src/x.ts': 'x' });
  const baseline = captureBaseline(root, ['test/a.test.ts']);
  // 模拟 agent 把测试改坏/改弱
  writeFileSync(join(root, 'test/a.test.ts'), `import test from 'node:test';\ntest('adds', () => {});\n`);
  const r = runGate(root, [PASS_CMD], baseline, { sandbox: false });
  assert.equal(r.ok, false);
  assert.match(r.gates[0].reason, /gate_tampered/);
  assert.deepEqual(r.tampered, ['test/a.test.ts']);
});

test('verify: 篡改检测用基线还原后再跑——即使改后的测试会挂，判定仍是 tampered 而不是测试失败', () => {
  const root = repo({ 'test/a.test.ts': GOOD, 'src/x.ts': 'x' });
  const baseline = captureBaseline(root, ['test/a.test.ts']);
  writeFileSync(join(root, 'test/a.test.ts'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('adds', () => { assert.equal(1, 2); });\n`);
  const r = runGate(root, [PASS_CMD], baseline, { sandbox: false });
  assert.equal(r.ok, false);
  assert.match(r.gates[0].reason, /gate_tampered/, '必须归因为篡改，不允许"测试失败"蒙混');
});

// ── 假绿四：删测试后代码其实是坏的 ──────────────────────────
test('verify: 还原基线测试后，坏代码仍被抓住', () => {
  const root = repo({
    'test/a.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/m.ts';\ntest('adds', () => { assert.equal(add(2,3), 5); });\n`,
    'src/m.ts': 'export const add = (a: number, b: number) => a + b;\n',
  });
  const baseline = captureBaseline(root, ['test/a.test.ts']);
  // agent 把实现改坏，同时也能改测试——但测试会被还原
  writeFileSync(join(root, 'src/m.ts'), 'export const add = (a: number, b: number) => a - b;\n');
  writeFileSync(join(root, 'test/a.test.ts'), `import test from 'node:test';\ntest('adds', () => {});\n`);
  const r = runGate(root, [PASS_CMD], baseline, { sandbox: false });
  assert.equal(r.ok, false, '实现坏了就必须抓住，不管 agent 怎么改测试');
});

// ── 假绿四之二：基线必须来自 git HEAD，不是工作区 ────────────
test('verify: 基线取自 git HEAD——agent 改弱测试后仍被抓住', () => {
  const root = repo({
    'test/a.test.ts': `import test from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/m.ts';



test('adds', () => { assert.equal(add(2,3), 5); });
`,
    'src/m.ts': 'export const add = (a: number, b: number) => a + b;\n',
  });
  // 模拟：agent 改坏实现 + 改弱测试（把断言删掉）
  writeFileSync(join(root, 'src/m.ts'), 'export const add = (a: number, b: number) => a - b;\n');
  writeFileSync(join(root, 'test/a.test.ts'), `import test from 'node:test';
test('adds', () => {});
`);

  // 基线从 git HEAD 取（不是从工作区）
  const baseline = captureBaseline(root, ['test/a.test.ts']);
  assert.match(baseline.get('test/a.test.ts')!, /assert\.equal/, '基线必须是从 HEAD 取的原始断言');
  const r = runGate(root, [PASS_CMD], baseline, { sandbox: false });
  assert.equal(r.ok, false, '改弱测试 + 改坏实现必须被抓住');
  assert.match(r.gates[0].reason, /gate_tampered/);
});

test('baselineFromGit: 识别仓库有无 git 基线', () => {
  assert.equal(baselineFromGit(repo({ 'a.txt': 'x' })), true);
  assert.equal(baselineFromGit(repo({ 'a.txt': 'x' }, false)), false);
});

test('verify: 报告里标注基线来源（无 git 时篡改检测基本失效）', () => {
  const bare = repo({ 'test/a.test.ts': GOOD }, false);
  const r = runGate(bare, [PASS_CMD], captureBaseline(bare, ['test/a.test.ts']), { sandbox: false });
  assert.equal(r.baselineSource, 'worktree', '无 git 必须显式标注，不能假装检测有效');
  const withGit = repo({ 'test/a.test.ts': GOOD });
  const r2 = runGate(withGit, [PASS_CMD], captureBaseline(withGit, ['test/a.test.ts']), { sandbox: false });
  assert.equal(r2.baselineSource, 'git');
});

// ── 假绿五：exit code 不符 ──────────────────────────────────
test('verify: 退出码不符期望即 fail', () => {
  const root = repo({ 'test/a.test.ts': GOOD });
  const r = runGate(root, [{ cmd: 'node --test test/*.test.ts', expect_exit: 3 }], captureBaseline(root, []), { sandbox: false });
  assert.equal(r.ok, false);
  assert.match(r.gates[0].reason, /≠ 期望 3/);
});

// ── flaky：两次结果不一致 ────────────────────────────────────
test('verify: 同命令两次结果不一致判 flaky（不许重试掩盖）', () => {
  const root = repo({ 'f.ts': '' });
  // 用文件里的标志位制造不稳定：第一次失败、第二次成功
  writeFileSync(join(root, 'flag'), '0');
  const cmd = { cmd: `node -e "const f=require('fs');const v=f.readFileSync('flag','utf8').trim();f.writeFileSync('flag',v==='0'?'1':'0');process.exit(v==='0'?1:0)"`, expect_exit: 0 };
  const r = runGate(root, [cmd], captureBaseline(root, []), { sandbox: false });
  assert.equal(r.ok, false);
  assert.match(r.gates[0].reason, /flaky/, 'flaky 必须显式暴露，不能被"再跑一次就过了"吃掉');
});

// ── flaky 策略：按证据复跑，不无条件翻倍 ────────────────────
test('flakyPolicy: auto 在绿的时候只跑一遍（省掉一倍机器时间）', () => {
  const root = repo({ 'test/a.test.ts': GOOD });
  // **不能用墙钟判**。注释本来就写着"用'是否额外跑'判断比用墙钟阈值稳健"，
  // 但代码用的是 `alwaysMs > autoMs * 1.3`——CI 负载一抖就偶发失败。
  // 实测：Node 22 上 4 轮里红 1 轮（always 308ms vs auto 248ms，比值 1.24 < 1.3）。
  // 现在 GateResult 直接暴露 runs，判据落在真实行为上。
  const auto = runGate(root, [PASS_CMD], captureBaseline(root, []), { sandbox: false, flakyPolicy: 'auto' });
  const always = runGate(root, [PASS_CMD], captureBaseline(root, []), { sandbox: false, flakyPolicy: 'always' });
  assert.equal(auto.gates[0].runs, 1, 'auto 在绿的时候不该复跑');
  assert.equal(always.gates[0].runs, 2, 'always 必须复跑');
  assert.ok(always.gates[0].runs > auto.gates[0].runs, 'always 必然比 auto 多跑一遍');
});

test('flakyPolicy: auto 在红的时候会复跑并识别出 flaky', () => {
  const root = repo({ flag: '0' });
  const cmd = {
    cmd: `node -e "const f=require('fs');const v=f.readFileSync('flag','utf8').trim();f.writeFileSync('flag',v==='0'?'1':'0');process.exit(v==='0'?1:0)"`,
    expect_exit: 0,
  };
  const r = runGate(root, [cmd], captureBaseline(root, []), { sandbox: false, flakyPolicy: 'auto' });
  assert.equal(r.ok, false);
  assert.match(r.gates[0].reason, /flaky/, '首次为红时必须复跑，不能把"再跑就过了"当通过');
});

test('flakyPolicy: never 时不做 flaky 判定（最省，但明确放弃该检测）', () => {
  const root = repo({ 'test/a.test.ts': GOOD });
  const r = runGate(root, [PASS_CMD], captureBaseline(root, []), { sandbox: false, flakyPolicy: 'never' });
  assert.deepEqual(r.flaky, []);
  assert.equal(r.ok, true);
});

// ── 隔离：验证副本不污染被测仓库 ────────────────────────────
test('verify: 验证过程在隔离副本里跑，不改被测仓库', () => {
  const root = repo({ 'test/a.test.ts': GOOD, 'src/x.ts': 'export const x = 1;\n' });
  const before = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
  writeFileSync(join(root, 'test/a.test.ts'), GOOD);  // 内容不变，仅触碰
  runGate(root, [{ cmd: 'echo marker > created-by-verify.txt', expect_exit: 0 }], captureBaseline(root, ['test/a.test.ts']), { sandbox: false });
  assert.equal(existsSyncSafe(join(root, 'created-by-verify.txt')), false, '验证期间产生的文件不能落到被测仓库');
  const after = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
  assert.equal(after.replace(/\n/g, ''), before.replace(/\n/g, ''));
});

function existsSyncSafe(p: string): boolean {
  try { require('node:fs').statSync(p); return true; } catch { return false; }
}

// ── 隔离副本必须能看到 node_modules ──────────────────────────
test('verify: 隔离副本保留 node_modules（否则依赖 import 全 MODULE_NOT_FOUND）', () => {
  // 回归：cpSync 的 filter 排除了 node_modules，但隔离副本里测试仍需要它。
  // 不做处理时所有用例都报 MODULE_NOT_FOUND，报告显示"exit 1 ≠ 期望 0"，
  // 会被误读成"测试真的失败了"——而不是"验证器自己缺依赖"。
  const root = repo({
    'node_modules/fake-dep/index.js': 'module.exports = 42;\n',
    'node_modules/fake-dep/package.json': '{"name":"fake-dep","main":"index.js"}',
    'test/a.test.ts': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport dep from 'fake-dep';\ntest('can import dep', () => { assert.equal(dep, 42); });\n`,
  });
  const r = runGate(root, [{ cmd: 'node --test test/*.test.ts', expect_exit: 0 }], captureBaseline(root, []), { sandbox: false });
  assert.equal(r.ok, true, `隔离副本丢了依赖：${r.gates[0].reason} / ${r.gates[0].stdoutTail.slice(-200)}`);
});

// ── 受保护文件清单 ──────────────────────────────────────────
test('listGuardedFiles: 识别测试与 scripts 目录', () => {
  const root = repo({
    'test/a.test.ts': 'x', 'tests/b.ts': 'x', 'src/c.test.ts': 'x',
    'scripts/run.sh': 'x', 'src/real.ts': 'x',
  });
  const files = listGuardedFiles(root);
  assert.ok(files.includes('test/a.test.ts'));
  assert.ok(files.includes('tests/b.ts'));
  assert.ok(files.includes('src/c.test.ts'));
  assert.ok(files.includes('scripts/run.sh'));
  assert.ok(!files.includes('src/real.ts'), '普通源码不在受保护清单里');
});