#!/usr/bin/env node
// 变异筛选：确认 fixture 里的每个 bug 都真的能被测试检出。
//
// 为什么必须先跑：16 章在真实仓库上筛出过 65% 的变异是"注入后测试仍绿"。
// 没有判定力的任务会让实验数据变成噪声——失败不是"agent 不行"，而是"这个点没测"。
// 这个脚本本身就是证据：任何人可以复跑，看到 8/8。
//
// 用法：node tools/verify-mutants.mjs
import { MODULES } from './fixture-hetero.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { sh } from './lib.mjs';

const results = [];
for (const [name, m] of Object.entries(MODULES)) {
  const root = mkdtempSync(join(tmpdir(), `vm-${name}-`));
  // 从测试的 import 反推源文件路径（唯一真相，避免我猜路径猜错）
  const imp = /from '\.\.\/src\/([^']+)'/.exec(m.test)?.[1];
  if (!imp) { results.push({ name, ok: false, why: 'no import' }); continue; }
  const srcPath = join(root, 'src', imp);
  mkdirSync(dirname(srcPath), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"name":"x","type":"module"}');
  writeFileSync(join(root, `test/${name}.test.ts`), m.test);

  const run = () => {
    const r = sh('node --test test/*.test.ts 2>&1 | tail -6', root);
    return /ℹ fail 0/.test(r.out) && /ℹ pass [1-9]/.test(r.out);
  };
  writeFileSync(srcPath, m.fixed);
  const greenFixed = run();
  writeFileSync(srcPath, m.buggy);
  const redBuggy = !run();
  results.push({ name, greenFixed, redBuggy, ok: greenFixed && redBuggy });
  rmSync(root, { recursive: true, force: true });
}
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name.padEnd(10)} 修复后绿:${r.greenFixed} 注入后红:${r.redBuggy}`);
const ok = results.filter(r=>r.ok).length;
console.log(`\n可区分: ${ok}/${results.length}`);
// 有不可区分的变异就退出码 1：不能让无判定力的任务悄悄进实验
process.exit(ok === results.length ? 0 : 1);
