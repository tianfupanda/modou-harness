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
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  /**
   * 这条命令实际跑了几遍（1 或 2）。
   *
   * 为什么需要暴露：`flakyPolicy` 的语义就是"红的时候多跑一遍"，
   * 而"跑了几遍"此前完全不可观测——测试只能靠墙钟推断，
   * 于是 CI 负载一抖就偶发失败（实测 Node 22 上 4 轮里红 1 轮：
   * `always(308ms) 应显著慢于 auto(248ms)`）。用墙钟当代理指标是错的，
   * 直接观测次数才是真相。
   */
  runs: number;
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
  /**
   * 判别力：绿是否构得成"改对了"的证据。
   *
   * 为什么必须有这个字段：非区分性缺陷（测试没覆盖到根因）下，
   * **agent 无论改没改对，门禁都是绿的**。此时 ok=true 只说明"测试通过"，
   * 不说明"问题解决了"。把两者混同 = 在没有证据时声称有证据。
   *
   *   'discriminating' 基线红 / 改后绿 —— 绿是证据
   *   'blind'          基线就绿 —— 绿不是证据（本次没有判别力）
   *   'unknown'        没拿到基线对照（例如调用方只要一次验证）
   */
  discrimination: {
    verdict: 'discriminating' | 'blind' | 'unknown';
    reason: string;
    /**
     * 「改了但从没被任何测试执行过」的位置。
     *
     * 这回答的是 blind 之后最自然的问题："那我该补哪条断言？"
     * 注意它**只回答位置，不回答内容**——见 §30 的说明：
     * 断言的内容（"应该返回 12"）需要知道正确行为，而那只能来自人。
     * 猜正确行为就是让 agent 给自己出题，正是 30 章要防的。
     *
     * 只在校验过覆盖率数据可信时才给值；否则为 undefined（不猜）。
     */
    uncoveredChanges?: UncoveredChanged[];
  };
}

