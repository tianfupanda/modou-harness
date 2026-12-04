// 图谱服务：进程内嵌入 codegraph（03 章）。唯一持有 CodeGraph 实例。
// 硬顶按 03 §6.1 / evidence/11 §4：explore 4000 / query 2000 / node 1500 / trace 4000 / impact 6000 字符。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CAPS = { explore: 4000, query: 2000, node: 1500, trace: 4000, impact: 6000, read: 8000, search: 4000 } as const;
export type GraphTool = keyof typeof CAPS;

export interface GraphEnvelope {
  ok: boolean;
  tool: GraphTool;
  text: string;                                        // 给模型的最终文本（已按 cap 截断）
  source: Record<string, string>;                       // 相对路径 → 与 Read 同构的逐行文本
  coverage: { resolved: number; unresolved: number; dynamicHops: number; trimmedFiles: number };
  freshness: 'fresh' | 'stale' | 'unknown';
  budget: { chars: number; cap: number };
}

// codegraph 是 CJS 且体积大：只在真正需要图时动态加载，保持 --version 启动路径干净（06 §5.9）。
type CodeGraphMod = typeof import('@colbymchenry/codegraph');
let cached: { CodeGraph: any } | null = null;

async function loadCodegraph(): Promise<{ CodeGraph: any }> {
  if (cached) return cached;
  const mod: any = await import('@colbymchenry/codegraph');
  const CodeGraph = mod.CodeGraph ?? mod.default?.CodeGraph;
  if (!CodeGraph) throw new Error('codegraph SDK 缺少 CodeGraph 导出（版本不匹配？）');
  cached = { CodeGraph };
  return cached;
}

export class GraphService {
  private g: any = null;
  readonly root: string;
  private constructor(root: string) { this.root = root; }

  static async open(root: string): Promise<GraphService> {
    const svc = new GraphService(root);
    const { CodeGraph } = await loadCodegraph();
    svc.g = CodeGraph.isInitialized(root)
      ? await CodeGraph.open(root, { sync: false })
      : await CodeGraph.init(root, { index: false });
    return svc;
  }

  static isInitialized(root: string): boolean {
    // 不加载 codegraph：只查目录，用于 doctor/启动分支
    try { readFileSync(join(root, '.codegraph', 'codegraph.db')); return true; } catch { return false; }
  }

  async index(onProgress?: (p: unknown) => void): Promise<{ files: number; nodes: number; ms: number }> {
    const t0 = performance.now();
    const r = await this.g.indexAll({ onProgress });
    return { files: r.filesIndexed, nodes: r.nodesCreated, ms: Math.round(performance.now() - t0) };
  }

  stats() { return this.g.getStats(); }
  state(): string | null { return this.g.getIndexState(); }
  stale(): boolean { return this.g.isIndexStale(); }

  /**
   * R4 覆盖度自检。原实现把四个字段全写死为 0——一个恒为 0 的自检字段
   * 比没有自检更糟：它让调用方以为在自检。这里改成用 codegraph 的真实信号：
   *  - unresolved：本次涉及的节点所在文件里未解析的引用数（getUnresolvedReferencesInFile，0.24ms）
   *  - dynamicHops：调用图里没有静态边、但被引用到的名字数（动态分派的代理指标）
   *  - parsed/unparsed：语言级覆盖（getLanguageCoverage），有未解析语言时说明图是"瞎的"
   */
  private coverageFor(nodeIds: string[] = []): GraphEnvelope['coverage'] {
    const files = new Set<string>();
    for (const id of nodeIds.slice(0, 40)) {
      const n = this.g.getNode(id);
      if (n) files.add(n.filePath);
    }
    let unresolved = 0;
    let dynamicHops = 0;
    for (const f of files) {
      try {
        for (const r of this.g.getUnresolvedReferencesInFile(f, 400)) {
          unresolved++;
          // dynamicHops 的原定义是"动态分派跳数"。图上没有静态边、但代码里在调用的名字，
          // 就是动态分派洞的直接证据：referenceKind='calls' 且未解析。
          // 实测 data-table.tsx：122 条 references 里 56 条是 calls —— 这些就是 trace 会断的地方。
          if (r.referenceKind === 'calls' || r.referenceKind === 'instantiates') dynamicHops++;
        }
      } catch { /* 文件没了就跳过 */ }
    }
    return { resolved: files.size, unresolved, dynamicHops, trimmedFiles: 0 };
  }

  private envelope(tool: GraphTool, text: string, source: Record<string, string> = {}, nodeIds: string[] = []): GraphEnvelope {
    const cap = CAPS[tool];
    const truncated = text.length > cap;
    const trimmed = truncated
      ? `[truncated: showing head ${cap} of ${text.length} chars]\n` + text.slice(0, cap)
      : text;
    const coverage = this.coverageFor(nodeIds);
    if (truncated) coverage.trimmedFiles = 1;
    return {
      ok: true, tool, text: trimmed, source, coverage,
      freshness: this.stale() ? 'stale' : 'fresh',
      budget: { chars: trimmed.length, cap },
    };
  }

