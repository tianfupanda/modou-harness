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
//
// 这条断言在 62 章被改过一次：它原来要求 runCmd/planCmd **定义在 cli.ts**，
// 而拆分后实现搬到 run-long.ts / cmds.ts 了，于是它变红——但它保护的行为
// （"命令被分发")根本没坏。判定条件应该落在"分发真的发生"，
// 不是"函数写在哪个文件"。现在改成：分发处必须 import 出真正的实现。
test('cli: run/plan 已接入 cmd 分发（不是只定义了函数）', () => {
  const src = readFileSync(CLI, 'utf8');
  assert.match(src, /case 'run': o\.cmd = 'run'/, 'run 未接入参数解析');
  assert.match(src, /case 'plan': o\.cmd = 'plan'/, 'plan 未接入参数解析');
  // run 的实现在 run-long.ts（61/62 章拆分），分发处必须 import 它
  assert.match(src, /o\.cmd === 'run'\)[\s\S]{0,200}run(Org)?Cmd/, 'run 未被分发调用');
  assert.match(src, /run-long\.ts/, 'run 的实现必须从 run-long.ts 取（不能只是留着函数没人调）');
  // plan 的实现在 cmds.ts
  assert.match(src, /o\.cmd === 'plan'\)[\s\S]{0,120}cmds\.ts/, 'planCmd 未从 cmds.ts 分发调用');
  // 实现文件必须真的导出（否则分发是悬空的）
  const cmds = readFileSync(new URL('../src/cmds.ts', import.meta.url), 'utf8');
  assert.match(cmds, /export async function planCmd/, 'cmds.ts 必须导出 planCmd');
  assert.match(cmds, /export async function indexCmd/, 'cmds.ts 必须导出 indexCmd');
  assert.match(cmds, /export async function orgCmd/, 'cmds.ts 必须导出 orgCmd');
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

// ── 59/62 章：带值的选项不能变成位置参数 ─────────────────────
//
// 同一个根因复发过两次：`-C /tmp/x` 的值不以 `-` 开头，会被当成第一个位置参数。
//   run → 把 /tmp/x 当 plan 路径 → EISDIR
//   org → 把 `-C` 当 plan 路径   → ENOENT: open '-C'（实测 HEAD 上就有）
// 断言落在**可观察行为**上（stderr 说什么），不是"代码里有没有写 positionalArgs"。
test('cli: org 带 -C 时不能把 -C 当成 plan 路径', () => {
  const r = run(['org', '-C', '/tmp']);
  // 只要不是 "open '-C'" 就说明位置参数解析对了
  assert.ok(!/open '-C'/.test(r.out), `把 -C 当成路径了：${r.out.slice(0, 120)}`);
  assert.match(r.out, /用法：modou org/, '缺 plan 时应报用法，而不是 ENOENT');
});

test('cli: plan 带 -C 且无目标时报用法（不能把 -C 当目标）', () => {
  const r = run(['plan', '-C', '/tmp']);
  assert.match(r.out, /用法：modou plan/);
});
