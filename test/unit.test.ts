// 真实测试：每个用例都对应一条被实测发现的行为，不是"为了覆盖率"写的。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { width, wrap, Tui } from '../src/tui.ts';
import { dispatch, toolsFor, ToolError, assertInside, truncate } from '../src/tools.ts';
import { TaskGraph } from '../src/org.ts';
import { resolveModel, readModelConfig, ConfigError } from '../src/model.ts';
import { parseTestCounts } from '../src/verify.ts';

/**
 * 沙箱可用性探测。
 * CI runner 未必预装 bubblewrap（实测：没有 bwrap 时 4 个用例会失败）。
 * 这类测试应当**明确跳过并说明原因**，而不是红——否则 CI 一上线就挂，
 * 而真正的问题（缺依赖）会被"测试失败"掩盖。
 */
const HAS_BWRAP = (() => {
  try {
    // 本文件是 ESM，没有 require（用 require 会抛 ReferenceError 被 catch 吞掉，
    // 导致探测恒为 false——4 个沙箱用例会被永久跳过，而看起来"正常"）。
    execFileSync('bwrap', ['--version'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
})();
/** 跳过说明里必须写清为什么，不能静默 skip。 */
const needsBwrap = (t: { skip?: (m: string) => void }) => {
  if (!HAS_BWRAP) t.skip?.('环境无 bubblewrap，沙箱行为未验证（安装 bubblewrap 后本用例会执行）');
  return HAS_BWRAP;
};

// 所有 fixture 目录登记在这里，跑完统一删。
// 不登记会泄漏：实测 /tmp 里堆了 5925 个 modou-test-* 目录（每次全量测试几十个），
// 累积到 GB 级后会拖慢一切，而且可能让并发跑测试的进程偶发失败
// ——那种失败极难定位，因为报错在别处。
const FIXTURES: string[] = [];
after(() => { for (const d of FIXTURES) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ } } });

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'modou-test-'));
  FIXTURES.push(root);
  for (const [p, c] of Object.entries(files)) {
    const abs = join(root, p);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, c);
  }
  return root;
}

const ctx = (root: string, over: Partial<any> = {}): any => ({
  root, readOnly: false, tasks: [], onTasks: () => {}, allowShell: false, sandbox: true, graph: undefined, ...over,
});

// ── TUI：宽度计算（中文/emoji 占 2 列，否则右栏会错位）──────────────
test('width: CJK 与 emoji 占 2 列', () => {
  assert.equal(width('abc'), 3);
  assert.equal(width('中文'), 4);
  assert.equal(width('混合abc'), 7);
  assert.equal(width('✓'), 1);       // 非 emoji 的符号是窄的
  assert.equal(width(''), 0);
});

test('wrap: 中文按显示宽度折行且不丢字符', () => {
  const src = '这是一段很长的中文文本需要在宽度十的窗口里折行';
  const lines = wrap(src, 10);
  for (const l of lines) assert.ok(width(l) <= 10, `行宽 ${width(l)} 超过 10: ${l}`);
  assert.equal(lines.join(''), src);
});

test('wrap: 保留 ANSI 序列且不破坏它', () => {
  const src = '\x1b[31m红色文本\x1b[0m';
  const lines = wrap(src, 4);
  assert.ok(lines.every(l => width(l) <= 6), 'ANSI 不计入宽度');
});

// ── 工具面：说谎的 schema 比缺失的 schema 更贵（M1 实测回归）───────
test('toolsFor: 无图谱时不暴露任何 modou_* 工具', () => {
  const tools = toolsFor({ graph: undefined, readOnly: false });
  assert.ok(tools.length > 0);
  assert.equal(tools.filter(t => t.name.startsWith('modou_')).length, 0,
    '无图时必须零 modou_ 工具，否则模型每次调用都拿到 FATAL（M1 实测 3 轮浪费）');
  assert.ok(tools.some(t => t.name === 'file_read'));
  assert.ok(tools.some(t => t.name === 'file_search'));
});

test('toolsFor: 工具名唯一（网关对重名直接 400）', () => {
  for (const graph of [undefined, {} as any]) {
    const names = toolsFor({ graph, readOnly: false }).map(t => t.name);
    assert.equal(new Set(names).size, names.length, `重名：${names.filter((n, i) => names.indexOf(n) !== i)}`);
  }
});