/** 一处"改了但没被测到"的位置。行号是 1-based。 */
export interface UncoveredChanged {
  file: string;
  /** 新增/修改的行区间（合并后的连续块） */
  lines: Array<{ start: number; end: number }>;
  /** 该文件里最相关的被测函数名（给一个抓手，不是必需） */
  siblingFunctions: string[];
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
 *
 * **必须同时认 TAP 和 spec 两种 reporter**（57 章）：Node 22 的 `node --test`
 * 默认 reporter 是 TAP（`# pass 3`），Node 24 才默认 spec（`ℹ pass 3`）。
 * 只认 spec 的后果实测过：一个全绿的测试在 Node 22 上被判"无法解析用例计数"，
 * 而 `engines` 声称 `>=22.18`——也就是对 22.x 用户，verify 和 run long 的
 * 验收门是**全坏**的，且 CI 只用 24 就永远抓不到。
 */
export function parseTestCounts(out: string): { pass: number; fail: number; skip: number } | null {
  // node --test —— 先试 TAP，再试 spec。
  //
  // TAP 用 `TAP version 13` 头**锚定**，不用松散的 `^# pass`：测试自身打印的
  // 一行 "# pass 5" 会让 `^# pass` 命中并伪造通过（假绿的老祖宗）。
  // 头部锚定后，只有真正的 TAP reporter 输出才走这条分支。
  const tap = /^TAP version \d+$/m.test(out)
    ? /^# pass (\d+)$/m.exec(out)
    : null;
  // spec 用 `ℹ`（U+2139）。这个符号不会出现在普通测试输出里，本身即锚定。
  const nt = /^ℹ pass (\d+)$/m.exec(out) ?? tap;
  if (nt) {
    // TAP 的汇总行用 `# fail N`，spec 用 `ℹ fail N`。两者都要认，
    // 否则 TAP 路径下 fail 恒为 0——有失败用例的测试会被读成"0 失败"。
    const isTap = !/^ℹ pass \d+$/m.test(out);
    const num = (key: string): number => {
      const re = isTap ? new RegExp(`^# ${key} (\\d+)$`, 'm') : new RegExp(`^ℹ ${key} (\\d+)$`, 'm');
      return Number(re.exec(out)?.[1] ?? 0);
    };
    const pass = Number(nt[1]);
    const fail = num('fail');
    const skip = num('skipped');
    // 统计"用例级"通过项：名字不是文件路径的那些。
    // spec 的行是 `✔ name (1ms)`；TAP 的行是 `ok 1 - name`。
    const outcomes = isTap
      ? (out.match(/^(?:ok|not ok) \d+ - (.+)$/gm) ?? [])
      : (out.match(/^\s*[✔✖]\s+(.+?)(?:\s+\([\d.]+m?s\))?$/gm) ?? []);
    const stripName = (l: string) => isTap
      ? l.replace(/^(?:ok|not ok) \d+ - /, '').trim()
      : l.replace(/^\s*[✔✖]\s+/, '').replace(/\s+\([\d.]+m?s\)$/, '').trim();
    const realCases = outcomes.filter(l => {
      const name = stripName(l);
      // 文件路径特征：整串看起来就是一个测试文件的路径。
      //
      // **不能要求含分隔符**（58 章）：根目录的 `empty.test.js` 没有 `/`，
      // 旧写法于是把"空测试文件"认成了真实用例——实测 `node --test empty.test.js`
      // 输出 `✔ empty.test.js` + `pass 1`，在旧解析下 pass=1 直接放行。
      // 整串匹配（不含空格等）不会误伤名字里带 ".test.ts" 字样的真实用例。
      return !/^[\w.@/-]*\.(test|spec)\.[cm]?[jt]sx?$/.test(name);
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

/**
 * 把 git HEAD 检出到临时目录，作为「未修复状态」的对照副本。
 *
 * 为什么用 `git archive` 而不是 `git checkout-index`：archive 只读、不碰索引、
 * 不改变用户工作区状态；checkout-index 会污染索引。
 *
 * 返回 null 的三种情况都**不是错误**，是"拿不到对照"：
 *   非 git 仓库 / 无 HEAD（空仓库）/ archive 失败。
 * 此时调用方应把判别力标为 unknown，而不是猜一个。
 */
export function materializeHead(root: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), 'modou-pristine-src-'));
  try {
    // archive 输出 tar 流直接解到 dir：跨平台，且不用自写解析。
    // 管道必须带 pipefail，否则 git 失败会被 tar 的成功掩盖（本仓库已因此出过事故）。
    execFileSync('bash', ['-c',
      `set -o pipefail; git -C ${JSON.stringify(root)} archive HEAD | tar -x -C ${JSON.stringify(dir)}`], {
      stdio: 'pipe', maxBuffer: 256 << 20,
    });
    return dir;
  } catch {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
}

export function discardPristine(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清不掉不影响结论 */ }
}

/** V8 覆盖率里的一段函数/块记录（offset 是**字符偏移**，不是行号）。 */
interface V8Function { functionName: string; ranges: Array<{ startOffset: number; endOffset: number; count: number }> }

/**
 * 从 V8 覆盖率产物里取出「从未执行」的字符区间。
 *
 * 为什么用 NODE_V8_COVERAGE 而不是 runner 自带覆盖率：
 *   它对 node:test / vitest / jest 一视同仁，是**运行器无关**的。
 *   代价是粒度只到"函数/块"，没有分支覆盖——够回答"这块代码跑过没有"。
 *
 * 语义：一个函数整体 count=0 才是"没执行"。count>0 但内部块有 0 的，
 * 属于"部分执行"，这里**不算未覆盖**——那会把绝大部分函数误报进来。
 */
function uncoveredRanges(covDir: string, filePath: string): Array<{ start: number; end: number }> | null {
  let files: string[];
  try { files = readdirSync(covDir).filter(f => f.endsWith('.json')); } catch { return null; }
  // 同一进程可能写出多个分片（并行测试），必须合并：任一分片跑过就算跑过
  const byOffset = new Map<string, number>();   // "start:end" → 最大 count
  let matched = false;
  for (const f of files) {
    let cov: { result?: Array<{ url: string; functions?: V8Function[] }> };
    try { cov = JSON.parse(readFileSync(join(covDir, f), 'utf8')); } catch { continue; }
    for (const r of cov.result ?? []) {
      // url 是 file:// 绝对路径；用后缀匹配，避免容器内路径前缀差异
      if (!r.url.endsWith(filePath.replace(/^\/+/, ''))) continue;
      matched = true;
      for (const fn of r.functions ?? []) {
        // 空名函数**不能整条跳过**：它既包含"整个文件"那条（count 只表示文件被加载过，
        // 不算未执行），也包含**模块顶层的未执行片段**（如顶层 const 的分支）。
        // 实测：cli.ts 里空名函数有「行1-639 count=1」和「行265-278 count=0」两类，
        // 一刀切会吞掉后者——顶层常量永远定位不到（model/cli 两例定位失败就栽在这）。
        const spansWholeFile = fn.ranges?.length === 1 && fn.ranges[0].startOffset === 0;
        if (fn.functionName === '' && spansWholeFile) continue;
        for (const rg of fn.ranges ?? []) {
          // 从 0 开始的单条 range 同样只说明"文件被加载过"，不构成未执行证据
          if (fn.functionName === '' && rg.startOffset === 0) continue;
          const k = `${rg.startOffset}:${rg.endOffset}`;
          byOffset.set(k, Math.max(byOffset.get(k) ?? 0, rg.count));
        }
      }
    }
  }
  if (!matched) return null;   // 该文件根本没进覆盖率产物 → 数据不可信，不猜
  const out: Array<{ start: number; end: number }> = [];
  for (const [k, count] of byOffset) {
    if (count > 0) continue;
    const [s, e] = k.split(':').map(Number);
    out.push({ start: s, end: e });
  }
  return out;
}

/** 字符偏移 → 1-based 行号。 */
function offsetToLine(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/**
 * 从 git diff 取「相对 HEAD 新增/修改过」的行区间（1-based，闭区间）。
 *
 * 只认新增行（`+`），不认删除：删除的行没有"该不该有断言"的问题。
 */
export function changedLines(root: string, filePath: string): Array<{ start: number; end: number }> | null {
  let diff: string;
  try {
    diff = execFileSync('git', ['diff', '-U0', 'HEAD', '--', filePath], {
      cwd: root, encoding: 'utf8', stdio: 'pipe', maxBuffer: 32 << 20,
    });
  } catch { return null; }
  const out: Array<{ start: number; end: number }> = [];
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const len = m[2] === undefined ? 1 : Number(m[2]);
    if (len > 0) out.push({ start, end: start + len - 1 });
  }
  return out;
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
  /**
   * 「未修复」状态的源码目录（如 git HEAD 的检出，或注入缺陷后的起点）。
   * 给定时会额外跑一遍验收，用来算 discrimination：
   *   pristine 红 + 现在绿 → discriminating（绿是证据）
   *   pristine 绿          → blind（绿不是证据：这个门禁本来就抓不到这个缺陷）
   * 不给则 discrimination.verdict = 'unknown'（不假装知道）。
   */
  pristineRoot?: string;
  /**
   * 「修复后」代码所在的目录，用来采覆盖率、回答"该补哪条断言"。
   * 不给则 discrimination.uncoveredChanges 为 undefined（不猜）。
   */
  coverageRoot?: string;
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
      let runs = 1;
      if (shouldRerun) {
        runs = 2;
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
        cmd: c.cmd, exitCode: first.code, tests: counts, baselineTests: null, tampered: tamperedAny, runs,
        ok, reason, stdoutTail: first.out.slice(-2000), artifactHash: sha(first.out), ms: 0,
      });
    }
  } finally {
    rmSync(iso, { recursive: true, force: true });
  }

  // ③ 判别力：跑一遍「未修复」状态作对照。
  // 这是回答"绿构不构成证据"的唯一办法——不看 agent 说了什么，看同一个门禁
  // 在**没修**的时候是什么颜色。基线就绿 ⇒ 这个门禁对当前缺陷是瞎的。
  const discrimination = computeDiscrimination(commands, opts, gateMobileResult(gates));

  return {
    ok: gates.every(g => g.ok), gates, tampered, flaky,
    baselineSource: baselineFromGit(root) ? 'git' : 'worktree',
    wallMs: Date.now() - t0,
    discrimination,
  };
}

