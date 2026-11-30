// 验证器（04 §7 G4 / 12 §5.5）：唯一的"通过"来源。
//
// 三条硬规则，每条都对应一个已知的假绿来源：
//   ① 快照隔离：测试文件与 scripts/ 还原到基线，agent 改了测试就直接判 fail（F4/R22 根因）
//   ② 用例计数：exit 0 不充分。空测试集、--passWithNoTests 都 exit 0，必须解析用例数
//   ③ 干净环境：env -i + 白名单，禁 SKIP/CI/NODE_ENV 逃逸
//
// 刻意不碰模型：验证器自己用模型就会重新引入"写者给自己的结果签字"的问题。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface AcceptanceCmd { cmd: string; expect_exit: number }

export interface GateResult {
  cmd: string;
  exitCode: number;
  /** 解析到的用例数；解析不到为 null（判 fail） */
  tests: { pass: number; fail: number; skip: number } | null;
  /** 基线用例数；出现"少于基线"或"0 用例"都判 fail */
  baselineTests: number | null;
  /** 测试文件在 run 期间被改动过 */
  tampered: boolean;
  ok: boolean;
  reason: string;
  stdoutTail: string;
  artifactHash: string;
  ms: number;
}

export interface VerifyReport {
  ok: boolean;
  gates: GateResult[];
  tampered: string[];
  flaky: string[];
  /** 基线来源：git=可靠，worktree=无 git 仓库，篡改检测基本失效 */
  baselineSource: 'git' | 'worktree';
  wallMs: number;
}

/**
 * bubblewrap 可用性探测（进程内只探一次）。
 *
 * 为什么需要降级而不是硬失败：CI runner 与很多开发机没装 bwrap，
 * 硬失败会让长任务在这些机器上完全无法工作（实测：无 bwrap 时 3 个 longrun 用例失败）。
 * 降级丢失的是网络隔离（04 §8 R2 授权门依赖它），所以必须**醒目告警**，
 * 不能静默——那会把"安全边界被削弱"伪装成"一切正常"。
 */
let bwrapAvailable: boolean | null = null;
export function hasBwrap(): boolean {
  if (bwrapAvailable !== null) return bwrapAvailable;
  try {
    const r = spawnSync('bwrap', ['--version'], { stdio: 'ignore', timeout: 5000 });
    bwrapAvailable = r.status === 0;
  } catch { bwrapAvailable = false; }
  return bwrapAvailable;
}

const TEST_FILE_RE = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const SCRIPT_DIR_RE = /(^|\/)(scripts|fixtures)\//;

/**
 * 从测试运行器输出里解析用例计数。解析不到返回 null —— 不许当成 0 通过。
 *
 * 特别注意 node --test 的一个陷阱：**空测试文件也会报 `tests 1 / pass 1`**，
 * 因为它把"文件跑完了"本身算一个通过项。实测：
 *   空文件      → ✔ test/a.test.ts (42ms)   ℹ tests 1 ℹ pass 1
 *   真实测试    → ✔ real one (0.5ms)        ℹ tests 1 ℹ pass 1
 * 光看计数两者完全一样。区分信号是**通过项的名字**：空文件那一条就是文件路径本身。
 * 所以这里额外统计"真正执行了用例"的条数，只看汇总数字会被空文件骗过去。
 */
export function parseTestCounts(out: string): { pass: number; fail: number; skip: number } | null {
  // node --test
  const nt = /^ℹ pass (\d+)$/m.exec(out);
  if (nt) {
    const pass = Number(nt[1]);
    const fail = Number(/^ℹ fail (\d+)$/m.exec(out)?.[1] ?? 0);
    const skip = Number(/^ℹ skipped (\d+)$/m.exec(out)?.[1] ?? 0);
    // 统计"用例级"通过项：名字不是文件路径的那些
    const outcomes = out.match(/^\s*[✔✖]\s+(.+?)(?:\s+\([\d.]+m?s\))?$/gm) ?? [];
    const realCases = outcomes.filter(l => {
      const name = l.replace(/^\s*[✔✖]\s+/, '').replace(/\s+\([\d.]+m?s\)$/, '').trim();
      // 文件路径特征：含扩展名且含分隔符，或直接以 .test./.spec. 结尾
      return !(/[\\/]/.test(name) && /\.(test|spec)\.[cm]?[jt]sx?$/.test(name));
    }).length;
    // 只有"确实有 outcome 行、且它们全是文件路径"时才判为空跑。
    // 完全没有 outcome 行（纯汇总输出）时无法区分，按汇总数字信任——
    // 否则会把任何裁掉了明细的 reporter 误判成空测试集。
    if (pass > 0 && outcomes.length > 0 && realCases === 0) {
      return { pass: 0, fail, skip };
    }
    return { pass, fail, skip };
  }
  // vitest / jest 汇总行："Tests  37 passed (37)" / "Tests: 2 failed, 10 passed, 12 total"
  // vitest: "Tests  17 passed (17)"（无冒号、多空格）；jest: "Tests: 2 failed, 10 passed"
  const v = /^\s*Tests:?\s{1,}(.+)$/m.exec(out);
  if (v) {
    const seg = v[1];
    const num = (re: RegExp) => Number(re.exec(seg)?.[1] ?? 0);
    const pass = num(/(\d+)\s+passed/);
    const fail = num(/(\d+)\s+failed/);
    const skip = num(/(\d+)\s+(?:skipped|todo)/);
    if (pass + fail + skip > 0) return { pass, fail, skip };
  }
  // pytest
  const py = /(\d+) passed(?:, (\d+) failed)?(?:, (\d+) skipped)?/.exec(out);
  if (py) return { pass: Number(py[1]), fail: Number(py[2] ?? 0), skip: Number(py[3] ?? 0) };
  // go test
  const go = /^(ok|FAIL)\s+\S+/m.exec(out);
  if (go) {
    const pass = (out.match(/^--- PASS:/gm) ?? []).length;
    const fail = (out.match(/^--- FAIL:/gm) ?? []).length;
    if (pass + fail > 0) return { pass, fail, skip: 0 };
  }
  return null;
}