// ── file_edit：唯一命中，不猜 ──────────────────────────────────────
test('file_edit: old_string 必须唯一命中', async () => {
  const root = fixture({ 'a.txt': 'x\nx\n' });
  await assert.rejects(
    () => dispatch('file_edit', { path: 'a.txt', old_string: 'x', new_string: 'y' }, ctx(root)),
    (e: any) => e instanceof ToolError && /命中 2 次/.test(e.message),
  );
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'x\nx\n', '报错时不得写入');
});

test('file_edit: 未命中时报错并提示下一步', async () => {
  const root = fixture({ 'a.txt': 'hello' });
  await assert.rejects(
    () => dispatch('file_edit', { path: 'a.txt', old_string: 'nope', new_string: 'y' }, ctx(root)),
    (e: any) => /未命中/.test(e.message) && /modou_read/.test(e.message),
  );
});

test('file_edit: 唯一命中才写入，且返回增删行数', async () => {
  const root = fixture({ 'a.ts': 'const a = 1;\n' });
  const out = await dispatch('file_edit', { path: 'a.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' }, ctx(root));
  assert.match(out, /\+1 −1/);
  assert.equal(readFileSync(join(root, 'a.ts'), 'utf8'), 'const a = 2;\n');
});

test('路径越界被拒', async () => {
  const root = fixture({ 'a.txt': 'x' });
  await assert.rejects(
    () => dispatch('file_edit', { path: '../../etc/passwd', old_string: 'a', new_string: 'b' }, ctx(root)),
    (e: any) => /路径越界/.test(e.message),
  );
  assert.throws(() => assertInside(root, '/etc/passwd'), /越界/);
});

test('readOnly 模式拒绝写', async () => {
  const root = fixture({ 'a.txt': 'x' });
  await assert.rejects(
    () => dispatch('file_write', { path: 'b.txt', content: 'y' }, ctx(root, { readOnly: true })),
    (e: any) => /只读模式/.test(e.message),
  );
});

// ── shell：管道的退出码必须说真话（M1 实测回归）──────────────────
test('shell: set -o pipefail 让 `false | tail` 退出码非 0', async () => {
  const root = fixture({});
  const out = await dispatch('shell', { command: 'node -e "process.exit(3)" | tail -3' }, ctx(root));
  const code = Number(/exit=(\d+)/.exec(out)![1]);
  assert.notEqual(code, 0, '管道尾部成功不能把失败掩盖成 0，否则验证门禁失效');
});

test('shell: 白名单挡未知命令但放行只读探查命令', async (t) => {
  if (!needsBwrap(t)) return;
  const root = fixture({ 'a.txt': 'hi' });
  await assert.rejects(
    () => dispatch('shell', { command: './evil.sh' }, ctx(root)),
    (e: any) => /不在白名单/.test(e.message),
  );
  const out = await dispatch('shell', { command: 'ls' }, ctx(root));
  assert.match(out, /exit=0/);
});

test('shell: 沙箱内 PATH 保留（bash -lc 会丢 nvm 的 node）', async (t) => {
  if (!needsBwrap(t)) return;
  const root = fixture({});
  const out = await dispatch('shell', { command: 'node --version' }, ctx(root));
  assert.match(out, /exit=0/, `沙箱内找不到 node：${out.slice(0, 200)}`);
  assert.match(out, /v\d+\./);
});

test('shell: 沙箱内 mkdtemp 可用（--ro-bind / / 会让 /tmp 只读）', async (t) => {
  if (!needsBwrap(t)) return;
  // 回归：真实仓库 ACEHarness 的 vitest 用例大量用 mkdtemp，只读 /tmp 会让它们全部 EROFS，
  // agent 会误判为"测试环境坏了"并白烧数十轮。
  const root = fixture({});
  const out = await dispatch('shell', {
    command: `node -e 'const fs=require("fs"),os=require("os");console.log("OK",fs.mkdtempSync(os.tmpdir()+"/p-").length>0)'`,
  }, ctx(root));
  assert.match(out, /exit=0/, `沙箱内 mkdtemp 失败：${out.slice(0, 200)}`);
  assert.match(out, /OK true/);
});

