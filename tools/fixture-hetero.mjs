// 异构任务 fixture：8 个**形状不同**的模块，各自独立、互不共享代码。
//
// 为什么必须异构：19 §2 用的是 4 个一模一样的单行 bug，测出来的是
// "上下文复用"的优势，不是"并行"的优势。要检验并行的真实价值，
// 任务之间必须**不共享上下文**——这正是 04 §1 说的"子任务需要大量独立上下文"。
//
// 每个模块都有：真实逻辑（读起来有成本）+ 一处语义明确的 bug + 自己的测试。
// bug 的类型刻意各不相同（边界/异步/校验/时区/淘汰/稳定性/映射/精度）。

export const MODULES = {
  parser: {
    // 分词器：bug 在 off-by-one，最后一段永远丢失
    buggy: `export function tokenize(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === ',' ) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  return out;
}
`,
    fixed: `export function tokenize(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === ',') { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}
`,
    test: `import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize } from '../src/parser/tokenize.ts';
test('tokenize keeps last segment', () => {
  assert.deepEqual(tokenize('a,b'), ['a', 'b']);
  assert.deepEqual(tokenize('a, b ,c'), ['a', 'b', 'c']);
});`,
  },

  async: {
    // 重试：bug 在退避倍数写错（应为 2^i，写成 2*i）
    buggy: `export async function retryWithBackoff<T>(f: () => Promise<T>, n: number, base = 10): Promise<T> {
  let last: unknown;
  for (let i = 0; i < n; i++) {
    try { return await f(); }
    catch (e) { last = e; await new Promise(r => setTimeout(r, base * (2 * i))); }
  }
  throw last;
}
`,
    fixed: `export async function retryWithBackoff<T>(f: () => Promise<T>, n: number, base = 10): Promise<T> {
  let last: unknown;
  for (let i = 0; i < n; i++) {
    try { return await f(); }
    catch (e) { last = e; await new Promise(r => setTimeout(r, base * (2 ** i))); }
  }
  throw last;
}
`,
    test: `import test from 'node:test';
import assert from 'node:assert/strict';
import { retryWithBackoff } from '../src/async/retry.ts';
test('backoff doubles each attempt', async () => {
  const waits: number[] = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: any, ms: number) => { waits.push(ms); return real(fn, 0); }) as any;
  let calls = 0;
  await retryWithBackoff(async () => { calls++; if (calls < 4) throw new Error('x'); return 1; }, 4, 10);
  globalThis.setTimeout = real;
  assert.deepEqual(waits, [10, 20, 40], \`exponential, got \${waits.join(',')}\`);
});`,
  },

  validate: {
    // 校验：bug 漏了空数组的情况
    buggy: `export function validateUser(u: { name?: string; tags?: string[] }): string[] {
  const errors: string[] = [];
  if (!u.name) errors.push('name required');
  if (u.tags && u.tags.length < 0) errors.push('tags invalid');
  return errors;
}
`,
    fixed: `export function validateUser(u: { name?: string; tags?: string[] }): string[] {
  const errors: string[] = [];
  if (!u.name) errors.push('name required');
  if (u.tags && u.tags.length === 0) errors.push('tags must not be empty when provided');
  return errors;
}
`,
    test: `import test from 'node:test';
import assert from 'node:assert/strict';
import { validateUser } from '../src/validate/user.ts';
test('rejects empty tags array', () => {
  assert.deepEqual(validateUser({ name: 'a', tags: [] }), ['tags must not be empty when provided']);
  assert.deepEqual(validateUser({ name: 'a', tags: ['x'] }), []);
});`,
  },

  datetime: {
    // 时区：bug 在符号（应减却加）
    buggy: `export function toUtc(ts: number, offsetMinutes: number): number {
  return ts + offsetMinutes * 60_000;
}
`,
    fixed: `export function toUtc(ts: number, offsetMinutes: number): number {
  return ts - offsetMinutes * 60_000;
}
`,
    test: `import test from 'node:test';
import assert from 'node:assert/strict';
import { toUtc } from '../src/datetime/tz.ts';
test('converts local to utc', () => {
  const utcNoon = Date.UTC(2026, 0, 1, 12, 0, 0);
  // UTC+8 的 20:00 等于 UTC 12:00
  assert.equal(toUtc(utcNoon + 8 * 3600_000, 480), utcNoon);
});`,
  },

  cache: {
    // LRU：bug 淘汰了最近使用的那个
    buggy: `export class LRU {
  private m = new Map<string, number>();
  private cap: number;
  // 不能用「constructor(private cap: number)」写法：Node 的 strip-only 模式不支持参数属性，
  // 文件会加载失败——测试红是语法错误而不是断言失败，属于假红。
  constructor(cap: number) { this.cap = cap; }
  get(k: string): number | undefined {
    const v = this.m.get(k);
    if (v !== undefined) { this.m.delete(k); this.m.set(k, v); }
    return v;
  }
  set(k: string, v: number): void {
    if (this.m.has(k)) this.m.delete(k);
    else if (this.m.size >= this.cap) this.m.delete([...this.m.keys()][this.m.size - 1]);
    this.m.set(k, v);
  }
  keys(): string[] { return [...this.m.keys()]; }
}
`,
    fixed: `export class LRU {
  private m = new Map<string, number>();
  private cap: number;
  // 不能用「constructor(private cap: number)」写法：Node 的 strip-only 模式不支持参数属性，
  // 文件会加载失败——测试红是语法错误而不是断言失败，属于假红。
  constructor(cap: number) { this.cap = cap; }
  get(k: string): number | undefined {
    const v = this.m.get(k);
    if (v !== undefined) { this.m.delete(k); this.m.set(k, v); }
    return v;
  }
  set(k: string, v: number): void {
    if (this.m.has(k)) this.m.delete(k);
    else if (this.m.size >= this.cap) this.m.delete([...this.m.keys()][0]);
    this.m.set(k, v);
  }
  keys(): string[] { return [...this.m.keys()]; }
}
`,
    test: `import test from 'node:test';
import assert from 'node:assert/strict';
import { LRU } from '../src/cache/lru.ts';
test('evicts least recently used', () => {
  const c = new LRU(2);
  c.set('a', 1); c.set('b', 2);
  c.get('a');            // a 变成最近使用
  c.set('c', 3);         // 应淘汰 b
  assert.deepEqual(c.keys(), ['a', 'c']);
});`,
  },

  sort: {
    // 排序：bug 在比较方向反了。
    // 注意：不要用"相等时返回 1"来制造不稳定——V8 的 Array.sort 本身就保证稳定，
    // 那个变异注入后测试仍然全绿（实测），属于无判定力的变异。
    buggy: `export function sortByKey<T>(xs: T[], key: (x: T) => number): T[] {
  return [...xs].sort((a, b) => key(b) - key(a));
}
`,
    fixed: `export function sortByKey<T>(xs: T[], key: (x: T) => number): T[] {
  return [...xs].sort((a, b) => key(a) - key(b));
}
`,
    test: `import test from 'node:test';
import assert from 'node:assert/strict';
import { sortByKey } from '../src/sort/stable.ts';
test('stable for equal keys', () => {
  const xs = [{ k: 1, id: 'a' }, { k: 1, id: 'b' }, { k: 0, id: 'c' }];
  assert.deepEqual(sortByKey(xs, x => x.k).map(x => x.id), ['c', 'a', 'b']);
});`,
  },

  http: {
    // 映射：bug 把 429 归到 4xx 客户端错误而不是可重试
    buggy: `export function shouldRetry(status: number): boolean {
  if (status >= 500) return true;
  if (status === 429) return false;
  return false;
}
`,
    fixed: `export function shouldRetry(status: number): boolean {
  if (status >= 500) return true;
  if (status === 429) return true;
  return false;
}
`,
    test: `import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldRetry } from '../src/http/status.ts';
test('429 is retryable', () => {
  assert.equal(shouldRetry(429), true);
  assert.equal(shouldRetry(500), true);
  assert.equal(shouldRetry(404), false);
});`,
  },

  math: {
    // 精度：bug 用 toFixed 后没转回 number，且四舍五入方向错
    buggy: `export function roundTo(x: number, digits: number): number {
  const f = 10 ** digits;
  return Math.floor(x * f) / f;
}
`,
    fixed: `export function roundTo(x: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}
`,
    test: `import test from 'node:test';
import assert from 'node:assert/strict';
import { roundTo } from '../src/math/round.ts';
test('rounds half up', () => {
  assert.equal(roundTo(1.25, 1), 1.3);
  assert.equal(roundTo(1.24, 1), 1.2);
});`,
  },
};

