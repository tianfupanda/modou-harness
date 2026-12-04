// 长任务的磁盘状态（12 §5.2/§5.3）。
//
// 唯一原则：**状态只在磁盘**。kill -9 之后由另一个进程接管，不猜、不重放副作用。
// 三件东西：state.json（原子替换）、events.jsonl（只追加 + fdatasync）、torn-tail 截断。
//
// 刻意不做的：不做分布式、不做多 writer。flock 保证同名 run 只有一个 writer。
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export interface RunState {
  runId: string;
  goal: string;
  /**
   * 里程碑契约（12 §5.1）。`intent` 是"这一步要做什么"，`accept` 是"怎么验"。
   *
   * **`intent` 是执行器的输入**：没有它，LongRun 只能验不能跑，
   * 阶段 1 的 A/B 配对就无从谈起（B 臂会退化成"只验收已有代码"）。
   * 旧 run 的 state.json 里没有这个字段，读出来是 undefined——
   * 此时 step() 拒绝执行但允许纯验收，不硬造内容。
   */
  milestones: Array<{
    id: string;
    intent?: string;
    accept: string[];
    status: 'pending' | 'done' | 'failed';
    /** 单里程碑预算（12 §5.1）；缺省用 run 级预算均摊 */
    budget?: { tokens: number; minutes: number };
  }>;
  /** 单调递增：resume 会 +1，旧 epoch 的写入一律拒绝（12 §5.9） */
  epoch: number;
  currentRef: string | null;
  budget: { tokens: number; minutes: number };
  updatedAt: string;
  /**
   * 必须跨压缩保住的事实（12 §5.4）。goal 与 milestones 之外的约束/接口/坑。
   *
   * 为什么必须落盘在这里：这些事实不能只存在于对话历史里——压缩器最先删的
   * 就是这类"看起来不紧急"的条目。存进 state 后每轮从它重建注入块，
   * 压缩器删什么都无所谓。
   *
   * 可选：旧 run 没有这个字段，读出来是 undefined，注入块只用 goal/milestones。
   */
  facts?: Array<{ id: string; kind: 'goal' | 'constraint' | 'interface' | 'pitfall'; text: string }>;
}

export interface JournalEvent {
  seq: number;
  ts: string;
  step_id: string;
  kind: 'intent' | 'result' | 'usage' | 'epoch' | 'stop';
  input_hash?: string;
  output_hash?: string;
  env_hash?: string;
  side_effects?: string[];
  failure_class?: string;
  note?: string;
}

export class JournalError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export class RunDir {
  readonly dir: string;
  private constructor(dir: string) { this.dir = dir; }

  static at(root: string, runId: string): RunDir {
    const dir = join(root, '.run', runId);
    return new RunDir(dir);
  }

  /**
   * 新建一个 run。
   *
   * **不覆盖已存在的 run**（53 章）：`mkdirSync(recursive)` 在目录已存在时不报错，
   * `writeStateAtomic` 会直接把 state 覆盖掉。实测后果：
   *   - 上一次的失败轨迹从 state.json 里消失（事件日志还在，两者不一致）
   *   - resume 重放时把那条失败记录当成已完成
   * 所以默认拒绝；要重跑同一个 id 得显式传 `allowReuse`（CLI 用 `--reuse`）。
   */
  static create(
    root: string, runId: string, goal: string,
    milestones: RunState['milestones'], budget: RunState['budget'],
    opts: { allowReuse?: boolean } = {},
  ): RunDir {
    const rd = RunDir.at(root, runId);
    if (!opts.allowReuse && rd.exists()) {
      throw new JournalError(
        'RUN_EXISTS',
        `run ${runId} 已存在（${rd.dir}）。要重跑请换一个 runId，或加 --reuse 明确覆盖。`
        + '覆盖会丢失上一次的 state.json 与检查点。',
      );
    }
    mkdirSync(rd.dir, { recursive: true });
    const state: RunState = {
      runId, goal, milestones: milestones.map(m => ({ ...m, status: m.status ?? 'pending' })),
      epoch: 0, currentRef: null, budget, updatedAt: new Date().toISOString(),
    };
    rd.writeStateAtomic(state);
    return rd;
  }

  get statePath(): string { return join(this.dir, 'state.json'); }
  get eventsPath(): string { return join(this.dir, 'events.jsonl'); }
  get lockPath(): string { return join(this.dir, 'lock'); }
  get artifactsDir(): string { return join(this.dir, 'artifacts'); }

  exists(): boolean { return existsSync(this.statePath); }

