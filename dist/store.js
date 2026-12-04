// 持久化（02 §11）：`.modou/modou.db`（SQLite）。
//
// 只做当前真正有写入者的表，不预建 02 §11 列的全部 11 张表——
// 没有写入者的表会在三个月后变成"看起来设计好了其实没人用"的死结构。
//
// 现在有的写入者：
//   coverage_gaps  ← tools.ts 的 R4 自检（03 §8.3 要求落库成为 pack 的迭代输入）
//   anti_patterns  ← R2（图查完又 grep 复核）
//   turns          ← 会话轮次（observe 用）
//   tool_calls     ← 工具调用明细（observe 用）
//
// 图数据不复制，只存 node_id/file/line 引用（02 §11）。
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
const SCHEMA = `
CREATE TABLE IF NOT EXISTS coverage_gaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tool TEXT NOT NULL,
  unresolved INTEGER NOT NULL,
  dynamic_hops INTEGER NOT NULL,
  file TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gaps_tool ON coverage_gaps(tool);
CREATE INDEX IF NOT EXISTS idx_gaps_at ON coverage_gaps(at);

CREATE TABLE IF NOT EXISTS anti_patterns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_anti_kind ON anti_patterns(kind);

CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id);

CREATE TABLE IF NOT EXISTS tool_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  name TEXT NOT NULL,
  ok INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  out_chars INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_calls_session ON tool_calls(session_id);
CREATE INDEX IF NOT EXISTS idx_calls_name ON tool_calls(name);

-- skill 触发记录（58 章）。为什么必须落库：56 章发现"skill 是否触发"
-- 完全不可观测——有/无 skill 两臂的 tool_calls 一模一样。
-- 加了 skill_use 工具后，证据包里有 skills_used，但 stats 里看不到，
-- 等于"记了但没人能查"（与 53 章问题二同一种"出口缺失"）。
CREATE TABLE IF NOT EXISTS skill_uses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  name TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skills_session ON skill_uses(session_id);
CREATE INDEX IF NOT EXISTS idx_skills_name ON skill_uses(name);
`;
/** 最小 Store。用 node:sqlite（Node ≥22.5 内置，无 native 编译）。 */
export class Store {
    db;
    stmts = new Map();
    constructor(db) { this.db = db; }
    static open(path) {
        mkdirSync(dirname(path), { recursive: true });
        // 顶层 import 是静态的，但 Store.open 只在真正需要落库时才被调用，
        // 所以 --version 路径依然不会付 sqlite 的加载成本。
        const db = new DatabaseSync(path);
        // 06 §5.2 的调优：WAL + 放宽同步（不追求断电零丢失，追求不阻塞）
        db.exec('PRAGMA journal_mode=WAL');
        db.exec('PRAGMA synchronous=NORMAL');
        db.exec(SCHEMA);
        return new Store(db);
    }
    stmt(sql) {
        let s = this.stmts.get(sql);
        if (!s) {
            s = this.db.prepare(sql);
            this.stmts.set(sql, s);
        }
        return s;
    }
    recordCoverageGap(row) {
        this.stmt('INSERT INTO coverage_gaps (tool, unresolved, dynamic_hops, file, at) VALUES (?, ?, ?, ?, ?)')
            .run(row.tool, row.unresolved, row.dynamicHops, row.file ?? null, row.at);
    }
    recordAntiPattern(kind, at = Date.now()) {
        this.stmt('INSERT INTO anti_patterns (kind, at) VALUES (?, ?)').run(kind, at);
    }
    /** 记录一次 skill 触发（58 章）。同一 skill 在一轮里多次声明只记一次由调用方保证。 */
    recordSkillUse(sessionId, name, at = Date.now()) {
        this.stmt('INSERT INTO skill_uses (session_id, name, at) VALUES (?, ?, ?)')
            .run(sessionId, name, at);
    }
    /** 按 skill 名统计触发次数（stats 用）。 */
    skillUseStats() {
        return this.db.prepare('SELECT name, COUNT(*) AS n FROM skill_uses GROUP BY name ORDER BY n DESC').all();
    }
    recordTurn(r) {
        this.stmt('INSERT INTO turns (session_id, turn, model, input_tokens, output_tokens, at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(r.sessionId, r.turn, r.model ?? null, r.inputTokens, r.outputTokens, r.at ?? Date.now());
    }
    recordToolCall(r) {
        this.stmt('INSERT INTO tool_calls (session_id, turn, name, ok, ms, out_chars, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(r.sessionId, r.turn, r.name, r.ok ? 1 : 0, r.ms, r.outChars, r.at);
    }
    /** 按 tool 聚合缺口：这是 pack 迭代要看的视图（03 §8.3）。 */
    gapSummary() {
        return this.stmt(`SELECT tool, COUNT(*) AS count,
      MAX(unresolved) AS maxUnresolved, MAX(dynamic_hops) AS maxDynamicHops
      FROM coverage_gaps GROUP BY tool ORDER BY count DESC`).all();
    }
    /** 工具调用统计：p50/p95 耗时与失败率（observe 用）。 */
    toolStats() {
        const rows = this.stmt(`SELECT name, COUNT(*) AS calls, SUM(ok=0) AS fails, ms FROM tool_calls GROUP BY name`).all();
        // p50/p95 需要逐行，SQLite 没有内置分位数，这里单独查
        return rows.map((r) => {
            const all = this.stmt('SELECT ms FROM tool_calls WHERE name = ? ORDER BY ms').all(r.name);
            const q = (p) => all.length ? all[Math.min(all.length - 1, Math.floor(all.length * p))].ms : 0;
            return { name: r.name, calls: r.calls, failRate: r.calls ? +(r.fails / r.calls).toFixed(3) : 0, p50ms: q(0.5), p95ms: q(0.95) };
        }).sort((a, b) => b.calls - a.calls);
    }
    close() { try {
        this.db.close();
    }
    catch { /* 已关闭 */ } }
}
