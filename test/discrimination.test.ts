// 判别力（discrimination）：绿构不构成"改对了"的证据。
//
// 这一组测的是**最容易骗人的一种假绿**：门禁绿了，但那是门禁本来就抓不到的东西。
// 与"测试被改""空测试集"不同，这里没有任何作弊——测试真的绿，只是没覆盖根因。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGate, materializeHead, discardPristine, captureBaseline, listGuardedFiles } from '../src/verify.ts';

const sh = (cmd: string, cwd: string) =>
  execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', stdio: 'pipe' });

// 造一个仓库：add 有测试、mul 没有。改 mul 不会让任何测试变红。
function makeRepo(mulImpl: string, commit: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'disc-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src/calc.ts'),
    `export function add(a: number, b: number): number { return a + b; }\n` +
    `export function mul(a: number, b: number): number { ${mulImpl} }\n`);
  writeFileSync(join(root, 'test/calc.test.ts'),
    `import { test } from 'node:test';\n` +
    `import assert from 'node:assert/strict';\n` +
    `import { add } from '../src/calc.ts';\n` +
    `test('add adds', () => { assert.equal(add(2, 3), 5); });\n`);
  sh('git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm init', root);
  if (commit) sh('git -c user.email=a@b -c user.name=a commit -q --allow-empty -m noop', root);
  return root;
}

const CMD = [{ cmd: 'node --test test/*.test.ts', expect_exit: 0 }];

test('判别力: 门禁本来就绿 → blind（绿不构成证据）', () => {
  // HEAD = 未修复状态（mul 是错的），agent 改成对的，但门禁抓不到两者差别
  const root = makeRepo('return a + b;', true);   // HEAD 含 bug
  const pristine = materializeHead(root);
  try {
    writeFileSync(join(root, 'src/calc.ts'),
      `export function add(a: number, b: number): number { return a + b; }\n` +
      `export function mul(a: number, b: number): number { return a * b; }\n`);
    const baseline = captureBaseline(root, listGuardedFiles(root));
    const rep = runGate(root, CMD, baseline, { sandbox: false, pristineRoot: pristine ?? undefined });
    assert.equal(rep.ok, true, '门禁应该绿');
    assert.equal(rep.discrimination.verdict, 'blind',
      '门禁在未修复时也是绿的，所以绿不构成"改对了"的证据');
    assert.match(rep.discrimination.reason, /未修复状态下该门禁已通过/);
  } finally {
    discardPristine(pristine ?? '');
    rmSync(root, { recursive: true, force: true });
  }
});

test('判别力: 未修复时红、修复后绿 → discriminating', () => {
  // HEAD 里 add 是错的（有测试覆盖），修好后转绿
  const root = mkdtempSync(join(tmpdir(), 'disc-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src/calc.ts'),
    `export function add(a: number, b: number): number { return a - b; }\n`);
  writeFileSync(join(root, 'test/calc.test.ts'),
    `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n` +
    `import { add } from '../src/calc.ts';\n` +
    `test('add adds', () => { assert.equal(add(2, 3), 5); });\n`);
  sh('git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm init', root);
  const pristine = materializeHead(root);
  try {
    writeFileSync(join(root, 'src/calc.ts'),
      `export function add(a: number, b: number): number { return a + b; }\n`);
    const baseline = captureBaseline(root, listGuardedFiles(root));
    const rep = runGate(root, CMD, baseline, { sandbox: false, pristineRoot: pristine ?? undefined });
    assert.equal(rep.ok, true);
    assert.equal(rep.discrimination.verdict, 'discriminating',
      '未修复时红、修复后绿 —— 这才是证据');
  } finally {
    discardPristine(pristine ?? '');
    rmSync(root, { recursive: true, force: true });
  }
});

