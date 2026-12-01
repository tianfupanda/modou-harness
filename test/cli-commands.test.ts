// CLI 子命令接线测试（25 §5 的同一方法：只测"用户能不能用"，不测组件内部）。
//
// 存在理由：核对时发现 plan / run / resume 三个功能**只有库、没有 CLI 入口**，
// 用户根本用不了，而文档写着"已实现"。
// 这些断言保证"命令存在"且"参数解析正确"，防止再次变成"只有测试在用的库"。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const CLI = new URL('../src/cli.ts', import.meta.url).pathname;
const run = (args: string[], env: Record<string, string> = {}) => {
  try {
    const out = execFileSync('node', [CLI, ...args], {
      encoding: 'utf8', stdio: 'pipe', env: { ...process.env, ...env }, timeout: 60000,
    });
    return { code: 0, out };
  } catch (e: any) {
    return { code: e.status ?? 1, out: String(e.stdout ?? '') + String(e.stderr ?? '') };
  }
};

test('cli: --help 必须列出 plan / run / resume（否则用户不知道它们存在）', () => {
  const { out } = run(['--help']);
  for (const cmd of ['modou plan', 'modou run', 'modou run resume']) {
    assert.ok(out.includes(cmd), `--help 缺 "${cmd}"——功能存在但用户发现不了等于没有`);
  }
});

test('cli: plan 缺少目标时报用法错误（不是崩溃）', () => {
  const r = run(['plan']);
  assert.equal(r.code, 2, '缺参数应当退出码 2（用法错误），不是 1 或崩溃');
  assert.match(r.out, /用法/);
});

test('cli: run 缺少 plan 路径时报用法错误', () => {
  const r = run(['run']);
  assert.equal(r.code, 2);
  assert.match(r.out, /用法/);
});

test('cli: run resume 缺少 run-id 时报用法错误', () => {
  const r = run(['run', 'resume']);
  assert.equal(r.code, 2);
  assert.match(r.out, /用法/);
});

// 参数解析：`-C <dir>` 的值不能被当成位置参数（实测曾报 EISDIR / ENOENT）
test('cli: run 的位置参数解析会跳过 -C 的值', () => {
  const r = run(['run', '-C', '/tmp', '/definitely/not/a/plan.json']);
  assert.match(r.out, /读取 plan 失败/, '应当把 /definitely/... 当 plan 路径，而不是把 /tmp 当成它');
  assert.match(r.out, /not\/a\/plan\.json/, '错误信息里应出现真正的 plan 路径');
});

test('cli: resume 对不存在的 run 拒绝而非猜测', () => {
  const r = run(['run', '-C', '/tmp', 'resume', 'no-such-run-xyz']);
  assert.notEqual(r.code, 0, '不存在的 run 必须失败');
  assert.match(r.out, /续跑被拒绝|不存在/);
});

// 源码级断言：三个命令必须真接到 cmd 分发上（防止只加了函数没接线）
test('cli: run/plan 已接入 cmd 分发（不是只定义了函数）', () => {
  const src = readFileSync(CLI, 'utf8');
  assert.match(src, /case 'run': o\.cmd = 'run'/, 'run 未接入参数解析');
  assert.match(src, /case 'plan': o\.cmd = 'plan'/, 'plan 未接入参数解析');
  assert.match(src, /o\.cmd === 'run'\) return await runCmd/, 'runCmd 未被分发调用');
  assert.match(src, /o\.cmd === 'plan'\) return await planCmd/, 'planCmd 未被分发调用');
});
test('cli: --help 必须列出 run long（长任务入口）', () => {
  const help = run(['--help']).out;
  assert.match(help, /run long <task\.json>/, '长任务入口必须出现在帮助里，否则用户不知道它存在');
});

test('cli: 有 -C 时子命令参数不能被偏移吃掉（slice(3) 的坑）', () => {
  const src = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  // `-C /tmp/x` 占两个位置，硬编码 slice(3) 会把路径当成子命令。
  // 这个 bug 在 25 章以 ENOENT 出现过，本次以 EISDIR 复发。
  assert.match(src, /function afterSubcommand/, '要按名字定位子命令，不能硬编码偏移');
  const runLine = src.split('\n').find(l => l.includes("o.cmd === 'run'")) ?? '';
  assert.match(runLine, /afterSubcommand\(/, 'run 分发必须用它');
  assert.ok(!/slice\(3\)/.test(runLine), 'run 分发不该再用 slice(3)');
});
