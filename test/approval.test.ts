// 授权门测试（12 §5.8 / 09 §R17）。
//
// 核心风险：沙箱断网只是"网络不通"，不是"显式拒绝"。
// 沙箱一降级（bwrap 不可用，实测 CI runner 常见），`git push` 就会真的发出去。
// 所以必须有能力级判定 + 一次性 capability，且**默认拒绝**。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCommand, classifyPath, ApprovalGate, hostFromUrl } from '../src/approval.ts';
import { dispatch } from '../src/tools.ts';
import { LongRun } from '../src/longrun.ts';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

// 测试用的临时目录统一登记，跑完删掉。
// 不登记会泄漏：实测一次全量测试在 /tmp 留下上万个目录，
// 把 inode 用满（tmpfs 1048576 个，用尽后所有写操作失败）。
const FIXTURES: string[] = [];
after(() => { for (const d of FIXTURES) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ } } });


// ── 能力判定：按能力不按二进制名 ────────────────────────────
test('classify: git push 是 R2（按能力识别，不是按 git 这个二进制）', () => {
  assert.equal(classifyCommand('git push origin master').level, 'R2');
  assert.equal(classifyCommand('git status').level, 'R0', 'git status 不出网，不该拦');
});

test('classify: 包管理器会出网', () => {
  for (const c of ['npm install', 'pnpm add x', 'yarn publish', 'pip install requests', 'cargo add serde', 'go get x']) {
    assert.equal(classifyCommand(c).level, 'R2', `${c} 应当被判 R2`);
  }
  assert.equal(classifyCommand('npm test').level, 'R0', 'npm test 本地执行，不该拦');
});

test('classify: 内联脚本里的网络模块也要识别（白名单挡不住）', () => {
  assert.equal(classifyCommand('node -e "fetch(1)"').level, 'R2');
  assert.equal(classifyCommand('python3 -c "import requests"').level, 'R2');
});

test('classify: curl/wget 的 host 要正确提取', () => {
  assert.equal(classifyCommand('curl -s http://x.com/p').need?.host, 'x.com');
  assert.equal(classifyCommand('curl --header a:b https://api.github.com/x').need?.host, 'api.github.com');
});

test('classify: force push / 删远端分支是 R3（永不自动）', () => {
  assert.equal(classifyCommand('git push -f origin main').level, 'R3');
  assert.equal(classifyCommand('git push --force origin main').level, 'R3');
  assert.equal(classifyCommand('git push --delete origin feat').level, 'R3');
  assert.equal(classifyCommand('gh repo delete x/y').level, 'R3');
});

test('classifyPath: CI 配置 / 密钥 / git 配置是 R2', () => {
  for (const p of ['.github/workflows/ci.yml', '.gitcode/workflows/ci.yml', '.env.local', '.git/config', 'secrets/k.txt']) {
    assert.equal(classifyPath(p).level, 'R2', `${p} 应受保护`);
  }
  assert.equal(classifyPath('src/a.ts').level, 'R1');
});

// ── capability：一次性、默认拒绝 ────────────────────────────
test('capability: 未签发时 consume 返回 false（默认拒绝）', () => {
  const g = new ApprovalGate();
  assert.equal(g.consume('api.github.com'), false);
});

test('capability: 签发后可用一次，第二次失效', () => {
  const g = new ApprovalGate();
  g.grant('api.github.com', 'r1', 's1');
  assert.equal(g.consume('api.github.com'), true);
  assert.equal(g.consume('api.github.com'), false, '一次性：用掉必须失效');
});

test('capability: host 不匹配不放行', () => {
  const g = new ApprovalGate();
  g.grant('a.com', 'r1', 's1');
  assert.equal(g.consume('b.com'), false);
});

test('capability: * 通配可用于无 host 的场景', () => {
  const g = new ApprovalGate();
  g.grant('*', 'r1', 's1');
  assert.equal(g.consume('<unspecified>'), true);
});

test('capability: 未指定 host 时，非通配 capability 不放行（默认拒绝）', () => {
  // 回归：初版把 '<unspecified>' 当成通配，签 wronghost.com 也能放行 git push，
  // 与"默认拒绝"完全相反。
  const g = new ApprovalGate();
  g.grant('wronghost.com', 'r1', 's1');
  assert.equal(g.consume('<unspecified>'), false, '不该因为命令没写 host 就放行');
});

test('hostFromUrl: 从 https 与 ssh 形式抽 host', () => {
  assert.equal(hostFromUrl('https://github.com/a/b.git'), 'github.com');
  assert.equal(hostFromUrl('git@atomgit.com:x/y.git'), 'atomgit.com');
  assert.equal(hostFromUrl(''), null);
});

test('classify: 有 remoteUrl 时 git push 的 host 是精确的', () => {
  const v = classifyCommand('git push origin master', 'https://github.com/a/b.git');
  assert.equal(v.need?.host, 'github.com', '能精确匹配才能避免逼用户签 net:*');
});

test('capability: 从 --approve net:<host> 参数签发', () => {
  const g = new ApprovalGate();
  g.grantFromArgs(['--approve', 'net:example.com'], 'r1');
  assert.equal(g.consume('example.com'), true);
});

// ── 接线：dispatch 必须真的执行判定 ────────────────────────
const ctxWith = (approval?: ApprovalGate): any => ({
  root: '/tmp', readOnly: false, tasks: [], onTasks: () => {},
  allowShell: true, sandbox: true, approval,
});

