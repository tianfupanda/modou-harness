// 影子 ref 检查点（12 §5.2）。
//
// 要解决的风险 R21：快照污染用户仓库。传统做法 `git stash` / `git add -A && commit`
// 会动 HEAD、动暂存区、跑 hook——都是对用户仓库的侵入，而且 `git add -A` 会把
// `.run/`（日志里可能有 token）、`.codegraph/`（41–43MB 索引库）、`.modou/` 一起带进去。
//
// 做法（12 §5.2 原文）：临时 GIT_INDEX_FILE + read-tree + add -A（带 exclude）
//   + write-tree + commit-tree（固定 author/committer/date）+ update-ref refs/modou/...
// 全程不碰 HEAD、不碰用户 index、不跑 hook。
//
// **确定性是幂等的前提**：固定 author/committer/date 后，相同内容必然得到相同 SHA，
// 所以重复 resume 不会产生第二个 commit。已实测验证（同内容两次 commit SHA 相同）。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 快照排除表（12 §5.2）。这些目录由 harness 独占，不属于用户代码。 */
export const SNAPSHOT_EXCLUDES = ['.run', '.modou', '.codegraph', 'node_modules'] as const;

/** 单文件上限：超过就跳过并记录，不阻断执行（12 §5.2）。 */
export const MAX_SNAPSHOT_FILE_BYTES = 8 * 1024 * 1024;

/** 命中这些模式的文件不入快照（可能含密钥）。 */
const SECRET_PATTERNS = [/\.pem$/i, /(^|\/)\.env(\.|$)/i, /(^|\/)id_[a-z]+$/i, /\.key$/i];

/** 固定时间戳：确定性 commit 的前提。用 Unix epoch，不随运行时间变化。 */
const FIXED_DATE = '2000-01-01T00:00:00 +0000';

export interface SnapshotResult {
  /** commit SHA；null 表示没有可提交的内容（空仓库/全部被排除） */
  commit: string | null;
  ref: string;
  /** 被排除规则跳过的路径（记入事件，便于事后诊断"为什么这个文件没进快照"） */
  skipped: Array<{ path: string; reason: 'secret' | 'too-large' }>;
  /** 是否因为内容与上一次相同而复用了已有 commit（幂等） */
  reused: boolean;
}

class SnapshotError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

const git = (cwd: string, args: string[], env?: Record<string, string>) =>
  execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 << 20,
    env: { ...process.env, ...env },
  }).trim();

/** 该仓库是否可用于影子 ref（必须是 git 仓库且有 HEAD）。 */
export function canSnapshot(root: string): boolean {
  try { git(root, ['rev-parse', 'HEAD']); return true; } catch { return false; }
}

export function snapshotRef(runId: string, seq: number): string {
  return `refs/modou/${runId}/${seq}`;
}

/**
 * 建一个影子 ref 快照。
 *
 * @param root 仓库根
 * @param runId 运行 id（成为 ref 命名空间的一部分）
 * @param seq 步骤序号（单调递增）
 * @param message trailer，默认 `Modou-Step:<run>/<seq>`（12 §5.2 指定格式）
 */