  /**
   * 原子写：先写 tmp 再 rename。**必须 fsync 目录**，否则 rename 本身可能还在页缓存里，
   * 断电后 state.json 会消失——那正是"崩溃即丢状态"。
   */
  writeStateAtomic(state: RunState): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.statePath}.tmp-${process.pid}`;
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, JSON.stringify(state, null, 2) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, this.statePath);
    // 目录 fsync：保证 rename 落地
    try {
      const dfd = openSync(this.dir, 'r');
      try { fsyncSync(dfd); } finally { closeSync(dfd); }
    } catch { /* 某些平台不支持目录 fsync，退化为尽力而为 */ }
  }

  readState(): RunState {
    if (!this.exists()) throw new JournalError('NO_STATE', `状态文件不存在：${this.statePath}`);
    return JSON.parse(readFileSync(this.statePath, 'utf8')) as RunState;
  }

  /** 追加一条事件并 fdatasync。返回写入的 seq。 */
  append(ev: Omit<JournalEvent, 'seq' | 'ts'>): JournalEvent {
    const last = this.lastEvent();
    const full: JournalEvent = { ...ev, seq: (last?.seq ?? 0) + 1, ts: new Date().toISOString() };
    mkdirSync(this.dir, { recursive: true });
    const fd = openSync(this.eventsPath, 'a');
    try {
      writeSync(fd, JSON.stringify(full) + '\n');
      fsyncSync(fd);       // 不 fsync 的话 kill -9 会丢掉最后几条，resume 就无法判断做到哪
    } finally { closeSync(fd); }
    return full;
  }

  lastEvent(): JournalEvent | null {
    const all = this.readEvents();
    return all.length ? all[all.length - 1] : null;
  }

  /**
   * 读事件，**丢弃最后一条不完整行**（torn tail）。
   * 与 DSH 的 truncateTornTail 行为一致（12 §5.3）。
   * 注意：只有"缺少换行符"才算截断；ENOSPC/EIO 这类写失败必须原样抛出，
   * 不能被当成"尾部不完整"而静默丢掉数据。
   */
  readEvents(): JournalEvent[] {
    if (!existsSync(this.eventsPath)) return [];
    const raw = readFileSync(this.eventsPath, 'utf8');
    if (!raw) return [];
    const lines = raw.split('\n');
    // 末尾若不以 \n 结尾，最后一段是半行
    const complete = raw.endsWith('\n') ? lines.slice(0, -1) : lines.slice(0, -1);
    const out: JournalEvent[] = [];
    for (const [i, line] of complete.entries()) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); }
      catch {
        // 中间行损坏 = 真正的数据损坏，不是 torn tail，必须报错而不是静默跳过
        throw new JournalError('CORRUPT_EVENT', `第 ${i + 1} 行无法解析，事件日志已损坏（不是尾部截断）`);
      }
    }
    return out;
  }

  /** 校验 seq 连续。不连续说明有事件丢失，resume 必须拒绝而非猜测。 */
  assertSeqContiguous(): void {
    const evs = this.readEvents();
    for (let i = 0; i < evs.length; i++) {
      if (evs[i].seq !== i + 1) {
        throw new JournalError('SEQ_GAP', `事件 seq 不连续：第 ${i + 1} 条是 ${evs[i].seq}，应为 ${i + 1}`);
      }
    }
  }

  /** 截掉尾部不完整的半行（torn tail），返回截掉了多少字节。 */
  truncateTornTail(): { truncated: boolean; removedBytes: number } {
    if (!existsSync(this.eventsPath)) return { truncated: false, removedBytes: 0 };
    const size = statSync(this.eventsPath).size;
    if (!size) return { truncated: false, removedBytes: 0 };
    const buf = Buffer.alloc(size);
    const fd = openSync(this.eventsPath, 'r');
    try { readSync(fd, buf, 0, size, 0); } finally { closeSync(fd); }
    if (buf[size - 1] === 0x0a) return { truncated: false, removedBytes: 0 };
    const idx = buf.lastIndexOf(0x0a);
    const keep = idx + 1;                       // 0 表示整文件没有换行
    writeFileSync(this.eventsPath, buf.subarray(0, keep));
    return { truncated: true, removedBytes: size - keep };
  }

  /**
   * 单 writer 锁（flock 语义）。用 O_EXCL 创建锁文件：
   * 进程死掉后文件会残留，所以锁里记录 pid，resume 时检查 pid 是否还活着。
   * 不做"自动删别人的锁"——那会在真正的并发下变成两个 writer。
   */
  acquireLock(): void {
    mkdirSync(this.dir, { recursive: true });
    try {
      writeFileSync(this.lockPath, String(process.pid), { flag: 'wx' });
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(this.lockPath, 'utf8').trim());
      if (pid && pidAlive(pid)) {
        throw new JournalError('LOCKED', `另一个进程（pid ${pid}）正在跑这个 run，不做并发写。`);
      }
      // 持锁进程已死：接管（这正是 kill -9 后的正常路径）
      writeFileSync(this.lockPath, String(process.pid));
    }
  }

  releaseLock(): void {
    try { unlinkSync(this.lockPath); } catch { /* 已不存在 */ }
  }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e: any) { return e.code === 'EPERM'; }   // EPERM = 存在但无权限，仍算活着
}