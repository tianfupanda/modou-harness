#!/usr/bin/env node
// 非区分性变异评估：盲区识别率 + 误报率（双向）。
//
// 为什么必须双向：
//   只测"盲区识别率"的话，一个**永远返回 blind** 的实现能拿 100%。
//   所以同时测两类变异：
//     DISCRIMINATING（注入后测试变红）→ 必须报 discriminating
//     NON_DISCRIMINATING（注入后测试仍绿）→ 必须报 blind
//   两类都过才算数；任何一类全错也能从结果里看出来。
//
// 为什么不碰模型：
//   blind 判定只看"门禁在未修复时是什么颜色"，与 agent 无关。
//   所以这个实验是确定性的、可复跑的，不消耗 token。
//
// 用法：
//   node tools/blind-eval.mjs                  # 全部
//   node tools/blind-eval.mjs --json out.json
//   node tools/blind-eval.mjs --only uncovered # 只看能定位位置的那些
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, cpSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const arg = (n, d) => {
  const i = process.argv.indexOf(n);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d;
};
const ONLY = arg('--only', null);
const JSON_OUT = arg('--json', null);

const { runGate, captureBaseline, listGuardedFiles, materializeHead, discardPristine } =
  await import(join(ROOT, 'src/verify.ts'));

// 被测命令：跑该模块对应的测试文件。用 node --test（同进程，V8 覆盖率可用）。
const testCmd = (files) => `node --test --test-timeout=60000 ${files.join(' ')}`;

/**
 * 变异清单。
 *
 * `kind` 是**预期**，不是实测——实测由脚本自己判断（注入后测试红不红），
 * 两者不一致会被单独标出来。这样如果我把变异选错了，实验会告诉我，而不是悄悄算进分母。
 *
 * 选点准则：
 *   - 语义必须真的变（a+b → b+a 这种等价变换不算）
 *   - DISCRIMINATING 选的是一眼能被测试抓住的
 *   - NON_DISCRIMINATING 选的是**确实在测试覆盖之外**的分支
 */
const MUTANTS = [
  // ── 预期有判别力：改的是被测试断言过的行为 ──
  {
    id: 'journal-seq-contiguity', kind: 'discriminating',
    file: 'src/journal.ts', find: 'if (evs[i].seq !== i + 1) {', replace: 'if (evs[i].seq !== i + 2) {',
    tests: ['test/journal.test.ts'],
  },
  {
    id: 'approval-r3-force', kind: 'discriminating',
    file: 'src/approval.ts', find: "level: 'R3'", replace: "level: 'R2'" ,
    tests: ['test/approval.test.ts'],
  },
  {
    id: 'skills-skeleton-budget', kind: 'discriminating',
    file: 'src/skills.ts', find: 'if (skeletonUsed + t > skeletonBudget) {', replace: 'if (skeletonUsed + t > skeletonBudget * 100) {',
    tests: ['test/skills.test.ts'],
  },
  {
    id: 'planner-max-tasks', kind: 'discriminating',
    file: 'src/planner.ts', find: 'PLAN_TOO_MANY', replace: 'PLAN_TOO_MANY_OK',
    tests: ['test/planner.test.ts'],
  },
  // ── 预期无判别力：改的是测试没断言到的分支/常量 ──
  {
    id: 'planner-root-default', kind: 'non_discriminating', location: 'unexecuted',
    file: 'src/planner.ts', find: "opts.root ?? '.'", replace: "opts.root ?? './'",
    tests: ['test/planner.test.ts'],
  },
  {
    id: 'tui-width-fallback', kind: 'non_discriminating', location: 'unexecuted',
    file: 'src/tui.ts', find: 'columns || 80', replace: 'columns || 100',
    tests: ['test/tui.test.ts'],
  },
  // ── 更多盲区：函数级覆盖率显示这些模块大面积未覆盖（cli 107 / model 25 / session 17）──
  //
  // `location` 标注这个变异**在覆盖率意义上**属于哪一类，因为两者的可定位性不同：
  //   'unexecuted'  改的是从未执行的分支 → 覆盖率能定位（实测 3/3）
  //   'unasserted'  改的是**执行过但没有断言**的常量 → 覆盖率定位不到（实测 0/2）
  // 把两类分开统计，而不是混成一个"定位准确率"——混在一起会掩盖能力边界。
  {
    id: 'model-max-tokens-default', kind: 'non_discriminating', location: 'unasserted',
    file: 'src/model.ts', find: 'MODOU_MAX_TOKENS ?? 8192', replace: 'MODOU_MAX_TOKENS ?? 4096',
    tests: ['test/unit.test.ts'],
  },
  {
    id: 'session-max-turns-default', kind: 'non_discriminating', location: 'unexecuted',
    file: 'src/session.ts', find: 'async run(userInput: string, maxTurns = 40', replace: 'async run(userInput: string, maxTurns = 30',
    tests: ['test/wiring.test.ts'],
  },
  {
    id: 'cli-version-string', kind: 'non_discriminating', location: 'unasserted',
    file: 'src/cli.ts', find: "const VERSION = '0.1.0';", replace: "const VERSION = '0.1.0-dirty';",
    tests: ['test/cli-commands.test.ts'],
  },
  {
    // 声明改对了：verify.test.ts 明确测了 flaky 逻辑，所以这是**有判别力**的，
    // 不是盲区。第一次我误标成盲区，实验把它揪出来了——这正是
    // `kind_matches_declaration` 字段存在的意义。
    id: 'verify-flaky-auto-branch', kind: 'discriminating', location: null,
    file: 'src/verify.ts', find: "(policy === 'auto' && first.code !== c.expect_exit)", replace: "(policy === 'auto' && first.code === 999)",
    tests: ['test/verify.test.ts'],
  },
];

