// 评测脚本共用的 shell 执行器。
//
// 存在的理由：这套脚本里出现过两次同类事故——
//   1) `vitest ... | tail -30` 的退出码来自 tail，失败的测试被判成通过；
//   2) `find ... | wc -l` 在 find 失败时仍输出 0，得到错误的行数。
// 两者都是"管道掩盖了上游失败"。所以在唯一入口处强制 pipefail，
// 而不是指望每个调用点都记得自己加。
import { execSync, spawnSync } from 'node:child_process';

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

/**
 * Wilson 95% 置信区间（比例的小样本标准做法）。
 *
 * 为什么不用正态近似：n 小时它给出的区间会越过 [0,1]（3/3 时上界 >1），
 * 而且 0/n 和 n/n 的区间宽度会退化为 0——正好是最需要区间的时候最失真。
 *
 * 已用教科书值校验：wilson(3,3) = [0.439, 1]、wilson(7,7) = [0.646, 1]。
 * @returns {[number, number] | null} 0 个样本时返回 null（不假装知道）
 */
export function wilson95(k, n) {
  if (!n || n <= 0) return null;
  const z = 1.959963984540054;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const s = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [+((c - s) / d).toFixed(3), +((c + s) / d).toFixed(3)];
}

/**
 * 一次给全"比例"该有的三个东西：点估计、置信区间、达标判定。
 *
 * 为什么统一：这三个数散在各脚本里曾导致同一个实验在不同脚本里报不同的结论
 * （m1-eval 报裸比例无 CI，m1-real-eval 报 Wilson——读者无从判断哪个可信）。
 * 统计口径必须是单一来源，否则"数字不一致"会被误读成"实现退化"。
 *
 * **点估计和判定是两回事，不能只看 rate 就下结论**：
 *   rate=1.0 (n=3)  → CI 下界 0.44，说明"没观察到失败"远不等于"稳定"
 *   rate=1.0 (n=40) → CI 下界 0.91，这才接近可信
 * 所以返回值里同时给 wilson95，并且 `smallSample` 明确标出 n<10 的情况。
 *
 * @param {number} k 成功数
 * @param {number} n 有效样本数（已剔除 skip）
 * @param {number} threshold 通过率门槛
 */
export function proportion(k, n, threshold) {
  const v = verdict(k, n, threshold);
  const ci = wilson95(k, n);
  return {
    passed: k,
    total: n,
    rate: n > 0 ? +(k / n).toFixed(3) : null,
    wilson95: ci,
    threshold,
    meets: v.meets,
    verdict: v.reason,
    detail: v.detail,
    // 样本太少时点估计不可用于对外声称。10 是经验值：
    // n=10 时 100% 的 Wilson 下界约 0.72，勉强能说"大概率"。
    smallSample: n > 0 && n < 10,
    ...(n > 0 && n < 10 ? { caution: `n=${n} 太小，点估计 ${k}/${n} 不足以支撑"稳定"的结论` } : {}),
  };
}

/**
 * 执行命令，**参数以数组传入，不经过 shell**。
 *
 * 为什么必须有这个：`sh()` 会把整条命令交给 bash，于是 prompt 里的
 * 反引号、$()、引号都会被 shell 解释。实测事故：
 *   模型 prompt 里有 `node test.js`（反引号），经 sh() 后被 bash 当成命令替换，
 *   prompt 内容被破坏，A 臂调用直接失败（40 章 1/3 数据因此作废）。
 *
 * **凡是把外部文本（prompt、文件路径、用户输入）作为参数的调用，都该用这个。**
 * 只有需要管道/重定向/glob 时才用 sh()。
 *
 * @param {string} file 可执行文件
 * @param {string[]} args 参数数组（原样传给进程，不解析）
 * @param {{cwd?: string, timeoutMs?: number, input?: string}} [opts]
 */
export function exec(file, args, opts = {}) {
  const { cwd, timeoutMs = 300000, input, env } = opts;
  try {
    const r = spawnSync(file, args, {
      cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      timeout: timeoutMs, maxBuffer: 32 << 20, input,
      // env 是**追加**而不是替换：调用方只想加一两个实验开关，
      // 不该因此丢掉 PATH / MODOU_* 等继承来的变量。
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    // **stdout 与 stderr 必须分开返回。**
    // 合并会让 `--json` 模式的输出带上尾部杂质（如 CLI 的"证据包：<path>"走 stderr），
    // 于是 JSON.parse 失败、usage 恒为 null。实测 40 章 1/3 的数据因此作废。
    // 调用方要 stdout 就取 .out，要诊断就取 .err。
    return {
      code: r.status ?? 1,
      out: String(r.stdout ?? ''),
      err: String(r.stderr ?? ''),
      // 兼容旧调用点：既有代码期望 out 同时含 stderr 的错误信息
      all: `${r.stdout ?? ''}${r.stderr ?? ''}`,
    };
  } catch (e) {
    return { code: 1, out: String(e?.message ?? e) };
  }
}