export function snapshot(root: string, runId: string, seq: number, message?: string): SnapshotResult {
  if (!canSnapshot(root)) throw new SnapshotError('NO_GIT_HEAD', `不是 git 仓库或没有 HEAD：${root}`);

  const ref = snapshotRef(runId, seq);
  const trailer = message ?? `Modou-Step:${runId}/${seq}`;
  const tmpIdx = join(mkdtempSync(join(tmpdir(), 'modou-idx-')), 'index');
  const skipped: Array<{ path: string; reason: 'secret' | 'too-large' }> = [];

  try {
    // 从 HEAD 起建树：这样快照包含完整代码，而不只是本次改动
    try { git(root, ['read-tree', 'HEAD'], { GIT_INDEX_FILE: tmpIdx }); }
    catch { git(root, ['read-tree', '--empty'], { GIT_INDEX_FILE: tmpIdx }); }

    // **必须从临时索引里剔除排除目录**，不能只在后面的文件列表里过滤。
    // read-tree HEAD 会把**已跟踪的** .run/.modou/.codegraph 一起带进来，
    // 而设计明确要求它们不入快照（12 §5.2；R21：.run 的日志可能含 token）。
    // 实测：只过滤新增文件列表时，已提交的 .run/e.jsonl 仍会出现在快照里。
    if (SNAPSHOT_EXCLUDES.length) {
      try {
        git(root, ['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', ...SNAPSHOT_EXCLUDES],
          { GIT_INDEX_FILE: tmpIdx });
      } catch { /* 目录不存在时 rm 会失败，忽略 */ }
    }

    // 列出要进快照的文件，主动过滤（比 git pathspec 的 exclude 更可控：
    // 能区分"文档说该排除"和"命中密钥/超大"，后者要记进事件）
    const candidate = git(root, ['ls-files', '-co', '--exclude-standard']);
    const files = candidate ? candidate.split('\n').filter(Boolean) : [];
    const keep: string[] = [];
    for (const f of files) {
      if (SNAPSHOT_EXCLUDES.some(d => f === d || f.startsWith(d + '/'))) continue;
      if (SECRET_PATTERNS.some(re => re.test(f))) { skipped.push({ path: f, reason: 'secret' }); continue; }
      try {
        if (statSync(join(root, f)).size > MAX_SNAPSHOT_FILE_BYTES) {
          skipped.push({ path: f, reason: 'too-large' });
          continue;
        }
      } catch { continue; }   // 文件在这期间被删了，跳过
      keep.push(f);
    }

    if (keep.length) {
      // -f 强制加入（即使被 .gitignore 忽略也要进快照——它们可能是运行必需的本地配置）
      // 用 -z 分隔避免文件名含空格/换行时解析错位
      execFileSync('git', ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
        { cwd: root, input: keep.join('\0') + '\0', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GIT_INDEX_FILE: tmpIdx } });
    }

    const tree = git(root, ['write-tree'], { GIT_INDEX_FILE: tmpIdx });

    // 与上一次快照比：内容相同就不产生新 commit（幂等）
    const prev = tryRevParse(root, ref);
    if (prev) {
      const prevTree = tryRevParse(root, `${prev}^{tree}`);
      if (prevTree === tree) return { commit: prev, ref, skipped, reused: true };
    }

    const commit = git(root, ['commit-tree', tree, '-p', 'HEAD', '-m', trailer], {
      GIT_AUTHOR_NAME: 'modou', GIT_AUTHOR_EMAIL: 'modou@localhost', GIT_AUTHOR_DATE: FIXED_DATE,
      GIT_COMMITTER_NAME: 'modou', GIT_COMMITTER_EMAIL: 'modou@localhost', GIT_COMMITTER_DATE: FIXED_DATE,
    });
    git(root, ['update-ref', ref, commit]);
    return { commit, ref, skipped, reused: false };
  } finally {
    try { rmSync(join(tmpDirOf(tmpIdx)), { recursive: true, force: true }); } catch { /* 清不掉不影响结论 */ }
  }
}

function tmpDirOf(idxPath: string): string {
  return idxPath.slice(0, idxPath.lastIndexOf('/')) || idxPath;
}

function tryRevParse(root: string, ref: string): string | null {
  try { return git(root, ['rev-parse', '--verify', '--quiet', ref]); } catch { return null; }
}

/** 列出某个 run 的所有检查点（按 seq 升序）。 */
export function listCheckpoints(root: string, runId: string): Array<{ seq: number; commit: string }> {
  let out: string;
  try {
    out = git(root, ['for-each-ref', '--format=%(refname) %(objectname)', `refs/modou/${runId}/`]);
  } catch { return []; }
  const rows = [];
  for (const line of out.split('\n').filter(Boolean)) {
    const [name, sha] = line.split(' ');
    const m = /refs\/modou\/[^/]+\/(\d+)$/.exec(name);
    if (m) rows.push({ seq: Number(m[1]), commit: sha });
  }
  return rows.sort((a, b) => a.seq - b.seq);
}

/**
 * 用户仓库的"副作用指纹"（12 §7.1 的验收口径）。
 *
 * 三个都要查：HEAD 是否移动、暂存区是否有内容、工作区是否有新增改动。
 * 只看其中一项会漏——比如 commit-tree 不动 HEAD，但误用 `git add` 会脏暂存区。
 */
export function repoFingerprint(root: string): { head: string | null; staged: number; dirty: number; hooks: string[] } {
  const head = tryRevParse(root, 'HEAD');
  let staged = 0;
  let dirty = 0;
  try { staged = git(root, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).length; } catch { /* 无仓库 */ }
  try { dirty = git(root, ['status', '--porcelain']).split('\n').filter(Boolean).length; } catch { /* 同上 */ }
  // hook 副作用：快照期间不应产生任何 hook 输出文件（常见的是 .git/hooks/*.log 或 index.lock 残留）
  const hooks: string[] = [];
  if (existsSync(join(root, '.git/index.lock'))) hooks.push('.git/index.lock');
  return { head, staged, dirty, hooks };
}