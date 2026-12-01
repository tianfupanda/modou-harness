#!/usr/bin/env node
// 配对连续指标的功效分析，**含方差本身的不确定性**。
//
// 为什么需要单独一个工具：phase 1 的 n=57 来自 evidence/11 §6 的
// 「sdLog=1.087 → 检 1.5× 需 57/臂」。但那个 1.087 是从 **n=12 个配对样本**
// 估出来的，而 sd 的抽样分布是 χ²——n=12 时它自己的 95%CI 就有 2.4 倍宽。
//
// 把点估计直接代进样本量公式，等于假设"方差已知"。n=12 时这个假设不成立。
// 实测后果：sd 真值若取上界，n=57 的功效只有 0.382，不到要的 0.80。
//
// 本工具输出三种口径，**并明确哪一个该用**：
//   optimistic  sd 取点估计        —— 原始设计用的就是这个
//   conservative sd 取 χ² 上界     —— 不知道真方差时的稳妥选择
//   average      对 sd 的后验做混合 —— 折中
//
// 用法：
//   node tools/power-continuous.mjs                       # 默认 sdLog=1.087, n=12
//   node tools/power-continuous.mjs --sd 1.087 --n 12 --ratio 1.5
import { writeFileSync } from 'node:fs';

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const SD = Number(arg('--sd', 1.087));
const NOBS = Number(arg('--n', 12));          // 估 sd 用的样本数
const RATIO = Number(arg('--ratio', 1.5));    // 要检测的倍数
const ALPHA = Number(arg('--alpha', 0.05));
const POWER = Number(arg('--power', 0.8));
const JSON_OUT = arg('--json', null);

const ZA = 1.959963984540054;
// 反查标准正态分位：用二分法而不是近似式，功效计算要求精度
function invNorm(p) {
  let lo = -10, hi = 10;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (normCdf(mid) < p) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
function normCdf(x) {
  // Φ(x) = ½·erfc(−x/√2)，erfc 用 Numerical Recipes 的有理逼近（相对误差 <1.2e-7）。
  //
  // **必须除以 √2**：我第一版漏了这一步，得到 Φ(1.96)=0.997（应为 0.975），
  // 于是把 n 从 57 算成了 47。这种错很隐蔽——数字看起来"合理"，只是偏了 20%。
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * z);
  const erfc = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196
    + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398
    + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? 1 - erfc / 2 : erfc / 2;
}

/** 配对连续指标所需样本量：n = (z_α/2 + z_β)² · σ² / (ln ratio)² */
const requiredN = (sd) => Math.ceil(((ZA + invNorm(POWER)) ** 2 * sd * sd) / (Math.log(RATIO) ** 2));

/** 给定 n 与真实 sd 的反向功效：功率 = P(Z > z_α) + P(Z < -z_α)，Z ~ N(λ,1) */
const powerAt = (n, sd) => {
  const lam = Math.sqrt(n) * Math.log(RATIO) / sd;
  return normCdf(lam - ZA) + normCdf(-lam - ZA);
};

// sd 的 95%CI：sd·sqrt(df/χ²)，df=n-1
// χ² 分位数用 Wilson–Hilferty 近似：χ²_p ≈ df·(1 - 2/(9df) + z_p·sqrt(2/(9df)))³
function chi2Quantile(df, p) {
  const z = invNorm(p);
  const t = 1 - 2 / (9 * df) + z * Math.sqrt(2 / (9 * df));
  return df * t * t * t;
}
const df = Math.max(1, NOBS - 1);
const sdLo = SD * Math.sqrt(df / chi2Quantile(df, 0.975));
const sdHi = SD * Math.sqrt(df / chi2Quantile(df, 0.025));

// 对 sd 做混合：sd² 的后验近似为 df·s²/χ²_df，等价于 sd 服从 scaled-χ 分布。
// 离散近似：在 sd 的 CI 上按若干分位点加权（等权近似，标注为近似）。
const GRID = 41;
const grid = Array.from({ length: GRID }, (_, i) => {
  const p = 0.025 + (0.95 * i) / (GRID - 1);
  return { sd: SD * Math.sqrt(df / chi2Quantile(df, 1 - p)), w: 1 };
});
const wsum = grid.reduce((a, g) => a + g.w, 0);

const nOpt = requiredN(SD);
const nCons = requiredN(sdHi);

const out = {
  schema: 'modou/power-continuous/v1',
  input: { sd_log: SD, sd_sample_size: NOBS, ratio: RATIO, alpha: ALPHA, target_power: POWER },
  // 核心：sd 自己也有区间。把点估计当已知量是 n=12 时站不住脚的假设。
  sd_ci95: { low: +sdLo.toFixed(4), high: +sdHi.toFixed(4), ratio: +(sdHi / sdLo).toFixed(3) },
  required_n: {
    // 原设计的口径（sd 当已知）
    optimistic: { sd: +SD.toFixed(4), n: nOpt },
    // 稳妥口径（sd 取 χ² 上界）—— 不知道真方差时该用这个
    conservative: { sd: +sdHi.toFixed(4), n: nCons },
    // 对 sd 的不确定性做混合后的功效，以及达到目标功效所需的 n
    averaged: (() => {
      for (let n = 2; n <= 5000; n++) {
        const pw = grid.reduce((a, g) => a + g.w * powerAt(n, g.sd), 0) / wsum;
        if (pw >= POWER) return { n, power: +pw.toFixed(3) };
      }
      return null;
    })(),
  },
  // 关键的反向问题：如果按原设计跑 n=57，真实 sd 是别的时候功效多少
  power_of_optimistic_n: grid
    .filter((_, i) => i % 8 === 0)
    .map(g => ({ sd: +g.sd.toFixed(3), power: +powerAt(nOpt, g.sd).toFixed(3) })),
  verdict: (() => {
    const pwAtOpt = powerAt(nOpt, SD);
    const pwAtHigh = powerAt(nOpt, sdHi);
    if (sdHi / sdLo > 1.5 && pwAtHigh < POWER - 0.1) {
      return `方差本身不确定（CI 宽度 ${(sdHi / sdLo).toFixed(2)}×），按点估计定的 n=${nOpt} `
        + `在 sd 取上界时功效仅 ${pwAtHigh.toFixed(2)}。若无法缩小 sd 的不确定性，应用 n=${nCons}`;
    }
    return `方差足够确定（CI 宽度 ${(sdHi / sdLo).toFixed(2)}×），n=${nOpt} 可用`;
  })(),
};

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');
process.stdout.write(JSON.stringify(out, null, 2) + '\n');