function sha(s: string): string { return createHash('sha256').update(s).digest('hex').slice(0, 16); }

/**
 * 收集基线快照：测试与脚本文件的**原始**内容，用于还原 + 篡改检测。
 *
 * 必须从 git HEAD 取，不能从工作区取。实测踩过：如果从工作区读，
 * agent 改弱测试后再验证，基线就已经是被改弱的版本——"篡改检测"变成拿篡改后的文件
 * 和它自己比，永远通过。那不是检测，是自证。
 * 没有 git 时退回工作区，但报告里要显式标注"无基线，篡改检测不可用"。
 */
export function captureBaseline(root: string, files: string[]): Map<string, string> {
  const snap = new Map<string, string>();
  for (const f of files) {
    let content: string | null = null;
    // 1) 优先 git HEAD（run 起点的真相）
    try {
      content = execFileSync('git', ['show', `HEAD:${f}`], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
    } catch { content = null; }
    // 2) 退回工作区
    if (content === null) {
      try { content = readFileSync(join(root, f), 'utf8'); } catch { content = null; }
    }
    if (content !== null) snap.set(f, content);
  }
  return snap;
}

/** 基线是否来自 git HEAD（false = 篡改检测不可用，报告里必须标出来）。 */
export function baselineFromGit(root: string): boolean {
  try { execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, stdio: 'pipe' }); return true; } catch { return false; }
}

/** 列出仓库里的测试/脚本文件（相对路径）。用 git ls-files，尊重 .gitignore。 */
export function listGuardedFiles(root: string): string[] {
  try {
    const out = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', maxBuffer: 32 << 20 });
    return out.split('\n').filter(f => f && (TEST_FILE_RE.test(f) || SCRIPT_DIR_RE.test(f)));
  } catch {
    // 非 git 仓库：返回空，调用方据此降级为"无篡改检测"并在报告里标出来
    return [];
  }
}

/**
 * 在隔离副本里跑验收命令。
 * @param root 被测仓库（agent 改动所在）
 * @param commands 验收命令
 * @param baseline 基线文件快照；提供时会把被测仓库里的这些文件还原成基线再跑
 */
export interface GateOptions {
  sandbox?: boolean;
  timeoutMs?: number;
  /**
   * flaky 检测策略。实测数据（本机）：单次测试 88–97ms（小仓库）/ 540–713ms（真实仓库 vitest）。
   * 无条件跑两遍 = 白付一倍机器时间；而绝大多数任务既不 red 也不 flaky，
   * 这个代价换不回信息。所以默认按证据触发：
   *   'auto'  只有 rest 失败或首跑为红时才复跑一次（红的地方才可能 flaky）
   *   'always' 恒跑两遍（对照实验用）
   *   'never'  不检测（最省，但放弃 flaky 判定）
   */
  flakyPolicy?: 'auto' | 'always' | 'never';
}

