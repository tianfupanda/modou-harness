// 评测脚本共用的 shell 执行器。
//
// 存在的理由：这套脚本里出现过两次同类事故——
//   1) `vitest ... | tail -30` 的退出码来自 tail，失败的测试被判成通过；
//   2) `find ... | wc -l` 在 find 失败时仍输出 0，得到错误的行数。
// 两者都是"管道掩盖了上游失败"。所以在唯一入口处强制 pipefail，
// 而不是指望每个调用点都记得自己加。
import { execSync } from 'node:child_process';

/**
 * 执行命令，返回 {code, out}。管道中任一环节失败都会体现在 code 上。
 * @param {string} cmd
 * @param {string} [cwd]
 * @param {number} [timeoutMs]
 */
export function sh(cmd, cwd, timeoutMs = 300000) {
  try {
    return {
      code: 0,
      out: execSync(`set -o pipefail; ${cmd}`, {
        cwd, encoding: 'utf8', stdio: 'pipe', timeout: timeoutMs, maxBuffer: 32 << 20, shell: '/bin/bash',
      }),
    };
  } catch (e) {
    return { code: e.status ?? 1, out: String(e.stdout ?? '') + String(e.stderr ?? '') };
  }
}

/**
 * 判定"评测是否有结论"。空集（0 个有效样本）永远不能算通过——
 * 空真（0/0）是最危险的假绿：它让一次什么都没测的实验看起来像成功。
 * @param {number} passed
 * @param {number} total 有效样本数（已剔除 skip）
 * @param {number} threshold 通过率门槛，如 0.8
 */
export function verdict(passed, total, threshold) {
  if (!total || total <= 0) {
    return { meets: false, reason: 'NO_VALID_SAMPLES', detail: '没有有效样本，实验无结论（0/0 不算通过）' };
  }
  const need = Math.ceil(total * threshold);
  return { meets: passed >= need, reason: passed >= need ? 'MET' : 'BELOW_THRESHOLD', detail: `${passed}/${total} 需 ≥${need}` };
}
