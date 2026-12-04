// 49 章：agent 会跳出工作目录。
//
// 这是本仓库第一次发现「沙箱边界漏了」——assertInside 只保护三个文件工具，
// shell 完全不检查路径。这个缺口必须用测试钉住，否则修复后容易退化。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const TOOLS = readFileSync(new URL('../src/tools.ts', import.meta.url), 'utf8');

test('工作目录: 文件工具都受 assertInside 保护', () => {
  // file_read / file_edit / file_write 三个都必须调用
  const calls = (TOOLS.match(/assertInside\(ctx\.root, input\.path\)/g) ?? []).length;
  assert.ok(calls >= 3, `assertInside 应至少被 3 个文件工具调用，实际 ${calls} 处`);
});

test('工作目录: shell 分支必须有越界检查（49 章修复后）', () => {
  // 这条原本是"记录现状"（断言 shell 没有检查）。49 章修好后改成反向断言了——
  // 正好符合它当时写的"修好后请把它改成反向断言"。
  //
  // **不能取固定长度窗口**：初版是 `slice(idx, idx + 2500)`，59 章在 shell 分支里
  // 加了一段注释就把 outsidePaths 挤出了窗口，测试变红——但它保护的行为根本没坏。
  // 那是"测试用字符数当代理指标"的老毛病（48 章：我从输出长度推断内容，结论全错）。
  // 改成找到**下一个 case 标签**为止，窗口随代码长度自适应。
  const start = TOOLS.indexOf("case 'shell':");
  assert.ok(start > 0, '找不到 shell 分支');
  const nextCase = TOOLS.indexOf("\n    case '", start + 1);
  const shellBranch = TOOLS.slice(start, nextCase > 0 ? nextCase : TOOLS.length);
  assert.match(shellBranch, /outsidePaths/, 'shell 分支必须调用 outsidePaths 做越界检查');
});

test('工作目录: 偏离度指标能识别改错文件', () => {
  // 49 章加进 agent-diagnose 的指标
  const diag = readFileSync(new URL('../tools/agent-diagnose.mjs', import.meta.url), 'utf8');
  assert.match(diag, /off_target_edits/, '要有偏离度指标');
  // 必须按"同一文件"判，不能比字符串——绝对路径版本会被误判（实测踩到）
  assert.match(diag, /sameFile/, '要用 sameFile 处理绝对/相对路径');
  assert.match(diag, /endsWith\('\/' \+ b\)/, 'sameFile 要能识别绝对路径版本');
});

test('工作目录: 已实测的偏离数据（5 任务全 0）', () => {
  const d = JSON.parse(readFileSync(new URL('../research/evidence/49-offtarget.json', import.meta.url), 'utf8'));
  // 注意：修复后第一次算出 tasks_off_target=1，是**指标 bug**——它把绝对路径版本的目标文件
  // 误判成偏离。真偏离数是 0。这里断言的是修正后的结论。
  assert.equal(d.aggregate.tasks_off_target, 0,
    '5 个任务都是 on-target——说明"改错文件"不普遍，只在特定情况下发生');
  assert.equal(d.aggregate.tasks, 5);
  // 越界证据必须留档
  assert.match(d.findings.escape_evidence.command, /^cd \/home/,
    '要保留那条越界命令作为证据');
  assert.match(d.findings.root_cause, /shell 工具不检查工作目录/);
});

// ── 工作目录边界：绝对路径参数（49 章修复）──────────────
// `cd` 检查拦不住绝对路径。实测 agent 用 `ls /abs/repo`、`head /abs/repo/README.md`、
// `git -C /abs/repo log` 读遍了隔离副本之外的原始仓库。

test('工作目录: 预注册判据必须如实记录（含未达成的）', () => {
  const d = JSON.parse(readFileSync(new URL('../research/evidence/49-offtarget.json', import.meta.url), 'utf8'));
  const cr = d.fix_verification.preregistered_criteria;
  assert.equal(cr.length, 3, '三条预注册判据都要在');
  // 必须记录"未达成"的那两条——只报达成的是选择性报告
  assert.ok(cr.some((c: any) => c.met === false), '必须如实记录未达成的判据');
  assert.match(d.fix_verification.conclusion, /归因又错了一次/,
    '要承认"越界不是失败原因"这个二次归因错误');
});