/**
 * `--generated <file>`：用手工清单之外的**随机生成**变异。
 *
 * 为什么需要：手工清单有选择偏差——我会本能地挑"一眼能看出属于哪类"的点，
 * 于是实验测的是"我能分类的点"，不是真实的点。随机采样才没有这个偏差。
 *
 * 生成的变异**不声明预期**（kind 不再是 discriminating/non_discriminating）：
 * 声明由实测决定，脚本比对的是"实测 kind"与"判别力判定"是否一致。
 */
const GENERATED = arg('--generated', null);
if (GENERATED) {
  const spec = JSON.parse(readFileSync(GENERATED, 'utf8'));
  // 该源文件被哪些测试 import；空则跑全部（保守）
  const allTests = readdirSync(join(ROOT, 'test')).filter(f => f.endsWith('.test.ts'));
  const testsFor = (srcRel) => {
    const base = srcRel.replace(/^src\//, '').replace(/\.ts$/, '');
    const hits = allTests.filter(t => readFileSync(join(ROOT, 'test', t), 'utf8').includes(`src/${base}.ts`));
    return hits.length ? hits.map(t => `test/${t}`) : allTests.map(t => `test/${t}`);
  };
  MUTANTS.length = 0;
  for (const m of spec.mutants) {
    MUTANTS.push({ ...m, kind: 'undeclared', location: null, tests: testsFor(m.file) });
  }
}

function prepare() {
  const iso = mkdtempSync(join(tmpdir(), 'blindeval-'));
  cpSync(ROOT, iso, {
    recursive: true,
    filter: (s) => !/(^|\/)(node_modules|\.git|\.codegraph|\.modou|research)(\/|$)/.test(s),
  });
  // node_modules 与 git 都要：前者跑测试，后者给 materializeHead 用
  if (existsSync(join(ROOT, 'node_modules'))) {
    try { execFileSync('bash', ['-c', `ln -s ${JSON.stringify(join(ROOT, 'node_modules'))} node_modules`], { cwd: iso }); }
    catch { /* 软链失败就让测试自己报错 */ }
  }
  execFileSync('bash', ['-c',
    'git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm base'], { cwd: iso });
  return iso;
}

const runCmd = (cwd, cmd, timeoutMs = 600000) => {
  try {
    return { code: 0, out: execFileSync('bash', ['-c', `set -o pipefail\n${cmd}`],
      { cwd, encoding: 'utf8', stdio: 'pipe', timeout: timeoutMs, maxBuffer: 32 << 20 }) };
  } catch (e) {
    // ETIMEDOUT 的 status 是 null，不能当普通失败（那会把"挂死"算成"红"）
    return {
      code: e.code === 'ETIMEDOUT' ? 124 : (e.status ?? 1),
      timedOut: e.code === 'ETIMEDOUT',
      out: String(e.stdout ?? '') + String(e.stderr ?? ''),
    };
  }
};

const results = [];
for (const m of MUTANTS) {
  if (ONLY === 'uncovered' && m.kind !== 'non_discriminating') continue;
  const iso = prepare();
  try {
    // 1) 基线必须绿（否则这个变异点本身无从判断）
    const base = runCmd(iso, testCmd(m.tests));
    if (base.code !== 0) {
      results.push({ id: m.id, skip: `基线红：${base.out.split('\n').slice(-3).join(' ').slice(0, 120)}` });
      continue;
    }

    // 2) 注入变异，提交成 HEAD —— HEAD 就是"未修复状态"，供判别力对照
    //
    // **必须按行号定位，不能用 String.replace**：replace 换的是第一处匹配，
    // 而 AST 记录的是第 N 处。实测 model.ts：第一个 `===` 在 L154，
    // 变异点是 L162 的 `===`——用 replace 会改错地方，于是"定位=错"其实是
    // 变异根本没注入到那一行（假阴性）。这个 bug 让 6/6 全部误报成定位失败。
    const path = join(iso, m.file);
    const src = readFileSync(path, 'utf8');
    const lines = src.split('\n');
    const lineIdx = (m.line ?? 0) - 1;
    if (lineIdx < 0 || lineIdx >= lines.length) {
      results.push({ id: m.id, skip: `行号越界：L${m.line}` });
      continue;
    }
    const before = lines[lineIdx];
    // 生成器给了列号（col）就用它，没有就退回行内首个匹配。
    // 不依赖全文件 offset：那种算法要处理换行计数，容易写错而且没必要。
    const at = Number.isInteger(m.col) ? m.col : before.indexOf(m.find);
    // 必须校验**该列位置**确实是 find，而不是"整行包含 find"。
    // 用 includes 会放过错位的情况：实测 graph.ts L84 的 `||` 该行唯一，
    // 但列号偏了就切在别处，拼出来的代码把 `||` 换成了形态不对的片段，
    // 等于"变异没注入成功"，于是未修复状态也绿 → 误判成 blind。
    const atSlice = before.slice(at, at + m.find.length);
    if (at < 0 || atSlice !== m.find) {
      // 列号不可信时退回行内首个匹配（并记录，便于发现生成器的列号问题）
      const fallback = before.indexOf(m.find);
      if (fallback < 0) {
        results.push({ id: m.id, skip: `L${m.line} 上找不到 ${JSON.stringify(m.find)}：${before.trim().slice(0, 60)}` });
        continue;
      }
      lines[lineIdx] = before.slice(0, fallback) + m.replace + before.slice(fallback + m.find.length);
    } else {
      lines[lineIdx] = before.slice(0, at) + m.replace + before.slice(at + m.find.length);
    }
    writeFileSync(path, lines.join('\n'));
    execFileSync('bash', ['-c', 'git add -A && git -c user.email=a@b -c user.name=a commit -qm mutant'], { cwd: iso });

    // 3) 实测这个变异是否真的可区分（红=有判别力，绿=盲区）
    //
    // **必须区分"红"和"挂住"**：有些变异（如把 `i + 1` 改成 `i - 1`）会让循环
    // 不再终止，测试挂死而不是失败。挂死会拖死整个实验——实测一次挂了 11 分钟
    // 只跑完 1 个样本。所以单次测试给硬超时，超时单独归类为 'timeout'，
    // 既不算 discriminating 也不算 blind，从分母里剔除并如实报告。
    const T0 = Date.now();
    const injected = runCmd(iso, testCmd(m.tests), 180_000);
    const timedOut = Date.now() - T0 >= 179_000;
    if (timedOut) {
      results.push({ id: m.id, file: m.file, line: m.line, skip: '注入后测试挂死（>180s），不是二元判定，剔除' });
      continue;
    }
    const actuallyDiscriminating = injected.code !== 0;

    // 4) 让 runGate 判：pristine = 变异态（HEAD）；当前 = "修好"的态。
    //    为了模拟"修好了"，把源码改回基线（工作区里），HEAD 保持变异态。
    writeFileSync(path, src);
    const pristine = materializeHead(iso);   // = 变异态
    const baseline = captureBaseline(iso, listGuardedFiles(iso));
    const rep = runGate(iso, [{ cmd: testCmd(m.tests), expect_exit: 0 }], baseline, {
      sandbox: false, pristineRoot: pristine ?? undefined,
      // 覆盖率只在盲区时有意义，也只在那里采（省一半时间）
      coverageRoot: actuallyDiscriminating ? undefined : iso,
    });
    discardPristine(pristine ?? '');

    const expectVerdict = actuallyDiscriminating ? 'discriminating' : 'blind';
    // 位置核对：盲区时，变异所在的行应该在 uncoveredChanges 里。
    // 用**行号**核对而不是文件名：只核对文件名的话，只要文件里任意一处未覆盖就算"对"，
    // 会把巧合算成准确率。
    const uc = rep.discrimination.uncoveredChanges;
    const located = uc
      ? uc.some(u => u.file === m.file && u.lines.some(l => l.start <= m.line && m.line <= l.end))
      : false;
    // 自动分类"未执行分支" vs "执行过但无断言"：不靠人工标注（那样随机模式下就是空的）。
    // 判据来自覆盖率本身——变异所在行是否落在覆盖率报告的未执行区间里。
    const locationKind = actuallyDiscriminating ? null : (located ? 'unexecuted' : 'unasserted');

    results.push({
      id: m.id,
      // 文件与行号必须进结果：否则事后无法按模块分组分析
      // （第一版漏了 file，导致"盲区率 vs 覆盖率"的相关性完全算不出来）
      file: m.file,
      line: m.line,
      col: m.col ?? null,          // 断言分析要用列号定位符号
      find: m.find ?? null,
      op: m.op ?? null,
      declared_kind: m.kind,
      actual_kind: actuallyDiscriminating ? 'discriminating' : 'non_discriminating',
      // 随机生成模式下没有声明，比对无意义 → null（不是 true）。
      // 把"没比对"写成 true 会让 declaration_mismatch 永远是空，等于自欺。
      kind_matches_declaration: m.kind === 'undeclared'
        ? null
        : (m.kind === 'discriminating') === actuallyDiscriminating,
      expect_verdict: expectVerdict,
      actual_verdict: rep.discrimination.verdict,
      verdict_ok: rep.discrimination.verdict === expectVerdict,
      located: actuallyDiscriminating ? null : located,
      uncovered_files: uc ? uc.map(u => u.file) : null,
      location_kind: locationKind,
      reason: rep.discrimination.reason,
    });
    const r = results.at(-1);
    process.stderr.write(
      `${r.verdict_ok ? '✓' : '✗'} ${m.id.padEnd(26)} 预期 ${expectVerdict.padEnd(15)} 实际 ${r.actual_verdict.padEnd(15)}`
      + (actuallyDiscriminating ? '' : ` 定位=${located ? '对' : '错'}`)
      + (r.kind_matches_declaration === false ? '  ⚠ 声明与实际不符' : '')
      + '\n');
  } finally {
    rmSync(iso, { recursive: true, force: true });
  }
}

const valid = results.filter(r => !r.skip);
const blindCases = valid.filter(r => r.expect_verdict === 'blind');
const discCases = valid.filter(r => r.expect_verdict === 'discriminating');
const blindOk = blindCases.filter(r => r.verdict_ok).length;
const discOk = discCases.filter(r => r.verdict_ok).length;
const locatedOk = blindCases.filter(r => r.located === true).length;
// 按"未执行" / "执行过但无断言"分开算——混在一起会掩盖能力边界：
// 覆盖率只能定位前者，对后者结构性无能为力（那需要断言分析，不是覆盖率）。
const locByKind = (k) => {
  const cs = blindCases.filter(r => r.location_kind === k);
  const ok = cs.filter(r => r.located === true).length;
  return { passed: ok, total: cs.length, rate: cs.length ? +(ok / cs.length).toFixed(3) : null, wilson95: wilson(ok, cs.length) };
};

// Wilson 95% CI：小样本比例的唯一诚实表示
const wilson = (k, n) => {
  if (!n) return null;
  const z = 1.959963984540054, p = k / n, d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const s = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [+((c - s) / d).toFixed(3), +((c + s) / d).toFixed(3)];
};

const out = {
  schema: 'modou/blind-eval/v1',
  created_at: new Date().toISOString(),
  repo: ROOT,
  runner: 'node --test（同进程，V8 覆盖率可用）',
  total: valid.length,
  skipped: results.filter(r => r.skip).length,
  // 双向：两个指标分开报，不能合并成一个"准确率"
  blind_detection: { passed: blindOk, total: blindCases.length, rate: blindCases.length ? +(blindOk / blindCases.length).toFixed(3) : null, wilson95: wilson(blindOk, blindCases.length) },
  false_positive: { passed: discOk, total: discCases.length, rate: discCases.length ? +(discOk / discCases.length).toFixed(3) : null, wilson95: wilson(discOk, discCases.length) },
  location_accuracy: {
    overall: { passed: locatedOk, total: blindCases.length, rate: blindCases.length ? +(locatedOk / blindCases.length).toFixed(3) : null, wilson95: wilson(locatedOk, blindCases.length) },
    // 这是核心：覆盖率能定位"没执行过的代码"，定位不了"执行过但没断言的常量"。
    // 后者需要断言分析（另一套技术），不是本的 bug，是能力边界。
    unexecuted: locByKind('unexecuted'),
    unasserted: locByKind('unasserted'),
  },
  declaration_mismatch: valid.filter(r => r.kind_matches_declaration === false).map(r => r.id),
  declaration_checked: valid.filter(r => r.kind_matches_declaration !== null).length,
  results,
};

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');

process.stdout.write(JSON.stringify({ ...out, results: undefined }, null, 2) + '\n');
process.stderr.write(
  `\n盲区识别 ${blindOk}/${blindCases.length} | 误报 ${discOk}/${discCases.length} | 定位 ${locatedOk}/${blindCases.length}`
  + `\n跳过 ${out.skipped} 个\n`);
process.exit(valid.length && blindOk === blindCases.length && discOk === discCases.length ? 0 : 1);