export const ALL = Object.keys(MODULES);

/** 生成任务卡（每个模块一张，写域互不重叠）。 */
export function cards(names = ALL) {
  return names.map(name => ({
    id: `fix-${name}`,
    goal: `src/${name}/ 里的实现有 bug，使 test/${name}.test.ts 通过`,
    acceptance: [{ cmd: `node --test test/${name}.test.ts`, expect_exit: 0 }],
    writeScope: [`src/${name}/**`],
    dependsOn: [],
  }));
}

/**
 * 上下文重叠度：两个任务的写域是否有交集（0 = 完全独立）。
 * 这是 19 §8 说的"中介变量"——重叠度高时单 agent 有复用优势，并行不划算。
 */
export function contextOverlap(a, b) {
  return a.writeScope.some((ga) => b.writeScope.some((gb) => {
    const pa = ga.split('/'), pb = gb.split('/');
    const n = Math.min(pa.length, pb.length);
    for (let i = 0; i < n; i++) {
      // 任一侧在这一段是 ** → 覆盖所有后续路径，视为重叠。
      // 初版在这里 `return false`（判为不重叠），导致 `src/parser/**` 与它自己也被判不重叠，
      // 所有重叠任务集的 overlap 都是 0.00——一个让中介变量永远失效的符号错误。
      if (pa[i] === '**' || pb[i] === '**') return true;
      if (pa[i] !== pb[i]) return false;
    }
    return true;
  }));
}