test('工作目录: 绝对路径越界被拦截', async () => {
  const { dispatch } = await import('../src/tools.ts');
  const ctx = { root: '/tmp/probe-root', readOnly: false, tasks: [], onTasks: () => {}, allowShell: true, sandbox: false } as any;
  for (const cmd of [
    'ls -la /home/someone/other-repo',
    'head /home/someone/other-repo/README.md',
    'git -C /home/someone/other-repo log --oneline',
    'cat /etc/passwd',
  ]) {
    await assert.rejects(() => dispatch('shell', { command: cmd }, ctx), /路径越界/,
      `${cmd} 应当被拦截——越界会让 agent 读到副本外的状态`);
  }
});

test('工作目录: 正常命令与系统路径不被误拦', async () => {
  const { dispatch } = await import('../src/tools.ts');
  const ctx = { root: '/tmp/probe-root', readOnly: false, tasks: [], onTasks: () => {}, allowShell: true, sandbox: false } as any;
  for (const cmd of [
    'ls -la',
    'ls /tmp/probe-root/src',
    'node --test test/*.test.ts 2>/dev/null',
    'cat /dev/null',
  ]) {
    // 不该抛「路径越界」（可能因为别的理由失败，但那不是越界）
    try { await dispatch('shell', { command: cmd }, ctx); }
    catch (e: any) { assert.ok(!/路径越界/.test(e.message), `${cmd} 被误拦：${e.message}`); }
  }
});

test('工作目录: /tmp 不能整个放行（副本之间要隔离）', async () => {
  const { outsidePaths } = await import('../src/tools.ts');
  // 工作副本在 /tmp/<xxx> 下，放行 /tmp 等于让 agent 读别人的副本
  const got = outsidePaths('ls /tmp/another-repo/src', '/tmp/my-work');
  assert.ok(got.includes('/tmp/another-repo/src'),
    `/tmp 下别的目录必须算越界，实际返回 ${JSON.stringify(got)}`);
  // 自己所在的临时目录不算越界
  assert.deepEqual(outsidePaths('ls /tmp/my-work/src', '/tmp/my-work'), []);
});

test('工作目录: 带连字符的目录名要能识别（other-repo 不能截成 other）', async () => {
  const { outsidePaths } = await import('../src/tools.ts');
  // 第一版 isPathChar 不含 -，把 /home/someone/other-repo 截成 /home/someone/other，
  // 于是误判成"后面紧跟 - 不是边界"直接漏报。实测踩到。
  assert.deepEqual(outsidePaths('ls -la /home/someone/other-repo', '/tmp/w'),
    ['/home/someone/other-repo'],
    '连字符必须属于路径字符');
});

test('工作目录: 字符串拼接里的 /p- 不能误判成路径', async () => {
  const { outsidePaths } = await import('../src/tools.ts');
  // 单元测试里有 fs.mkdtempSync(os.tmpdir()+"/p-")，第一版把 /p- 当成越界路径，
  // 让那条 mkdtemp 测试直接挂了。以 - 结尾一律视为拼接痕迹。
  assert.deepEqual(outsidePaths(`node -e 'fs.mkdtempSync(os.tmpdir()+"/p-")'`, '/tmp/w'), [],
    '拼接痕迹不能被当成绝对路径');
});

// ── --trace-full：诊断必需的信息出口（50 章）────────────
// 48 章只看到 out_len=28 就推断"是错误输出"，实际那是正常的压缩输出。
// 看不到内容就没法归因，只能猜——三次错误归因里有两次是因为这个。

test('诊断: CLI 必须提供 --trace-full（输出完整 tool output）', () => {
  const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  assert.match(cli, /--trace-full/, '要有这个选项');
  assert.match(cli, /\.\.\.\(o\.traceFull \? \{ output: c\.output \} : \{\}\)/,
    '--trace-full 时要带上完整 output，不只是长度');
});

test('诊断: 已归档的完整轨迹存在且可读', () => {
  const t = readFileSync(new URL('../research/evidence/50-trace-full/engcfg-shared-dir.txt', import.meta.url), 'utf8');
  assert.match(t, /turns=40/, '这份轨迹是那个稳定失败的 40 轮任务');
  assert.match(t, /定位 rag-store worker SIGBUS 崩溃/, '要包含那条决定性证据');
  // 必须有完整 output，不只是长度
  assert.match(t, /--- output \(\d+ 字符\) ---/, '要含 output 全文标记');
});