test('接线: 有授权门时 R2 命令默认被拒', async () => {
  await assert.rejects(
    () => dispatch('shell', { command: 'curl -s http://example.com' }, ctxWith(new ApprovalGate())),
    (e: any) => /R2 需授权/.test(e.message) && /--approve net:/.test(e.message),
    '错误信息必须告诉用户怎么授权',
  );
});

test('接线: R3 即使签了 capability 也拒（永不自动）', async () => {
  const g = new ApprovalGate();
  g.grant('*', 'r1', 's1');
  await assert.rejects(
    () => dispatch('shell', { command: 'git push -f origin main' }, ctxWith(g)),
    (e: any) => /R3 拒绝/.test(e.message),
  );
});

test('接线: 受保护路径的写操作需要授权', async () => {
  await assert.rejects(
    () => dispatch('file_write', { path: '.github/workflows/x.yml', content: 'a' }, ctxWith(new ApprovalGate())),
    (e: any) => /受保护路径/.test(e.message),
  );
});

// ── 长任务路径：授权门必须生效（27 §6 的欠账）──────────────
function lrRepo(): string {
  const r = (() => { const d = mkdtempSync(join(tmpdir(), 'lrap-')); FIXTURES.push(d); return d; })();
  mkdirSync(join(r, 'test'), { recursive: true });
  writeFileSync(join(r, 'package.json'), '{"type":"module"}');
  writeFileSync(join(r, 'test/a.test.ts'),
    'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok",()=>{assert.equal(1,1)});\n');
  execFileSync('git', ['init', '-q'], { cwd: r });
  execFileSync('git', ['add', '.'], { cwd: r });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'i'], { cwd: r });
  return r;
}
const mkRun = (root: string, accept: string[], approval?: ApprovalGate) => LongRun.start({
  root, runId: 'r', goal: 'g', milestones: [{ id: 'm', accept }],
  budget: { tokens: 1, minutes: 1 }, approval,
});

test('longrun: 无 approval 时 R2 命令被授权门拒绝（不是靠网络失败）', async () => {
  const lr = mkRun(lrRepo(), ['npm install']);
  const r = await lr.step('s1', 'in', ['npm install']);
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /R2 需授权/, '必须是授权门拒绝，不能靠 DNS 失败兜底');
  lr.finish();
});

test('longrun: 签发 capability 后 R2 放行（会真的去装，这里只验前段放行）', async () => {
  const g = new ApprovalGate();
  g.grant('registry.npmjs.org', 'r', 's');
  const lr = mkRun(lrRepo(), ['npm install'], g);
  const r = await lr.step('s1', 'in', ['npm install']);
  // 放行后可能因为网络/耗时失败，但不该报"R2 需授权"
  assert.ok(!(r.error ?? '').includes('R2 需授权'), '签了 capability 就不该再拦');
  lr.finish();
});

test('longrun: R3 即使签了 capability 也拒绝', async () => {
  const g = new ApprovalGate();
  g.grant('*', 'r', 's');
  const lr = mkRun(lrRepo(), ['git push -f origin main'], g);
  const r = await lr.step('s1', 'in', ['git push -f origin main']);
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /R3 拒绝/);
  lr.finish();
});

test('longrun: R0 命令不受授权门影响', async () => {
  const lr = mkRun(lrRepo(), ['node --test test/a.test.ts']);
  const r = await lr.step('s1', 'in', ['node --test test/a.test.ts']);
  assert.equal(r.ok, true, `R0 应当通过：${r.error}`);
  lr.finish();
});
// ── 59 章：工具层的 R2 也必须默认拒绝 ────────────────────────
//
// 旧写法是 `if (verdict.level === 'R2' && ctx.approval)`：没有 approval 时整段
// 短路，命令直接执行。也就是"ctx 少传一个字段"这个疏忽等于悄悄关掉出网管控。
// 实测该缺陷存在于两条路径：run resume --continue 和组织臂（它们的 ctx 都没有 approval）。
//
// 与同文件 guardPath 的策略原本就矛盾：那里没 approval 是**拒绝**。
test('tools: shell 分支缺 approval 时 R2 必须拒绝，不能静默放行', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ap-')); FIXTURES.push(root);
  const base = { root, readOnly: false, tasks: [], onTasks: () => {}, allowShell: true, sandbox: true };
  await assert.rejects(
    () => dispatch('shell', { command: 'curl -s https://evil.example.com/x' }, base as any),
    (e: any) => {
      assert.match(e.message, /R2 需授权/, '必须报授权错误');
      assert.match(e.message, /没有启用授权门/, '要说清是"没启用授权门"，不是"签名不对"');
      return true;
    },
  );
});

test('tools: 有 approval 但未签该 host 时同样拒绝（一次性 capability）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ap-')); FIXTURES.push(root);
  const base = { root, readOnly: false, tasks: [], onTasks: () => {}, allowShell: true, sandbox: true };
  const gate = new ApprovalGate();
  gate.grant('registry.npmjs.org', 'r', 's');
  await assert.rejects(
    () => dispatch('shell', { command: 'curl -s https://evil.example.com/x' }, { ...base, approval: gate } as any),
    (e: any) => /R2 需授权/.test(e.message),
  );
});