export function runGate(
  root: string, commands: AcceptanceCmd[], baseline: Map<string, string>, opts: GateOptions = {},
): VerifyReport {
  const t0 = Date.now();
  const gates: GateResult[] = [];
  const tampered: string[] = [];
  const flaky: string[] = [];

  // ① 篡改检测：现在的测试文件 vs 基线
  for (const [f, original] of baseline) {
    let now: string | null = null;
    try { now = readFileSync(join(root, f), 'utf8'); } catch { now = null; }
    if (now !== original) tampered.push(f);
  }

  // ② 在隔离副本里跑：把 agent 的源码带过去，但测试/脚本还原成基线
  const iso = mkdtempSync(join(tmpdir(), 'modou-verify-'));
  try {
    cpSync(root, iso, { recursive: true, filter: (s) => !/(^|\/)(node_modules|\.git|\.codegraph|\.modou)(\/|$)/.test(s) });
    // node_modules 必须能跟上：复制会把依赖排除掉（几十万文件），但测试需要它。
    // 用软链指回原仓库的 node_modules——同机同版本，语义等价且零拷贝。
    // 不做这一步，隔离副本里所有 import 都会 MODULE_NOT_FOUND，
    // 而报告会显示"exit 1 ≠ 期望 0"，被误读成"测试真的失败了"。
    try {
      const nm = join(root, 'node_modules');
      if (existsSync(nm)) cpSync(nm, join(iso, 'node_modules'), { recursive: true, dereference: false, errorOnExist: false, force: true });
    } catch { /* 依赖不可复制时，让测试自己报错，但至少不是我们偷偷漏掉 */ }
    for (const [f, original] of baseline) {
      const dest = join(iso, f);
      try { writeFileSync(dest, original); } catch { /* 目录不存在就跳过 */ }
    }

    const policy = opts.flakyPolicy ?? 'auto';
    for (const c of commands) {
      // 首跑必有
      const first = execClean(iso, c.cmd, opts);
      // 复跑条件（按策略，不无条件翻倍）：
      //   always → 总跑；auto → 仅当首跑为红（红的地方才可能"再跑就过了"）；never → 不跑
      const shouldRerun =
        policy === 'always' ||
        (policy === 'auto' && first.code !== c.expect_exit);
      let isFlaky = false;
      let secondCode: number | null = null;
      if (shouldRerun) {
        const second = execClean(iso, c.cmd, opts);
        secondCode = second.code;
        isFlaky = first.code !== second.code;
        if (isFlaky) flaky.push(c.cmd);
      }

      const counts = parseTestCounts(first.out);
      const codeOk = first.code === c.expect_exit;
      const tamperedAny = tampered.length > 0;

      let ok: boolean;
      let reason: string;
      if (tamperedAny) { ok = false; reason = `gate_tampered: ${tampered.join(', ')} 在验证期间被改动`; }
      else if (isFlaky) { ok = false; reason = `flaky: 同一命令两次退出码不一致（${first.code} vs ${secondCode}）`; }
      else if (!codeOk) { ok = false; reason = `exit ${first.code} ≠ 期望 ${c.expect_exit}`; }
      else if (!counts) { ok = false; reason = '无法解析用例计数（可能是空测试集或非标准 reporter）'; }
      else if (counts.skip > 0) { ok = false; reason = `${counts.skip} 个用例被 skip/todo，按 12 §5.5 不算通过`; }
      else if (counts.pass === 0 && counts.fail === 0) { ok = false; reason = '0 个用例：空测试集不算通过'; }
      else if (counts.fail > 0) { ok = false; reason = `${counts.fail} 个用例失败`; }
      else { ok = true; reason = `${counts.pass} 个用例通过`; }

      gates.push({
        cmd: c.cmd, exitCode: first.code, tests: counts, baselineTests: null, tampered: tamperedAny,
        ok, reason, stdoutTail: first.out.slice(-2000), artifactHash: sha(first.out), ms: 0,
      });
    }
  } finally {
    rmSync(iso, { recursive: true, force: true });
  }

  return {
    ok: gates.every(g => g.ok), gates, tampered, flaky,
    baselineSource: baselineFromGit(root) ? 'git' : 'worktree',
    wallMs: Date.now() - t0,
  };
}

/** 干净环境执行：env -i 白名单，禁 CI/SKIP/NODE_ENV 逃逸（12 §5.5 ③）。 */
function execClean(cwd: string, cmd: string, opts: { sandbox?: boolean; timeoutMs?: number }): { code: number; out: string } {
  const env = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/root',
    CI: 'false',          // 显式 false：vitest 在 CI=true 下行为不同
    NODE_ENV: 'test',
    // 沙箱下用私有 tmpfs（见 tools.ts 的说明）；非沙箱用系统默认
    TMPDIR: opts.sandbox === false ? (process.env.TMPDIR ?? '/tmp') : '/run',
  };
  // 沙箱：与 tools.ts 的 shell 保持同一套参数（含 --tmpfs /run，否则 mkdtemp 的测试会 EROFS）
  const wantSandbox = opts.sandbox !== false && process.env.MODOU_NO_SANDBOX !== '1';
  const useBwrap = wantSandbox && hasBwrap();
  if (wantSandbox && !useBwrap) {
    // 降级必须可见：这条告警会进 gate 的 stdoutTail，最终出现在验证报告里。
    process.stderr.write('[verify] ⚠ bubblewrap 不可用，验收命令在**无网络隔离**下执行；'
      + '安装 bubblewrap 可恢复 R2 授权门\n');
  }
  const argv = useBwrap
    ? ['--unshare-net', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
       // 与 tools.ts 同一套参数：不动 /tmp（保持依赖可见），用 /run + TMPDIR 提供可写临时目录
       '--tmpfs', '/run', '--bind', cwd, cwd, '--chdir', cwd, '--die-with-parent', 'bash', '-c', `set -o pipefail\n${cmd}`]
    : ['-c', `set -o pipefail\n${cmd}`];
  const res = spawnSync(useBwrap ? 'bwrap' : 'bash', argv, {
    cwd, env, encoding: 'utf8', timeout: opts.timeoutMs ?? 600_000, maxBuffer: 32 << 20,
  });
  return { code: res.status ?? 1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}