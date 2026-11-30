// 组织层的确定性内核（04 §1.1/§4/§5/§7）。
//
// 刻意不碰模型：任务 DAG、写域租约、门禁顺序都是纯逻辑，可以像 12 章"阶段 0"那样
// 用无模型测试钉死。模型参与的只有"谁来执行"，那一层再薄薄地接一次。
//
// 为什么先做这个而不是先做多角色 prompt：多 agent 的价值主张是"写域隔离 + 独立验证"，
// 而这两条恰好是完全可确定性验证的；角色 prompt 写的再漂亮也没法证明它有效。
import { resolve, relative, sep } from 'node:path';

export type TaskStatus = 'blocked' | 'ready' | 'running' | 'verifying' | 'done' | 'failed';

export interface TaskCard {
  id: string;
  goal: string;
  /** 可执行验收命令；空数组 = 没有门禁，按 04 §4 不允许开工 */
  acceptance: Array<{ cmd: string; expect_exit: number }>;
  /** 允许写的路径 glob（最长前缀匹配） */
  writeScope: string[];
  dependsOn: string[];
  status: TaskStatus;
  owner?: string;
  /** 打回次数：>3 触发熔断（04 §10） */
  reworkCount?: number;
  /** 已通过的最后一道门禁；undefined = 还没过任何门。 */
  gateThrough?: GateName;
}

/** 门禁顺序（04 §7 里可自动化的四段；G1 计划、G2 设计、G7 人工不在此列）。 */
export const GATES = ['self-test', 'verify', 'review', 'integrate'] as const;
export type GateName = (typeof GATES)[number];

export interface Lease {
  taskId: string;
  paths: string[];
  owner: string;
  acquiredAt: number;
  ttlMs: number;
}

export class OrgError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

