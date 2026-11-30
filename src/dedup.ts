// 内容寻址账本 + 反模式计数（03 §7 残余上下文治理、03 §6.2 R2）。
//
// 为什么需要它：03 §7 说这是本方案与"直接挂 codegraph MCP"最大的差异——
// 上游实测会话末检索上下文多约 80%，原因是每次 explore 都重发源码。
// 我们拥有上下文，所以可以按内容哈希只发一次，第二次给引用占位。
//
// 只做最小闭环：hash → 首次全文，之后 <<ref:hash|...>> 占位。
// 不做向量检索、不做跨会话持久化（那是 M2 之后的事，没有实测支撑就不写）。
import { createHash } from 'node:crypto';

export interface LedgerStats {
  /** 因重复而被占位替代的字符数（省下来的读入量） */
  savedChars: number;
  /** 发出去的独立片段数 */
  sentFragments: number;
  /** 命中重复次数 */
  repeats: number;
  /** 反模式事件：{kind: count} */
  antiPatterns: Record<string, number>;
  /** 覆盖缺口：{tool: {count, maxUnresolved, maxDynamicHops}}（03 §8.3） */
  coverageGaps: Record<string, { count: number; maxUnresolved: number; maxDynamicHops: number }>;
}

export class ContentLedger {
  private sent = new Map<string, { chars: number; meta: string; turn: number }>();
  private stats: LedgerStats = { savedChars: 0, sentFragments: 0, repeats: 0, antiPatterns: {}, coverageGaps: {} };
  private turn = 0;

  nextTurn(): void { this.turn++; }

  static hash(text: string): string {
    return createHash('sha256').update(text).digest('hex').slice(0, 12);
  }

  seen(hash: string): boolean { return this.sent.has(hash); }

  markSent(hash: string, chars: number, meta: string): void {
    this.sent.set(hash, { chars, meta, turn: this.turn });
    this.stats.sentFragments++;
  }

  /**
   * 处理一段源码：首次全文返回；重复则返回占位并记账。
   * 占位必须自带足够信息让模型判断"要不要展开"（行号 + 符号名 + 长度）。
   */
  dedupe(source: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [path, text] of Object.entries(source)) {
      const h = ContentLedger.hash(text);
      const prev = this.sent.get(h);
      if (!prev) {
        this.markSent(h, text.length, `${path}:${text.split('\n').length} 行`);
        out[path] = text;
        continue;
      }
      const placeholder = this.placeholder(h, text, prev);
      // 关键：占位必须真的更短，否则"去重"反而让上下文变大。
      // 实测踩到过：100 字符的片段配 115 字符的占位，savedChars 变成负数——
      // 记账符号错了会让人以为在省，其实在亏。所以这里比较后决定是否替换。
      if (placeholder.length < text.length) {
        out[path] = placeholder;
        this.stats.savedChars += text.length - placeholder.length;
        this.stats.repeats++;
      } else {
        out[path] = text;
      }
    }
    return out;
  }

  /** 占位要短，但必须带上"要不要展开"所需的判断依据：长度 + 来源 + 首行。 */
  private placeholder(h: string, text: string, prev: { meta: string; turn: number }): string {
    const firstLine = (text.split('\n')[0] ?? '').trim();
    return `<<ref:${h} ${text.length}c ${prev.meta} 第${prev.turn}轮 首行:${firstLine.slice(0, 40)}>>`;
  }

  antiPattern(kind: string): void {
    this.stats.antiPatterns[kind] = (this.stats.antiPatterns[kind] ?? 0) + 1;
  }

  /**
   * coverage_gap 事件（03 §8.3）：按 tool 聚合"图在这类问题上不够用"的次数。
   * 不止是计数——它要能回答"该补哪个 Framework Pack / 哪个语言解析"，
   * 所以同时保留 unresolved 的峰值。
   */
  coverageGap(gap: { tool?: string; unresolved: number; dynamicHops: number }): void {
    const key = gap.tool ?? 'unknown';
    const cur = this.stats.coverageGaps[key] ?? { count: 0, maxUnresolved: 0, maxDynamicHops: 0 };
    cur.count++;
    cur.maxUnresolved = Math.max(cur.maxUnresolved, gap.unresolved);
    cur.maxDynamicHops = Math.max(cur.maxDynamicHops, gap.dynamicHops);
    this.stats.coverageGaps[key] = cur;
  }

  snapshot(): LedgerStats {
    return { ...this.stats, antiPatterns: { ...this.stats.antiPatterns }, coverageGaps: { ...this.stats.coverageGaps } };
  }
}