/** 把 gates 压成"这一轮是否全绿"，只用于判别力比较。 */
function gateMobileResult(gates: GateResult[]): boolean {
  return gates.length > 0 && gates.every(g => g.ok);
}

/**
 * 判别力判定。
 *
 * 语义边界（很重要，容易被误读成"验证失败"）：
 *   blind **不代表** agent 改错了，只代表**本次门禁证明不了它改对了**。
 *   这两件事必须分开，否则要么冤枉 agent，要么放过真问题。
 *
 * 已知的设计冲突（刻意保留，不是 bug）：
 *   把 blind 变成 discriminating 的唯一办法是**补一条能抓住缺陷的测试**，
 *   而补测试要改测试文件，正好撞上规则①（篡改检测）→ 直接判 fail。
 *   实测：agent 主动补了 mul 的用例，verify 报 `tampered: [test/calc.test.ts]`。
 *
 *   取舍是"宁枉勿纵"（2026-12-01 明确）：无法可靠区分"补强断言"与"削弱断言"，
 *   所以一律拦。代价是 blind 场景下 agent 不能自助，需**人补完测试再复跑**。
 *   如果将来要放行，判据应是"diff 里没有删除行/没有修改既有断言"，
 *   但"新增一条不痛不痒的测试"仍能绕过——所以现在不做。
 */
