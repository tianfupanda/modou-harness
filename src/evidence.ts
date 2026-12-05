// 证据包（02 §10 / 07 §2 L2）：每次非交互运行落一份 run.json。
// 存在的意义：交付可信度不能靠"agent 说好了"，要有可复核的产物。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunResult } from './session.ts';

export interface EvidencePack {
  schema: 'modou/evidence/v1';
  run_id: string;
  created_at: string;
  cwd: string;
  model: string;
  task: string;
  ok: boolean;
  summary: string;
  turns: number;
  usage: { input: number; output: number; cache_read: number; cache_create: number };
  wall_ms: number;
  tasks: Array<{ subject: string; status: string }>;
  tool_calls: Array<{
    name: string; input_hash: string; output_hash: string; ms: number; ok: boolean;
    /**
     * 工具参数的可读摘要（66 章）。
     *
     * 只存 hash 没法归因：实测排查"为什么 34 轮零写入"时，
     * 证据包里 tool_calls 全是 hash，看不出它在读什么、跑什么命令。
     * 必须回头用 --trace-full 重跑才能看到——而那时现场已经没了。
     */
    input?: string;
  }>;
  /**
   * 声明采用过的 skill（56 章）。空数组表示"没有任何 skill 被判断为匹配"——
   * 这与"没记录"是两件事，所以必须显式落盘而不是省略字段。
   */
  skills_used: string[];
  /**
   * 独立验证（04 §7 G4）。这是证据包里最重要的一条：
   * 没有它，证据包只能证明"agent 说自己做完了"，不能证明"做对了"。
   */
  verify?: { ok: boolean; reason: string; baseline_source: 'git' | 'worktree' };
  git: { head: string | null; dirty: boolean; diff_hash: string | null };
}

function sha(s: string): string { return createHash('sha256').update(s).digest('hex').slice(0, 16); }

/** 把工具参数压成一行可读摘要（66 章：只存 hash 无法事后归因）。 */
function summarizeInput(input: unknown): string {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  const o = input as Record<string, unknown>;
  // 常用键优先，其余按 JSON 压
  for (const k of ['command', 'file', 'path', 'pattern', 'name', 'intent', 'summary']) {
    if (typeof o[k] === 'string') return `${k}=${o[k]}`;
  }
  try { return JSON.stringify(input); } catch { return ''; }
}

function gitInfo(root: string): { head: string | null; dirty: boolean; diff_hash: string | null } {
  // **stderr 必须吞掉**（59 章）。execFileSync 默认 stderr 是 'inherit'，
  // 于是在一个还没有 commit 的仓库里跑 `-p`，用户终端会凭空出现：
  //   致命错误：有歧义的参数 'HEAD'：未知的版本或路径不存在于工作区中。
  // 我们本来就用 try/catch 处理了"新仓库无 HEAD"这种情况——但 git 已经先把
  // 这句话打到用户脸上了。这类"已预期失败"的辅助命令不该污染主输出。
  const quiet = { cwd: root, encoding: 'utf8' as const, stdio: ['ignore', 'pipe', 'pipe'] as ('ignore' | 'pipe')[] };
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], quiet).trim();
    const status = execFileSync('git', ['status', '--porcelain'], quiet);
    let diff = '';
    try { diff = execFileSync('git', ['diff', 'HEAD'], { ...quiet, maxBuffer: 16 << 20 }); } catch { /* 新仓库无 HEAD */ }
    return { head, dirty: status.trim().length > 0, diff_hash: diff ? sha(diff) : null };
  } catch {
    return { head: null, dirty: false, diff_hash: null };
  }
}

export function buildEvidence(root: string, model: string, task: string, r: RunResult): EvidencePack {
  return {
    schema: 'modou/evidence/v1',
    run_id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    created_at: new Date().toISOString(),
    cwd: root,
    model,
    task,
    ok: r.ok,
    verify: r.verify ? { ok: r.verify.ok, reason: r.verify.reason, baseline_source: r.verify.baselineSource } : undefined,
    summary: r.summary,
    turns: r.turns,
    usage: { input: r.usage.input, output: r.usage.output, cache_read: r.usage.cacheRead, cache_create: r.usage.cacheCreate },
    wall_ms: r.wallMs,
    tasks: r.tasks.map(t => ({ subject: t.subject, status: t.status })),
    skills_used: r.skillsUsed ?? [],
    tool_calls: r.toolCalls.map(c => ({
      name: c.name, ms: c.ms, ok: !c.output.startsWith('ERROR'),
      input_hash: sha(JSON.stringify(c.input)), output_hash: sha(c.output),
      // 可读摘要，320 字符够看清"在读哪个文件 / 跑什么命令"
      input: summarizeInput(c.input).slice(0, 320),
    })),
    git: gitInfo(root),
  };
}

export function writeEvidence(root: string, pack: EvidencePack): string {
  const dir = join(root, '.modou', 'runs');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${pack.run_id}.json`);
  writeFileSync(path, JSON.stringify(pack, null, 2) + '\n');
  return path;
}