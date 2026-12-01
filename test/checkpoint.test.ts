// 影子 ref 检查点（12 §5.2）。
//
// 这一组测的核心命题是**不污染用户仓库**（风险 R21）：
//   传统 `git stash` / `git add -A && commit` 会动 HEAD、动暂存区、跑 hook。
//   设计用临时 GIT_INDEX_FILE + commit-tree 绕开这三样。
//
// 以及**幂等**：固定 author/committer/date 后，相同内容必然得到相同 SHA，
// 所以重复 resume 不会产生第二个 commit。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  snapshot, repoFingerprint, listCheckpoints, canSnapshot,
  snapshotRef, SNAPSHOT_EXCLUDES,
} from '../src/checkpoint.ts';

const sh = (cmd: string, cwd: string) => execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', stdio: 'pipe' });

/** 造一个带 .gitignore、排除目录、密钥文件的仓库。 */
function makeRepo(extra: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'ck-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src/a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n.modou/\n');
  // 目录清单写死，不遍历 SNAPSHOT_EXCLUDES——否则把某个目录从常量里删掉时，
  // fixture 也不再创建它，测试就永远过了（已实测踩到这个假绿）。
  for (const dir of ['.run', '.modou', '.codegraph', 'node_modules']) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, 'x.txt'), 'should not be snapshotted\n');
  }
  writeFileSync(join(root, 'server.pem'), 'PRIVATE KEY\n');
  writeFileSync(join(root, '.env'), 'SECRET=1\n');
  for (const [p, c] of Object.entries(extra)) writeFileSync(join(root, p), c);
  sh('git init -q && git add -A && git -c user.email=u@e -c user.name=u commit -qm init', root);
  return root;
}