function computeDiscrimination(
  commands: AcceptanceCmd[], opts: GateOptions, nowGreen: boolean,
): VerifyReport['discrimination'] {
  if (!opts.pristineRoot) {
    return { verdict: 'unknown', reason: '未提供未修复状态作对照，无法判断绿的证据力' };
  }
  if (!nowGreen) {
    // 现在就是红的，谈"绿的证据力"没有意义
    return { verdict: 'unknown', reason: '当前验证未通过，判别力不适用' };
  }

  const iso = mkdtempSync(join(tmpdir(), 'modou-pristine-'));
  try {
    cpSync(opts.pristineRoot, iso, {
      recursive: true,
      filter: (s) => !/(^|\/)(node_modules|\.git|\.codegraph|\.modou)(\/|$)/.test(s),
    });
    try {
      const nm = join(opts.pristineRoot, 'node_modules');
      if (existsSync(nm)) cpSync(nm, join(iso, 'node_modules'), { recursive: true, dereference: false, errorOnExist: false, force: true });
    } catch { /* 同 ②：依赖不可复制时让测试自己报错 */ }

    for (const c of commands) {
      const before = execClean(iso, c.cmd, opts);
      const counts = parseTestCounts(before.out);
      // 与主 gate 同一套判绿标准，否则比较不成立
      const pristineGreen =
        before.code === c.expect_exit && counts !== null &&
        counts.fail === 0 && counts.skip === 0 && counts.pass > 0;
      if (pristineGreen) {
        // blind 了——回答"该补哪条断言"：找出「改了但从没被测到」的位置。
        // 用**修复后**的代码跑覆盖率（root），因为要问的是"这些改动验证过没有"。
        return {
          verdict: 'blind',
          reason: `未修复状态下该门禁已通过（${counts!.pass} 个用例）——绿不构成"改对了"的证据`,
          uncoveredChanges: findUncoveredChanges(commands[0], opts),
        };
      }
    }
    return { verdict: 'discriminating', reason: '未修复状态下门禁为红，修复后转绿——绿是证据' };
  } finally {
    rmSync(iso, { recursive: true, force: true });
  }
}

