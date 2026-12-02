// tools/lib.mjs 的类型声明（仅 .mjs 运行时实现，TS 侧只需要签名）
export function sh(cmd: string, cwd?: string, timeoutMs?: number): { code: number; out: string };
/** 数组传参，不经 shell；env 是追加而非替换 */
export function exec(file: string, args: string[], opts?: { cwd?: string; timeoutMs?: number; input?: string; env?: Record<string, string> }): { code: number; out: string; err: string; all: string };
export function verdict(passed: number, total: number, threshold: number): {
  meets: boolean;
  reason: 'NO_VALID_SAMPLES' | 'MET' | 'BELOW_THRESHOLD';
  detail: string;
};

/** Wilson 95% 区间；0 样本返回 null（不假装知道） */
export function wilson95(k: number, n: number): [number, number] | null;

/** 比例的三件套：点估计 + 置信区间 + 达标判定 */
export function proportion(k: number, n: number, threshold: number): {
  passed: number;
  total: number;
  rate: number | null;
  wilson95: [number, number] | null;
  threshold: number;
  meets: boolean;
  verdict: 'NO_VALID_SAMPLES' | 'MET' | 'BELOW_THRESHOLD';
  detail: string;
  /** n < 10：点估计不足以支撑"稳定"的结论 */
  smallSample: boolean;
  caution?: string;
};