test('快照: 不移动 HEAD（R21 的第一条）', () => {
  const root = makeRepo();
  try {
    const before = repoFingerprint(root).head;
    snapshot(root, 'r1', 1);
    assert.equal(repoFingerprint(root).head, before, 'HEAD 必须一动不动');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('快照: 不弄脏用户暂存区（R21 的第二条）', () => {
  const root = makeRepo();
  try {
    snapshot(root, 'r1', 1);
    assert.equal(repoFingerprint(root).staged, 0, '暂存区必须空');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('快照: 不留 index.lock（R21 的第三条，也说明没跑 hook）', () => {
  const root = makeRepo();
  try {
    snapshot(root, 'r1', 1);
    assert.equal(existsSync(join(root, '.git/index.lock')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('快照: 48 次后三类副作用仍为零（12 §7.1 的验收口径）', () => {
  const root = makeRepo();
  try {
    const before = repoFingerprint(root);
    for (let i = 1; i <= 48; i++) {
      if (i % 10 === 0) writeFileSync(join(root, 'src/a.ts'), `export const a = ${i};\n`);
      snapshot(root, 'r48', i);
    }
    const after = repoFingerprint(root);
    assert.equal(after.head, before.head, 'HEAD 不该动');
    assert.equal(after.staged, 0, '暂存区不该脏');
    assert.equal(after.hooks.length, 0, '不该留 lock');
    assert.equal(listCheckpoints(root, 'r48').length, 48, '48 个检查点都要在');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('快照: 排除表里的目录不进快照（.run/.modou/.codegraph/node_modules）', () => {
  const root = makeRepo();
  try {
    const r = snapshot(root, 'r1', 1);
    // 从 commit 里列出文件，确认排除目录没进去
    const files = sh(`git ls-tree -r --name-only ${r.commit}`, root).split('\n').filter(Boolean);
    // **清单必须写死在这里，不能遍历 SNAPSHOT_EXCLUDES。**
    // 否则测试跟着实现一起变：把 .run 从常量里删掉，循环就不再检查它，测试永远过——
    // 这是"测试与被测对象共享同一事实来源"的假绿，已实测踩到。
    for (const dir of ['.run', '.modou', '.codegraph', 'node_modules']) {
      assert.ok(!files.some(f => f.startsWith(dir + '/')), `${dir}/ 不该出现在快照里`);
    }
    assert.ok(files.includes('src/a.ts'), '正常源码要进快照');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('快照: 密钥类文件被跳过并记录原因（不阻断执行）', () => {
  const root = makeRepo();
  try {
    const r = snapshot(root, 'r1', 1);
    const skippedPaths = r.skipped.map(s => s.path);
    assert.ok(skippedPaths.includes('server.pem'), '.pem 要跳过');
    assert.ok(skippedPaths.includes('.env'), '.env 要跳过');
    assert.ok(r.skipped.every(s => s.reason === 'secret'), '原因要标出来');
    assert.ok(r.commit, '跳过不等于失败——快照仍要建成');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('快照: 同内容同 seq 复用已有 commit（幂等）', () => {
  const root = makeRepo();
  try {
    const r1 = snapshot(root, 'r1', 1);
    const r2 = snapshot(root, 'r1', 1);
    assert.equal(r1.commit, r2.commit, '相同内容必须得到相同 SHA');
    assert.equal(r2.reused, true, '第二次要标记为复用');
    assert.deepEqual(listCheckpoints(root, 'r1').map(c => c.seq), [1], '不该产生第二个 ref');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('快照: 内容变了就必须产生新 commit（不能错误复用）', () => {
  const root = makeRepo();
  try {
    const r1 = snapshot(root, 'r1', 1);
    writeFileSync(join(root, 'src/a.ts'), 'export const a = 999;\n');
    const r2 = snapshot(root, 'r1', 1);
    assert.notEqual(r1.commit, r2.commit, '内容变了不能复用');
    assert.equal(r2.reused, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('快照: 确定性（相同内容、不同时间两次运行得到同一 SHA）', () => {
  const root = makeRepo();
  try {
    const a = snapshot(root, 'x', 1).commit;
    // 删掉 ref 再重建：如果用了真实时间戳，这里 SHA 会变
    sh(`git update-ref -d ${snapshotRef('x', 1)}`, root);
    const b = snapshot(root, 'x', 1).commit;
    assert.equal(a, b, '固定 author/date 后必须可复现，否则幂等无从谈起');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('快照: 非 git 仓库时 canSnapshot 为 false 且抛 NO_GIT_HEAD', () => {
  const root = mkdtempSync(join(tmpdir(), 'ck-nogit-'));
  try {
    assert.equal(canSnapshot(root), false);
    // code 在 error.code 上，不在 message 里——断言要看属性
    assert.throws(() => snapshot(root, 'r', 1),
      (e: any) => e.code === 'NO_GIT_HEAD', '非 git 仓库要以 NO_GIT_HEAD 拒绝，不能默默建个空快照');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('快照: ref 命名空间是 refs/modou/<run>/<seq>', () => {
  assert.equal(snapshotRef('abc', 7), 'refs/modou/abc/7');
  const root = makeRepo();
  try {
    snapshot(root, 'abc', 7);
    const refs = sh('git for-each-ref --format="%(refname)" refs/modou/', root);
    assert.match(refs, /refs\/modou\/abc\/7/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ── 接线：LongRun 每步成功后必须建检查点 ──────────────────────
// 25 章那类"有库无入口"：模块单测全过，但生产路径根本没调用。

test('接线: longrun 在步骤成功后调用 snapshot', () => {
  const src = readFileSync(new URL('../src/longrun.ts', import.meta.url), 'utf8');
  assert.match(src, /await import\('\.\/checkpoint\.ts'\)/, 'longrun 要真的引用 checkpoint');
  assert.match(src, /snapshot\(this\.root, this\.runId, seq\)/, '要用真实的 root 与 runId 建快照');
  // 必须在成功分支里，不能在失败分支也建（失败状态的回滚点没有意义）
  const okIdx = src.indexOf("return { ok: true, cached: false, code: 0 };");
  const snapIdx = src.indexOf("snapshot(this.root, this.runId, seq)");
  assert.ok(snapIdx > 0 && snapIdx < okIdx, '快照要在"返回成功"之前');
});

test('接线: 快照失败不能拖垮 step，但要记进事件', () => {
  const src = readFileSync(new URL('../src/longrun.ts', import.meta.url), 'utf8');
  assert.match(src, /catch \(e\) \{[\s\S]{0,120}snapshot 失败/, '快照失败要留痕');
  // 不能把 snapshot 的异常抛出去
  assert.ok(!/throw[\s\S]{0,80}snapshot/.test(src), '快照失败不该中断 step');
});