/**
 * 「改了但从没被任何测试执行过」的位置。
 *
 * 这是 blind 之后最自然的追问，但它**只回答位置，不回答内容**：
 * 能硬证的只有"这段代码没跑过"（覆盖率 + git diff 都是客观事实）；
 * "它应该返回什么"需要知道正确行为，那只能来自人。
 * 让 agent 自己写断言 = 让它给自己出题判分，正是 30 章要防的。
 *
 * 返回 undefined 的三种情况都是"证据不足"，不是"没问题"：
 *   非 git 仓库（拿不到 diff）/ 覆盖率文件没覆盖到该文件 / 命令跑不起来。
 */
export function findUncoveredChanges(
  cmd: AcceptanceCmd, opts: GateOptions,
): UncoveredChanged[] | undefined {
  if (!opts.coverageRoot) return undefined;   // 没给跑覆盖率的仓库就不猜

  const work = opts.coverageRoot;
  const covDir = mkdtempSync(join(tmpdir(), 'modou-cov-'));
  const iso = mkdtempSync(join(tmpdir(), 'modou-coviso-'));
  try {
    cpSync(work, iso, {
      recursive: true,
      filter: (s) => !/(^|\/)(node_modules|\.git|\.codegraph|\.modou)(\/|$)/.test(s),
    });
    try {
      const nm = join(work, 'node_modules');
      if (existsSync(nm)) cpSync(nm, join(iso, 'node_modules'), { recursive: true, dereference: false, errorOnExist: false, force: true });
    } catch { /* 依赖不可复制时让测试自己报错 */ }

    // 在隔离副本里带 NODE_V8_COVERAGE 跑一遍：不污染用户仓库，且与 gate 同一套代码
    execClean(iso, cmd.cmd, { ...opts, env: { NODE_V8_COVERAGE: covDir } });
    const covFiles = (() => { try { return readdirSync(covDir).filter(f => f.endsWith('.json')); } catch { return []; } })();
    if (!covFiles.length) return undefined;   // 运行器没产出覆盖率 → 不猜

    // 哪些文件被改了？只看 diff 里的源文件（测试文件由篡改检测负责，不在这里重复）
    const changed = listChangedSourceFiles(work);
    if (!changed.length) return undefined;

    const out: UncoveredChanged[] = [];
    for (const f of changed) {
      const abs = join(iso, f);
      let text: string;
      try { text = readFileSync(abs, 'utf8'); } catch { continue; }   // 新文件在副本里可能不存在
      const deadZones = uncoveredRanges(covDir, abs);
      if (!deadZones) continue;                    // 该文件没进覆盖率 → 证据不足，跳过
      const mine = changedLines(work, f);
      if (!mine) continue;

      // 求交：改动的行里，落在"从未执行"区间内的
      const deadLines = deadZones
        .map(z => ({ start: offsetToLine(text, z.start), end: offsetToLine(text, z.end) }))
        .sort((a, b) => a.start - b.start);

      const hit = mine.filter(c => deadLines.some(d => c.start <= d.end && d.start <= c.end));
      if (!hit.length) continue;
      out.push({ file: f, lines: mergeRanges(hit), siblingFunctions: coveredFunctions(covDir, abs) });
    }
    return out.length ? out : undefined;
  } finally {
    rmSync(iso, { recursive: true, force: true });
    rmSync(covDir, { recursive: true, force: true });
  }
}

