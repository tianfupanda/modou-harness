// tools/lib.mjs 的类型声明（仅 .mjs 运行时实现，TS 侧只需要签名）
export function sh(cmd: string, cwd?: string, timeoutMs?: number): { code: number; out: string };
export function verdict(passed: number, total: number, threshold: number): {
  meets: boolean;
  reason: 'NO_VALID_SAMPLES' | 'MET' | 'BELOW_THRESHOLD';
  detail: string;
};
