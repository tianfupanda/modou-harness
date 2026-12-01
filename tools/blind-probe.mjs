// 盲区探测：三种场景，验证 discrimination 判定是否正确
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const { runGate, captureBaseline, listGuardedFiles, materializeHead, discardPristine } =
  await import('/home/xiongyan/Projects/open-source/modou/src/verify.ts');

const TEST_ONLY_ADD = `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/calc.ts';\ntest('add', () => { assert.equal(add(2,3),5); });\n`;
const src = (addImpl, mulImpl) =>
  `export function add(a: number, b: number): number { ${addImpl} }\nexport function mul(a: number, b: number): number { ${mulImpl} }\n`;

// head = 未修复状态；fixed = agent 声称修好之后的代码；expect 是预期 verdict
const cases = [
  { name: '盲区: mul 被改坏但无测试覆盖', head: src('return a + b;', 'return a + b;'), fixed: src('return a + b;', 'return a * b;'), expect: 'blind', badLine: 2 },
  { name: '有判别力: add 被改坏且有测试',  head: src('return a - b;', 'return a * b;'), fixed: src('return a + b;', 'return a * b;'), expect: 'discriminating' },
  { name: '没修好: 门禁仍红',              head: src('return a - b;', 'return a * b;'), fixed: src('return a - b;', 'return a * b;'), expect: 'unknown' },
];

const out = [];
for (const c of cases) {
  const root = mkdtempSync(join(tmpdir(), 'probe-'));
  mkdirSync(join(root, 'src')); mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src/calc.ts'), c.head);
  writeFileSync(join(root, 'test/calc.test.ts'), TEST_ONLY_ADD);
  execFileSync('bash', ['-c', 'git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm init'], { cwd: root });

  const p = materializeHead(root);
  writeFileSync(join(root, 'src/calc.ts'), c.fixed);
  const b = captureBaseline(root, listGuardedFiles(root));
  const rep = runGate(root, [{ cmd: 'node --test test/*.test.ts', expect_exit: 0 }], b, {
    sandbox: false, pristineRoot: p ?? undefined, coverageRoot: c.expect === 'blind' ? root : undefined,
  });
  const uc = rep.discrimination.uncoveredChanges;
  // blind 场景必须同时给出"哪一行改了但没被测到"：
  // 只报 blind 而不给位置，用户仍然不知道下一步做什么。
  const locOk = c.expect !== 'blind' ? true
    : (Array.isArray(uc) && uc.length > 0 && uc.some(u => u.lines.some(l => l.start <= c.badLine && c.badLine <= l.end)));
  const ok = rep.discrimination.verdict === c.expect && locOk;
  out.push({
    case: c.name, expect: c.expect, actual: rep.discrimination.verdict, gate_ok: rep.ok, pass: ok,
    reason: rep.discrimination.reason,
    located: uc ? uc.map(u => `${u.file}:${u.lines.map(l => l.start === l.end ? 'L' + l.start : 'L' + l.start + '-' + l.end).join(',')}`) : null,
    locate_ok: locOk,
  });
  discardPristine(p ?? '');
  rmSync(root, { recursive: true, force: true });
  process.stderr.write(`${ok ? '✓' : '✗'} ${c.name} → ${rep.discrimination.verdict}（预期 ${c.expect}）`
    + (c.expect === 'blind' ? ` 定位=${locOk ? '对' : '错'}${uc ? ' ' + uc.map(u => u.file).join(',') : ' (无)'}` : '') + '\n');
}
const passed = out.filter(r => r.pass).length;
console.log(JSON.stringify({ schema: 'modou/blind-probe/v1', created_at: new Date().toISOString(), passed, total: out.length, results: out }, null, 2));