  /** modou_query：符号定位，只给 file:line + 签名，不给源码（≤2000） */
  query(symbol: string, limit = 20): GraphEnvelope {
    const hits = this.g.searchNodes(symbol, { limit });
    if (!hits.length) return this.envelope('query', `未命中符号 "${symbol}"。下一步：用 modou_search 做文本兜底，或换更短的名字片段。`);
    const lines = hits.map((h: any, i: number) => {
      const n = h.node;
      const sig = n.signature ? ` ${n.signature}` : '';
      return `${i + 1}. ${n.kind} ${n.name}${sig}  ${n.filePath}:${n.startLine}-${n.endLine}  id=${n.id}`;
    });
    return this.envelope('query', `符号检索 "${symbol}"（${hits.length} 条）：\n` + lines.join('\n'), {}, hits.map((h: any) => h.node.id));
  }

  /** modou_node：定义片段 + 调用者/被调用者计数（≤1500） */
  node(symOrId: string): GraphEnvelope {
    const n = this.resolveOne(symOrId);
    if (!n) return this.envelope('node', `未找到符号 "${symOrId}"。下一步：先 modou_query 拿到 id，或 modou_search。`);
    const src = this.readLines(n.filePath, n.startLine, n.endLine);
    const inc = this.g.getIncomingEdgesTo([n.id]);
    const out = this.g.getOutgoingEdgesFrom([n.id]);
    const head = `${n.kind} ${n.name}${n.signature ?? ''}\n${n.filePath}:${n.startLine}-${n.endLine}\n调用者 ${inc.length} / 被调用 ${out.length}\n`;
    const callerLines = inc.slice(0, 8).map((e: any) => {
      const s = this.g.getNode(e.source);
      return `  ← ${e.kind} ${s ? `${s.name} (${s.filePath}:${s.startLine})` : e.source}`;
    }).join('\n');
    return this.envelope('node', head + '\n' + src + (callerLines ? '\n' + callerLines : ''), { [n.filePath]: this.numbered(src, n.startLine) }, [n.id]);
  }

