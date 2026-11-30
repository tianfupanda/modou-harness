#!/usr/bin/env node
// 长任务预注册实验的样本量计算（零依赖，确定性；可复跑）
// 用法：node tools/power-longrun.mjs [--json]
// 口径：α=0.05 双侧、功效 0.80。
// 1) 非配对两比例：正态近似公式，n = (z_{1-α/2}+z_{1-β})²·[p0(1−p0)+p1(1−p1)]/Δ²
// 2) 配对 McNemar：精确二项检验（不用蒙特卡洛），对不一致对数 d~Bin(n, p01+p10)
//    做混合，拒绝域由 H0: π=0.5 的精确双侧二项检验给出（doubling the smaller tail）。

const Z = { a: 1.959963984540054, b: 0.8416212335729143 }; // 1-α/2, 1-β

function nPerArm(p0, p1, alpha = 0.05, power = 0.8) {
  const za = alpha === 0.05 ? Z.a : invNorm(1 - alpha / 2);
  const zb = power === 0.8 ? Z.b : invNorm(power);
  const d = Math.abs(p1 - p0);
  if (d === 0) return Infinity;
  return Math.ceil(((za + zb) ** 2) * (p0 * (1 - p0) + p1 * (1 - p1)) / (d * d));
}

// Acklam 逆正态，避免查表
function invNorm(p) {
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425; let q, r;
  if (p < pl) { q = Math.sqrt(-2 * Math.log(p)); return (((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1); }
  if (p > 1 - pl) { q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1); }
  q = p - 0.5; r = q * q;
  return (((((a[0]*r+a[1])*r+a[2])*r+a[3])*r+a[4])*r+a[5])*q / (((((b[0]*r+b[1])*r+b[2])*r+b[3])*r+b[4])*r+1);
}

function logBinom(n, k) { let s = 0; for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i); return s; }

function binomPmf(n, p) {
  const out = new Float64Array(n + 1);
  if (p <= 0) { out[0] = 1; return out; }
  if (p >= 1) { out[n] = 1; return out; }
  const lp = Math.log(p), lq = Math.log(1 - p);
  for (let k = 0; k <= n; k++) out[k] = Math.exp(logBinom(n, k) + k * lp + (n - k) * lq);
  return out;
}

// H0: π=0.5 的精确双侧拒绝域（doubling smaller tail）
function rejectMask(d, alpha) {
  const pmf = binomPmf(d, 0.5), cdf = new Float64Array(d + 1);
  let acc = 0;
  for (let k = 0; k <= d; k++) { acc += pmf[k]; cdf[k] = acc; }
  const mask = new Uint8Array(d + 1);
  for (let k = 0; k <= d; k++) {
    const lower = cdf[k], upper = 1 - (k > 0 ? cdf[k - 1] : 0);
    if (Math.min(1, 2 * Math.min(lower, upper)) <= alpha) mask[k] = 1;
  }
  return mask;
}

function mcnemarPower(n, p01, p10, alpha = 0.05) {
  const q = p01 + p10;
  if (q === 0) return 0;
  const pi = p10 / q;
  const mix = binomPmf(n, q);
  let power = 0;
  const cache = new Map();
  for (let d = 0; d <= n; d++) {
    if (mix[d] < 1e-14) continue;
    if (!cache.has(d)) cache.set(d, rejectMask(d, alpha));
    const mask = cache.get(d), alt = binomPmf(d, pi);
    let rp = 0;
    for (let k = 0; k <= d; k++) if (mask[k]) rp += alt[k];
    power += mix[d] * rp;
  }
  return power;
}

function minPairs(p01, p10, target = 0.8, alpha = 0.05, cap = 5000) {
  for (let n = 2; n <= cap; n++) if (mcnemarPower(n, p01, p10, alpha) >= target) return n;
  return null;
}

const unpaired = [
  [0.20, 0.30], [0.20, 0.35], [0.30, 0.40], [0.10, 0.20], [0.05, 0.10],
].map(([p0, p1]) => ({ p0, p1, delta: +(p1 - p0).toFixed(2), perArm: nPerArm(p0, p1) }));

const paired = [
  [0.10, 0.20], [0.05, 0.15], [0.20, 0.30],
].map(([p01, p10]) => {
  const n = minPairs(p01, p10);
  return { p01, p10, net: +(p10 - p01).toFixed(2), pairs: n, power: +mcnemarPower(n, p01, p10).toFixed(3) };
});

// 8h 任务按 40min/里程碑切分的数量（仅算术）
const milestones = [8, 16, 32].map((h) => ({ hours: h, m40: h * 60 / 40 }));

const out = { alpha: 0.05, power: 0.8, unpaired, paired, milestones };
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log('# 非配对两比例（α=0.05 双侧，功效 0.80）');
  for (const r of unpaired) console.log(`  p0=${r.p0} -> p1=${r.p1} (Δ=${r.delta}): n/臂=${r.perArm}`);
  console.log('# 配对 McNemar（精确二项检验）');
  for (const r of paired) console.log(`  p01=${r.p01}, p10=${r.p10} (净差 ${r.net}): 对=${r.pairs}, 功效=${r.power}`);
  console.log('# 里程碑数（40min/个）');
  for (const m of milestones) console.log(`  ${m.hours}h -> ${m.m40} 个`);
}