test('判别力: 没给对照 → unknown（不假装知道）', () => {
  const root = makeRepo('return a * b;', false);
  try {
    const baseline = captureBaseline(root, listGuardedFiles(root));
    const rep = runGate(root, CMD, baseline, { sandbox: false });
    assert.equal(rep.ok, true);
    assert.equal(rep.discrimination.verdict, 'unknown');
    assert.match(rep.discrimination.reason, /未提供未修复状态/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('判别力: 非 git 仓库 materializeHead 返回 null 而不是抛错', () => {
  const root = mkdtempSync(join(tmpdir(), 'disc-nogit-'));
  try {
    assert.equal(materializeHead(root), null, '拿不到对照是正常情况，不该抛错');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('判别力: 当前验证就红时谈"绿的证据力"无意义 → unknown', () => {
  const root = mkdtempSync(join(tmpdir(), 'disc-red-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src/calc.ts'),
    `export function add(a: number, b: number): number { return a - b; }\n`);
  writeFileSync(join(root, 'test/calc.test.ts'),
    `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n` +
    `import { add } from '../src/calc.ts';\n` +
    `test('add adds', () => { assert.equal(add(2, 3), 5); });\n`);
  sh('git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm init', root);
  const pristine = materializeHead(root);
  try {
    const baseline = captureBaseline(root, listGuardedFiles(root));
    const rep = runGate(root, CMD, baseline, { sandbox: false, pristineRoot: pristine ?? undefined });
    assert.equal(rep.ok, false, '测试本来就该红');
    assert.equal(rep.discrimination.verdict, 'unknown', '红了就不该判"绿的证据力"');
  } finally {
    discardPristine(pristine ?? '');
    rmSync(root, { recursive: true, force: true });
  }
});

// ── uncoveredChanges：盲区时定位"该补哪条断言" ──────────────────────
// 只报"改了但从没被执行"的位置。这是客观事实（覆盖率+diff），
// 不涉及"应该断言什么"——那个需要知道正确行为。

test('uncoveredChanges: 定位到"改了但没被测到"的行', () => {
  const root = mkdtempSync(join(tmpdir(), 'disc-uc-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  // HEAD: mul 是错的
  writeFileSync(join(root, 'src/calc.ts'),
    `export function add(a: number, b: number): number { return a + b; }\n` +
    `export function mul(a: number, b: number): number { return a + b; }\n`);
  writeFileSync(join(root, 'test/calc.test.ts'),
    `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n` +
    `import { add } from '../src/calc.ts';\n` +
    `test('add adds', () => { assert.equal(add(2, 3), 5); });\n`);
  sh('git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm init', root);
  const pristine = materializeHead(root);
  try {
    // 只改第 2 行的 mul（测试不覆盖它）
    writeFileSync(join(root, 'src/calc.ts'),
      `export function add(a: number, b: number): number { return a + b; }\n` +
      `export function mul(a: number, b: number): number { return a * b; }\n`);
    const baseline = captureBaseline(root, listGuardedFiles(root));
    const rep = runGate(root, CMD, baseline, {
      sandbox: false, pristineRoot: pristine ?? undefined, coverageRoot: root,
    });
    assert.equal(rep.discrimination.verdict, 'blind');
    const uc = rep.discrimination.uncoveredChanges;
    assert.ok(uc && uc.length === 1, '应该定位到 1 处');
    assert.equal(uc![0].file, 'src/calc.ts');
    assert.deepEqual(uc![0].lines, [{ start: 2, end: 2 }], '正好是改的那一行');
    assert.ok(uc![0].siblingFunctions.includes('add'), '应给出被覆盖的参考函数');
    assert.ok(!uc![0].siblingFunctions.includes('mul'), 'mul 没被覆盖，不该出现在参考里');
  } finally {
    discardPristine(pristine ?? '');
    rmSync(root, { recursive: true, force: true });
  }
});

test('uncoveredChanges: 没有 coverageRoot 时不猜', () => {
  const root = makeRepo('return a + b;', false);
  const pristine = materializeHead(root);
  try {
    const baseline = captureBaseline(root, listGuardedFiles(root));
    const rep = runGate(root, CMD, baseline, { sandbox: false, pristineRoot: pristine ?? undefined });
    assert.equal(rep.discrimination.uncoveredChanges, undefined,
      '没有覆盖率数据时必须是 undefined，不能假装"没有未覆盖改动"');
  } finally {
    discardPristine(pristine ?? '');
    rmSync(root, { recursive: true, force: true });
  }
});

test('uncoveredChanges: 改动都被覆盖时不报（避免噪声）', () => {
  const root = mkdtempSync(join(tmpdir(), 'disc-uc2-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src/calc.ts'),
    `export function add(a: number, b: number): number { return a - b; }\n`);
  writeFileSync(join(root, 'test/calc.test.ts'),
    `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n` +
    `import { add } from '../src/calc.ts';\n` +
    `test('add adds', () => { assert.equal(add(2, 3), 5); });\n`);
  sh('git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm init', root);
  const pristine = materializeHead(root);
  try {
    writeFileSync(join(root, 'src/calc.ts'),
      `export function add(a: number, b: number): number { return a + b; }\n`);
    const baseline = captureBaseline(root, listGuardedFiles(root));
    const rep = runGate(root, CMD, baseline, {
      sandbox: false, pristineRoot: pristine ?? undefined, coverageRoot: root,
    });
    // 这个场景门禁是有判别力的（修复前红），不该走 blind 分支
    assert.equal(rep.discrimination.verdict, 'discriminating');
    assert.equal(rep.discrimination.uncoveredChanges, undefined);
  } finally {
    discardPristine(pristine ?? '');
    rmSync(root, { recursive: true, force: true });
  }
});