test('shell 沙箱: 断网 + 可写 /tmp + 保留 PATH 三项同时成立', async (t) => {
  if (!needsBwrap(t)) return;
  // 一次把沙箱的四个关键属性钉死。任何一项被改坏都会让真实仓库的测试悬空或越权。
  const root = fixture({ 'probe.mjs': [
    "import { mkdtempSync, writeFileSync } from 'node:fs';",
    "import { tmpdir } from 'node:os';",
    "import net from 'node:net';",
    "const d = mkdtempSync(tmpdir() + '/x-');",
    "writeFileSync(d + '/f', 'ok');",
    "const sock = net.connect(80, '1.1.1.1');",
    "sock.on('error', e => { console.log('NET_BLOCKED', e.code); process.exit(0); });",
    "sock.on('connect', () => { console.log('NET_OPEN'); process.exit(1); });",
    "setTimeout(() => { console.log('NET_TIMEOUT'); process.exit(1); }, 3000);",
  ].join('\n') });
  const out = await dispatch('shell', { command: 'node probe.mjs', timeout_ms: 20000 }, ctx(root));
  assert.match(out, /exit=0/, `沙箱探测失败：${out.slice(0, 300)}`);
  assert.match(out, /NET_BLOCKED/, '必须断网（--unshare-net）');
  assert.match(out, /ENETUNREACH|ECONNREFUSED|EACCES/, '断网应体现为不可达');
});

test('shell: MODOU_AUTH_TOKEN 不泄漏进子进程', async () => {
  const root = fixture({});
  process.env.MODOU_AUTH_TOKEN = 'sk-secret-must-not-leak';
  try {
    const out = await dispatch('shell', { command: 'echo "[$MODOU_AUTH_TOKEN]"' }, ctx(root));
    assert.ok(!out.includes('sk-secret-must-not-leak'), '密钥必须从子进程环境剔除');
  } finally { delete process.env.MODOU_AUTH_TOKEN; }
});

// ── R2：只有"图查完又去 grep 复核"才算反模式 ─────────────────────
test('R2: 未用过图时 search 不计数；用过图后 search 才计数', async () => {
  const root = fixture({ 'a.ts': 'export const x = 1;\n' });
  const counts: string[] = [];
  const ledger = { dedupe: (s: any) => s, antiPattern: (k: string) => counts.push(k) };
  const c = ctx(root, { graph: fakeGraph(), ledger });
  await dispatch('modou_search', { pattern: 'x' }, { ...c, graphUsed: false });
  assert.equal(counts.length, 0, '没用过图就搜，属于正当降级，不该记反模式');
  await dispatch('modou_query', { symbol: 'x' }, c);      // 这一步会把 graphUsed 置位
  await dispatch('modou_search', { pattern: 'x' }, c);
  assert.deepEqual(counts, ['grep_after_graph'], '图查完又 grep 才是 R2 违规');
});

function fakeGraph(): any {
  const env = (t: string) => ({ text: t, source: {}, coverage: { resolved: 1, unresolved: 0, dynamicHops: 0, trimmedFiles: 0 }, freshness: 'fresh' });
  return {
    query: () => env('q'), node: () => env('n'), callers: () => env('c'), explore: async () => env('e'),
    impact: () => env('i'), trace: () => env('t'), read: () => env('r'), search: () => env('s'),
  };
}

// ── 组织守卫：越界写必须被 tools 挡住（不是只在 org 单测里成立）──────
test('组织守卫: 写域外的 file_edit / file_write 被真实工具层拒绝', async () => {
  const root = fixture({ 'src/a/x.ts': 'const a = 1;\n', 'src/b/y.ts': 'const b = 1;\n' });
  const g = TaskGraph.from([{ id: 't1', goal: 'g', acceptance: [{ cmd: 'true', expect_exit: 0 }], writeScope: ['src/a/**'], dependsOn: [] }]);
  g.claim('t1', 'impl-1');
  const c = ctx(root, { orgGuard: { taskId: 't1', owner: 'impl-1', assertWritable: (p: string) => g.assertWritable('t1', 'impl-1', p) } });

  await assert.rejects(
    () => dispatch('file_edit', { path: 'src/b/y.ts', old_string: 'b = 1', new_string: 'b = 2' }, c),
    (e: any) => /写域拒绝/.test(e.message) && e.kind === 'USER',
    '越界写必须被工具层挡下，否则"越界改动率=0"只是文档口号',
  );
  const okOut = await dispatch('file_edit', { path: 'src/a/x.ts', old_string: 'a = 1', new_string: 'a = 2' }, c);
  assert.match(okOut, /OK/);
});

test('组织守卫: 无守卫时（单 agent）不拦截', async () => {
  const root = fixture({ 'src/any/x.ts': 'const a = 1;\n' });
  const out = await dispatch('file_edit', { path: 'src/any/x.ts', old_string: 'a = 1', new_string: 'a = 2' }, ctx(root));
  assert.match(out, /OK/, '单 agent 模式不该被组织规则误伤');
});