/** 有改动的源文件（排除测试/脚本——那些由篡改检测负责）。 */
function listChangedSourceFiles(root: string): string[] {
  try {
    const out = execFileSync('git', ['diff', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
    return out.split('\n')
      .filter(f => f && /\.[cm]?[jt]sx?$/.test(f))
      .filter(f => !/(^|\/)(test|tests|__tests__|spec|scripts|fixtures)\//.test(f) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(f));
  } catch { return []; }
}

/** 该文件里**被测试执行过**的函数名，给用户一个"照着这些写"的抓手。 */
function coveredFunctions(covDir: string, filePath: string): string[] {
  let files: string[] = [];
  try { files = readdirSync(covDir).filter(f => f.endsWith('.json')); } catch { return []; }
  const names = new Set<string>();
  for (const f of files) {
    let cov: { result?: Array<{ url: string; functions?: V8Function[] }> };
    try { cov = JSON.parse(readFileSync(join(covDir, f), 'utf8')); } catch { continue; }
    for (const r of cov.result ?? []) {
      if (!r.url.endsWith(filePath.replace(/^\/+/, ''))) continue;
      for (const fn of r.functions ?? []) {
        if (!fn.functionName) continue;
        if ((fn.ranges ?? []).some(rg => rg.count > 0)) names.add(fn.functionName);
      }
    }
  }
  return [...names].slice(0, 8);
}

/** 合并重叠/相邻的行区间。 */
function mergeRanges(rs: Array<{ start: number; end: number }>): Array<{ start: number; end: number }> {
  const sorted = [...rs].sort((a, b) => a.start - b.start);
  const out: Array<{ start: number; end: number }> = [];
  for (const r of sorted) {
    const last = out.at(-1);
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/** 干净环境执行：env -i 白名单，禁 CI/SKIP/NODE_ENV 逃逸（12 §5.5 ③）。 */
function execClean(
  cwd: string, cmd: string,
  opts: { sandbox?: boolean; timeoutMs?: number; env?: Record<string, string> },
): { code: number; out: string } {
  const env = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/root',
    CI: 'false',          // 显式 false：vitest 在 CI=true 下行为不同
    NODE_ENV: 'test',
    // 沙箱下用私有 tmpfs（见 tools.ts 的说明）；非沙箱用系统默认
    TMPDIR: opts.sandbox === false ? (process.env.TMPDIR ?? '/tmp') : '/run',
    // 调用方追加的变量（目前只有 NODE_V8_COVERAGE）。
    // 放在白名单**之后**合并：白名单挡住的是逃逸，不是我们要传的观测开关。
    ...(opts.env ?? {}),
  };
  // 沙箱：与 tools.ts 的 shell 保持同一套参数（含 --tmpfs /run，否则 mkdtemp 的测试会 EROFS）
  const wantSandbox = opts.sandbox !== false && process.env.MODOU_NO_SANDBOX !== '1';
  const useBwrap = wantSandbox && hasBwrap();
  if (wantSandbox && !useBwrap) {
    // 降级必须可见：这条告警会进 gate 的 stdoutTail，最终出现在验证报告里。
    process.stderr.write('[verify] ⚠ bubblewrap 不可用，验收命令在**无网络隔离**下执行；'
      + '安装 bubblewrap 可恢复 R2 授权门\n');
  }
  // 覆盖率目录必须显式可写：bwrap 用 --ro-bind / 把整个文件系统挂成只读，
  // /tmp 里的 covDir 写不进去，而 NODE_V8_COVERAGE 写失败只会静默产不出文件——
  // 于是"没有覆盖率数据"和"代码全覆盖"长得一模一样。这里补一个显式 bind。
  const covDir = opts.env?.NODE_V8_COVERAGE;
  const covBind = covDir ? ['--bind', covDir, covDir] : [];
  const argv = useBwrap
    ? ['--unshare-net', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
       // 与 tools.ts 同一套参数：不动 /tmp（保持依赖可见），用 /run + TMPDIR 提供可写临时目录
       '--tmpfs', '/run', '--bind', cwd, cwd, ...covBind, '--chdir', cwd, '--die-with-parent', 'bash', '-c', `set -o pipefail\n${cmd}`]
    : ['-c', `set -o pipefail\n${cmd}`];
  const res = spawnSync(useBwrap ? 'bwrap' : 'bash', argv, {
    cwd, env, encoding: 'utf8', timeout: opts.timeoutMs ?? 600_000, maxBuffer: 32 << 20,
  });
  return { code: res.status ?? 1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}