/** glob → 正则。只支持 ** 与 *，够用且行为可预测；引入完整 glob 库不值得。 */
function globToRe(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = esc
    .replace(/\*\*\//g, '\u0000')     // **/ 先占位
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*');
  return new RegExp(`^${body}$`);
}

/** 路径是否落在写域内。用 glob 匹配而不是字符串前缀：`src/a/*` 不该放行 `src/ab/x`。 */
export function inScope(path: string, scope: string[]): boolean {
  const p = path.replace(/^\.\//, '');
  return scope.some(g => globToRe(g).test(p));
}

export function scopeOverlap(a: string[], b: string[]): string | null {
  // 两个 glob 集合是否可能命中同一文件：以更宽松的一侧做前缀试探。
  // 精确的 glob 交集判定是 PSPACE 的，这里只要"保守地报冲突"——宁可多报也不漏报。
  for (const ga of a) {
    for (const gb of b) {
      const pa = ga.split('/'), pb = gb.split('/');
      const n = Math.min(pa.length, pb.length);
      let compatible = true;
      for (let i = 0; i < n; i++) {
        const x = pa[i], y = pb[i];
        if (x === '**' || y === '**') break;
        if (x === '*' || y === '*') continue;
        if (x !== y) { compatible = false; break; }
      }
      if (compatible) return `${ga} ∩ ${gb}`;
    }
  }
  return null;
}

export class TaskGraph {
  private tasks = new Map<string, TaskCard>();
  private leases: Lease[] = [];

  /** 建图时做环检测：有环的 DAG 永远不会有任务就绪，属于设计错误而非运行期问题。 */
  static from(cards: Omit<TaskCard, 'status'>[]): TaskGraph {
    const g = new TaskGraph();
    for (const c of cards) {
      if (!c.acceptance?.length) {
        throw new OrgError('MISSING_ACCEPTANCE', `任务 ${c.id} 没有可执行验收命令；按 04 §4 不允许开工。`);
      }
      if (g.tasks.has(c.id)) throw new OrgError('DUPLICATE_TASK', `任务 id 重复：${c.id}`);
      g.tasks.set(c.id, { ...c, status: 'blocked', reworkCount: 0 });
    }
    for (const c of cards) {
      for (const dep of c.dependsOn) {
        if (!g.tasks.has(dep)) throw new OrgError('UNKNOWN_DEP', `任务 ${c.id} 依赖不存在的 ${dep}`);
      }
    }
    g.assertAcyclic();
    g.refresh();
    return g;
  }

  private assertAcyclic(): void {
    const color = new Map<string, 0 | 1 | 2>();   // 0 未访问 1 栈中 2 完成
    const visit = (id: string, stack: string[]): void => {
      const c = color.get(id) ?? 0;
      if (c === 2) return;
      if (c === 1) throw new OrgError('CYCLE', `任务依赖成环：${[...stack, id].join(' → ')}`);
      color.set(id, 1);
      for (const d of this.tasks.get(id)!.dependsOn) visit(d, [...stack, id]);
      color.set(id, 2);
    };
    for (const id of this.tasks.keys()) visit(id, []);
  }

  /** 重算 ready/blocked。只有依赖全部 done 才就绪。 */
  refresh(): void {
    for (const t of this.tasks.values()) {
      // failed 必须保留：打回的任务不能自动变回 ready。
      // 实测 bug：漏掉 failed 时，验证失败的任务立刻回到 ready，编排循环于是无限重跑它
      // （2 个任务跑出 6 次角色调用，成本 4.8×）。重跑要由调用方显式重置状态。
      if (t.status === 'running' || t.status === 'verifying' || t.status === 'done' || t.status === 'failed') continue;
      const ready = t.dependsOn.every(d => this.tasks.get(d)!.status === 'done');
      t.status = ready ? 'ready' : 'blocked';
    }
  }

  get(id: string): TaskCard {
    const t = this.tasks.get(id);
    if (!t) throw new OrgError('UNKNOWN_TASK', `不存在的任务：${id}`);
    return t;
  }
  all(): TaskCard[] { return [...this.tasks.values()]; }
  ready(): TaskCard[] { this.refresh(); return this.all().filter(t => t.status === 'ready'); }

  /**
   * 认领任务并申请写域租约（04 §5）。
   * 冲突处理顺序是"拒绝 + 说明"，不自动等待/拆分——自动决策在组织层里最难审计。
   */
  claim(id: string, owner: string, now = Date.now(), ttlMs = 20 * 60_000): Lease {
    const t = this.get(id);
    if (t.status !== 'ready') throw new OrgError('NOT_READY', `任务 ${id} 当前状态 ${t.status}，不能认领。`);
    this.gcLeases(now);
    for (const l of this.leases) {
      if (l.owner === owner) continue;
      const hit = scopeOverlap(t.writeScope, l.paths);
      if (hit) throw new OrgError('LEASE_CONFLICT', `写域冲突：${hit}（已被 ${l.owner} 的 ${l.taskId} 持有）`);
    }
    const lease: Lease = { taskId: id, paths: t.writeScope, owner, acquiredAt: now, ttlMs };
    this.leases.push(lease);
    t.status = 'running';
    t.owner = owner;
    return lease;
  }

  /** 续租需要进度证据（有 diff 或测试输出），否则僵尸租约自动回收（04 §5）。 */
  renew(id: string, progress: boolean, now = Date.now()): boolean {
    if (!progress) return false;
    const l = this.leases.find(x => x.taskId === id);
    if (!l) return false;
    l.ttlMs = now - l.acquiredAt + l.ttlMs;   // 续满一个 TTL
    return true;
  }

  gcLeases(now = Date.now()): void {
    this.leases = this.leases.filter(l => now - l.acquiredAt < l.ttlMs);
  }

  leasesSnapshot(): Lease[] { return [...this.leases]; }

  /**
   * 把任务标记为失败并释放其租约。
   * 用于编排层捕获到异常（如 claim 冲突）时的收尾——不能让它停在 running，
   * 否则 refresh() 会认为它还在跑，DAG 永远推不动。
   */
  markFailed(id: string): void {
    const t = this.get(id);
    t.status = 'failed';
    t.reworkCount = (t.reworkCount ?? 0) + 1;
    this.leases = this.leases.filter(l => l.taskId !== id);
  }

  /**
   * 写操作守卫：越界即拒（04 §12 的"越界改动率 = 0"靠这里保证）。
   * 这是组织层唯一真正的安全边界，所以它对所有写入路径都必须被调用。
   */
  assertWritable(id: string, owner: string, path: string): void {
    const t = this.get(id);
    const l = this.leases.find(x => x.taskId === id);
    if (!l) throw new OrgError('NO_LEASE', `任务 ${id} 未持有租约，不能写。`);
    if (l.owner !== owner) throw new OrgError('WRONG_OWNER', `租约属于 ${l.owner}，${owner} 不能写。`);
    if (!inScope(path, t.writeScope)) {
      throw new OrgError('OUT_OF_SCOPE', `越界写入：${path} 不在 ${id} 的写域 [${t.writeScope.join(', ')}] 内。`);
    }
  }

  /**
   * 门禁状态机（04 §7 的 G3–G6 四段）。
   * 用显式的门禁序号而不是从 status 反推——初版让 review 和 integrate 都落成 done，
   * 结果 integrate 永远过不去（"在 done 状态不能过 integrate 门禁"）。
   * 状态由"已过到第几道门"唯一决定，允许单向推进、失败即打回。
   */
  advance(id: string, gate: GateName, passed: boolean): TaskStatus {
    const t = this.get(id);
    const idx = GATES.indexOf(gate);
    if (idx < 0) throw new OrgError('UNKNOWN_GATE', `未知门禁：${gate}`);
    const current = t.gateThrough ? GATES.indexOf(t.gateThrough) + 1 : 0;
    if (idx !== current) {
      throw new OrgError('GATE_ORDER', `任务 ${id} 应过 ${GATES[current] ?? '（已全部通过）'}，不能跳/回退到 ${gate}。`);
    }
    if (!passed) {
      t.reworkCount = (t.reworkCount ?? 0) + 1;
      t.status = 'failed';
      t.gateThrough = undefined;
      if (t.reworkCount > 3) throw new OrgError('CIRCUIT_OPEN', `任务 ${id} 返工 ${t.reworkCount} 次，熔断（04 §10）。`);
      return t.status;
    }
    t.gateThrough = gate;
    t.status = idx === GATES.length - 1 ? 'done' : (idx === 0 ? 'running' : 'verifying');
    if (t.status === 'done') this.leases = this.leases.filter(l => l.taskId !== id);
    this.refresh();
    return t.status;
  }
}

/**
 * 组织启用阈值（04 §1.1，写死不让模型自己决定）。
 * 默认单 agent：组织是工具，不是默认宗教。
 */
export function shouldUseOrg(change: { files: number; lines: number; touchesPublicApi: boolean; risk: 'low' | 'medium' | 'high' }): { org: boolean; reason: string } {
  if (change.risk === 'high' || change.touchesPublicApi) return { org: true, reason: '高风险或涉及公共接口，需要独立验证' };
  if (change.files >= 2) return { org: true, reason: `跨 ${change.files} 个文件` };
  if (change.lines >= 100) return { org: true, reason: `${change.lines} 行改动` };
  return { org: false, reason: `单文件 ${change.lines} 行以内，单 agent 更省` };
}

export { globToRe };