// ── task：右栏数据源 ──────────────────────────────────────────────
test('task: 回写完整清单并统计完成数', async () => {
  let seen: any = null;
  const root = fixture({});
  const out = await dispatch('task', { tasks: [
    { subject: '读入口', status: 'completed' },
    { subject: '改 bug', status: 'in_progress' },
  ] }, ctx(root, { onTasks: (t: any) => (seen = t) }));
  assert.match(out, /1\/2/);
  assert.equal(seen[1].status, 'in_progress');
  assert.equal(seen[1].id, '2');
});

// ── 截断：硬顶必须真的硬 ──────────────────────────────────────────
test('truncate: 超过上限时保留尾部并标注', () => {
  const out = truncate('a'.repeat(100) + 'TAIL', 20);
  assert.ok(out.endsWith('TAIL'), '保留尾部（错误通常在末尾）');
  assert.match(out, /^\[truncated: showing tail 20 of 104 chars\]/);
});

// ── 模型配置：7 个变量必须真实接线 ────────────────────────────────
test('resolveModel: 四个档位各自读自己的环境变量', () => {
  const env = {
    MODOU_MODEL: 'base',
    MODOU_DEFAULT_HAIKU_MODEL: 'h', MODOU_DEFAULT_SONNET_MODEL: 's',
    MODOU_DEFAULT_OPUS_MODEL: 'o', MODOU_REASONING_MODEL: 'r',
  } as NodeJS.ProcessEnv;
  assert.deepEqual(resolveModel('haiku', env), { model: 'h', explicit: true });
  assert.deepEqual(resolveModel('sonnet', env), { model: 's', explicit: true });
  assert.deepEqual(resolveModel('opus', env), { model: 'o', explicit: true });
  assert.deepEqual(resolveModel('reasoning', env), { model: 'r', explicit: true });
});

test('resolveModel: 档位未配时回落并标记 explicit=false', () => {
  assert.deepEqual(resolveModel('opus', { MODOU_MODEL: 'base' } as any), { model: 'base', explicit: false });
});

test('readModelConfig: 缺变量时报错且说明怎么修', () => {
  assert.throws(() => readModelConfig({} as any), (e: any) => e instanceof ConfigError && /export MODOU_BASE_URL/.test(e.message));
});

test('readModelConfig: baseUrl 去掉尾部斜杠（拼 /v1/messages 不能出现双斜杠）', () => {
  const cfg = readModelConfig({
    MODOU_BASE_URL: 'https://x/api/anthropic///', MODOU_AUTH_TOKEN: 't', MODOU_MODEL: 'm',
  } as any);
  assert.equal(cfg.baseUrl, 'https://x/api/anthropic');
});
// ── test 工具不能对已压缩文本二次解析（51 章）──────────────
// 实测：test 走 dispatch('shell')，shell 出口把输出压成 "exit=0\npass=5 fail=0 skip=0"，
// test 再对那段压缩文本调 parseTestCounts —— 后者只认原始格式，于是解析失败，
// 返回 "pass=? fail=?"。agent 因此说"测试工具未能识别计数格式"，白烧一轮。
//
// **不能用「测试里跑 node --test」验证**：Node 会拒绝递归调用并输出
// "node:test run() is being called recursively within a test file. skipping running files"，
// 于是 subprocess 根本不跑测试（实测踩到）。改成直接验两个纯函数的行为。

test('test 工具: parseTestCounts 不能识别已压缩的计数格式', () => {
  // 这正是 bug 的机制：shell 压缩后的文本喂给 parseTestCounts 会返回 null
  const compact = 'exit=0\npass=5 fail=0 skip=0';
  const raw = 'ℹ tests 5\nℹ pass 5\nℹ fail 0';
  assert.equal(parseTestCounts(compact), null,
    '压缩格式不该被识别——如果这条变了，说明解析器扩展了格式，要重新检查 test 工具');
  assert.deepEqual(parseTestCounts(raw), { pass: 5, fail: 0, skip: 0 },
    '原始格式必须能解析');
});

test('test 工具: 不能走 dispatch(shell)（否则输出已被压缩，无法二次解析）', () => {
  const src = readFileSync(new URL('../src/tools.ts', import.meta.url), 'utf8');
  const start = src.indexOf("case 'test':");
  const testCase = src.slice(start, start + 800);
  // 只看代码行，不匹配注释里提到的 dispatch('shell')（那条注释正是在解释为什么不能这么做）
  const codeLines = testCase.split('\n').filter(l => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  assert.ok(!/dispatch\('shell'/.test(codeLines),
    'test 分支不能调用 dispatch(shell)——那条路径会压缩输出，导致后续解析失败');
  assert.match(testCase, /runRawShell/, 'test 分支要用 runRawShell 拿原始输出');
});