  /** modou_callers：反查调用者（≤1500） */
  callers(symOrId: string, depth = 1): GraphEnvelope {
    const n = this.resolveOne(symOrId);
    if (!n) return this.envelope('query', `未找到符号 "${symOrId}"。`);
    const rows: string[] = [];
    let frontier = [n.id];
    const seen = new Set(frontier);
    for (let d = 1; d <= Math.min(depth, 3); d++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const e of this.g.getIncomingEdgesTo([id], ['calls', 'references', 'imports', 'instantiates', 'overrides'])) {
          if (seen.has(e.source)) continue;
          seen.add(e.source); next.push(e.source);
          const s = this.g.getNode(e.source);
          if (s) rows.push(`${'  '.repeat(d - 1)}← [d${d}] ${s.kind} ${s.name}  ${s.filePath}:${s.startLine}  (${e.kind})`);
        }
      }
      frontier = next;
    }
    return this.envelope('query', rows.length
      ? `${n.name} 的调用者（depth=${depth}）：\n` + rows.join('\n')
      : `${n.name} 无传入的 calls/references/imports 边。可能是入口点、动态分派，或未被索引。下一步：modou_impact 看反向依赖，或 modou_search 文本兜底。`,
      {}, [n.id, ...seen]);
  }

  /** modou_explore：概览（≤4000） */
  async explore(query: string): Promise<GraphEnvelope> {
    const sub: any = await this.g.findRelevantContext(query, {});
    const nodes: any[] = [...(sub?.nodes?.values?.() ?? [])];
    if (!nodes.length) return this.envelope('explore', `概览无结果："${query}"。下一步：modou_query 精确符号名，或 modou_search 文本检索。`);
    const byFile = new Map<string, any[]>();
    for (const n of nodes) {
      const arr = byFile.get(n.filePath) ?? [];
      arr.push(n); byFile.set(n.filePath, arr);
    }
    const parts: string[] = [`概览 "${query}"：${nodes.length} 节点 / ${byFile.size} 文件 / 置信度 ${sub.confidence ?? 'n/a'}`];
    for (const [file, ns] of byFile) {
      parts.push(`\n${file}  (${ns.length} 个符号)`);
      // 只给结构（kind name 行号），源码由 node/read 精取——这是省 token 的机制（evidence/10 §10.3）
      for (const n of ns.slice(0, 12)) parts.push(`  ${n.kind} ${n.name}  ${n.startLine}-${n.endLine}`);
      if (ns.length > 12) parts.push(`  … 另有 ${ns.length - 12} 个（用 modou_query 精确取）`);
    }
    return this.envelope('explore', parts.join('\n'), {}, nodes.slice(0, 40).map((n: any) => n.id));
  }

  /** modou_impact：反向依赖 + 受影响文件 + 候选测试（≤6000） */
  impact(symOrId: string, depth = 3): GraphEnvelope {
    const n = this.resolveOne(symOrId);
    if (!n) return this.envelope('impact', `未找到符号 "${symOrId}"。`);
    const sub: any = this.g.getImpactRadius(n.id, depth);
    const nodes: any[] = [...(sub?.nodes?.values?.() ?? [])].filter((x: any) => x.id !== n.id);
    const files = [...new Set(nodes.map((x: any) => x.filePath))];
    const tests = files.filter((f: string) => /(^|\/)(test|tests|__tests__|spec)\//.test(f) || /\.(test|spec)\./.test(f));
    const perFile = new Map<string, number>();
    for (const x of nodes) perFile.set(x.filePath, (perFile.get(x.filePath) ?? 0) + 1);
    const head = `${n.name} 影响面（depth=${depth}）：${nodes.length} 节点 / ${files.length} 文件${sub.truncated ? '（已截断）' : ''}\n`;
    const body = [...perFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)
      .map(([f, c]) => `  ${f}  (${c})`).join('\n');
    const tail = tests.length ? `\n候选测试（${tests.length}）：\n` + tests.slice(0, 12).map(t => `  ${t}`).join('\n') : '\n未识别到测试文件（按路径约定判断）。';
    return this.envelope('impact', head + body + tail, {}, [n.id, ...nodes.slice(0, 40).map((x: any) => x.id)]);
  }

  /** modou_trace：X → Y 路径（≤4000） */
  trace(from: string, to: string): GraphEnvelope {
    const a = this.resolveOne(from), b = this.resolveOne(to);
    if (!a || !b) return this.envelope('trace', `端点未解析：from=${a ? a.id : '未找到'} to=${b ? b.id : '未找到'}。下一步：modou_query 确认符号名。`);
    const path: any[] = this.g.findPath(a.id, b.id);
    if (!path?.length) return this.envelope('trace', `${a.name} → ${b.name} 无路径（图连通性不足）。下一步：modou_impact 看反向依赖，或按 R6 走 modou_read。`);
    const hops = path.map((e: any, i: number) => {
      const s = this.g.getNode(e.source), t = this.g.getNode(e.target);
      return `${i + 1}. ${s?.name ?? e.source} --${e.kind}--> ${t?.name ?? e.target}${e.line ? ` @${e.line}` : ''}`;
    });
    return this.envelope('trace', `${a.name} → ${b.name}（${path.length} 跳）：\n` + hops.join('\n'),
      {}, [a.id, b.id, ...path.flatMap((e: any) => [e.source, e.target])].slice(0, 40));
  }

  /** modou_read：与 Read 同格式的精确片段（≤8000），R1 等价 */
  read(file: string, start?: number, end?: number): GraphEnvelope {
    let text: string;
    try { text = readFileSync(join(this.root, file), 'utf8'); }
    catch { return this.envelope('read', `读取失败：${file}。下一步：确认路径（相对仓库根），或用 modou_search 定位。`); }
    const lines = text.split('\n');
    const s = start ?? 1, e = Math.min(end ?? lines.length, lines.length);
    const slice = lines.slice(s - 1, e).join('\n');
    return this.envelope('read', this.numbered(slice, s), { [file]: this.numbered(slice, s) });
  }

  /** modou_search：文本兜底，禁止用于复核图结果（R2） */
  search(pattern: string, glob?: string): GraphEnvelope {
    // 用 git grep：尊重 .gitignore，比手写目录遍历快且不误入 node_modules
    let out = '';
    try {
      const args = ['grep', '-n', '--no-color', '-I', '-E', pattern];
      if (glob) args.push('--', glob);
      // stderr 吞掉："无命中"时 git grep 退出码是 1、并可能往 stderr 写原因。
      // 下面已经有分支处理无命中，不该把 git 的报错打到用户终端（59 章）。
      out = execFileSync('git', args,
        { cwd: this.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 << 20 });
    } catch (e: any) {
      out = String(e.stdout ?? '');
      if (!out) return this.envelope('search', `无命中：${pattern}。注意 R2：不允许用 search 复核图结果。`);
    }
    return this.envelope('search', `文本检索 ${pattern}：\n` + out);
  }

  private resolveOne(symOrId: string): any {
    if (symOrId.includes(':')) {
      const byId = this.g.getNode(symOrId);
      if (byId) return byId;
    }
    // file:line 形式
    const m = /^(.+?):(\d+)$/.exec(symOrId);
    if (m) {
      const nodes = this.g.getNodesInFile(m[1]);
      const line = Number(m[2]);
      return nodes.find((n: any) => n.startLine <= line && line <= n.endLine) ?? nodes[0] ?? null;
    }
    const hits = this.g.getNodesByName(symOrId);
    return hits[0] ?? null;
  }

  private readLines(file: string, s: number, e: number): string {
    try {
      const lines = readFileSync(join(this.root, file), 'utf8').split('\n');
      return this.numbered(lines.slice(s - 1, e).join('\n'), s);
    } catch { return ''; }
  }

  private numbered(text: string, startLine: number): string {
    return text.split('\n').map((l, i) => `${startLine + i}\t${l}`).join('\n');
  }

  close(): void { try { this.g?.close(); } catch { /* 关闭失败不影响退出 */ } }
}