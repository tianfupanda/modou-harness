#!/usr/bin/env node
// 设计文档一致性检查（零依赖）。用法：node tools/check-consistency.mjs
// 失败即退出码 1。规则来自 docs/10 §5.4 与 docs/11：同一指标只允许一个值、周数求和、预算乘积。
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const DOCS = 'docs';
const files = readdirSync(DOCS).filter(f => /^0\d-.*\.md$/.test(f)).sort();
const read = f => readFileSync(join(DOCS, f), 'utf8');
const text = Object.fromEntries(files.map(f => [f, read(f)]));
const all = Object.entries(text).map(([f, t]) => ({ f, t }));

const failures = [];
const ok = [];
function check(name, fn) {
  try { const r = fn(); if (r === true) ok.push(name); else failures.push(name + ' → ' + r); }
  catch (e) { failures.push(name + ' → ' + e.message); }
}
// 行级扫描：允许在"删除/旧/不再/撤回/曾"语境里出现旧值（修订记录性质）
const isHistorical = line => /(删除|旧|不再|撤回|曾|原\)|作废|改自)/.test(line);
function scan(re, label, allow = []) {
  const hits = [];
  for (const { f, t } of all) {
    t.split('\n').forEach((line, i) => {
      const m = line.match(re);
      if (m && !isHistorical(line) && !allow.some(a => line.includes(a))) hits.push(`${f}:${i + 1} ${line.trim().slice(0, 90)}`);
    });
  }
  return hits.length ? hits.join(' | ') : true;
}

check('里程碑周数求和 = 15（docs/08）', () => {
  const t = text['08-roadmap.md'] || '';
  const nums = [...t.matchAll(/^###\s*M[0-5][^\n]*?（(\d+)\s*周）/gm)].map(m => +m[1]);
  if (nums.length === 0) return '未解析到 M0–M5 周数行';
  const sum = nums.reduce((a, b) => a + b, 0);
  return sum === 15 ? true : `求和 ${sum}（${nums.join('+')}）≠ 15`;
});
check('文档承诺 15 周基线 / 18 含 M6 / 22 含缓冲', () => {
  const bad = ['00-executive-summary.md', '08-roadmap.md'].filter(f => !(text[f] || '').includes('15 周'));
  const miss = ['00-executive-summary.md', '08-roadmap.md'].filter(f => !((text[f] || '').includes('18 周') && (text[f] || '').includes('22 周')));
  return bad.length === 0 && miss.length === 0 ? true : `缺少 15 周: ${bad.join(',')}; 缺 18/22 周: ${miss.join(',')}`;
});
check('旧"12–13 周"已清除', () => scan(/12[–-]13\s*周/, '周数'));
check('旧"读取 −60%"已清除', () => scan(/读取\s*[−-]\s*60%|文件读取[^\n]{0,12}[−-]60%/, '读取'));
check('旧"grep −50%"已清除', () => scan(/grep[^\n]{0,12}[−-]\s*50%/, 'grep'));
check('旧"token −35% / 成本 −30%"已清除', () => scan(/token\s*[−-]\s*35%|成本\s*[−-]\s*30%/, 'token/cost'));
check('旧"$0.50/任务"已清除', () => scan(/\$0\.50/, '单价', ['不设单价承诺', '不承诺']));
check('旧"N=4"抽样已清除', () => scan(/N\s*=\s*4\b/, 'N=4'));
check('旧"索引峰值 ≤400MB"已清除', () => scan(/峰值[^\n]{0,12}400\s*MB/, '峰值'));
check('旧 p95 四值（120/150/200/300）已清除', () => scan(/p95[^\n]{0,14}(120|150|200|300)\s*ms/, 'p95'));
check('延迟三档在 00/03/06 同时出现', () => {
  const need = ['进程内', '工具往返', 'CLI 端到端'];
  const bad = ['00-executive-summary.md', '03-code-graph-integration.md', '06-performance-budget.md']
    .filter(f => need.some(n => !(text[f] || '').includes(n)));
  return bad.length ? `缺档位: ${bad.join(',')}` : true;
});
check('p95 值只允许 {10,50,80,400} ms', () => {
  const hits = [];
  for (const { f, t } of all) {
    for (const m of t.matchAll(/p95[^\n]{0,12}≤\s*(\d+)\s*ms/g)) {
      if (![10, 50, 80, 400].includes(+m[1])) hits.push(`${f}: p95 ≤ ${m[1]}ms`);
    }
  }
  return hits.length ? hits.join(' | ') : true;
});
check('索引峰值 = 1.5GB（06 且 ≤400MB 不再出现）', () => {
  const t = text['06-performance-budget.md'] || '';
  return /1\.5\s*GB/.test(t) ? true : '06 未写 1.5GB';
});
check('索引库体积预算 ≤10× 源码（06）', () => {
  return (text['06-performance-budget.md'] || '').includes('10×') ? true : '06 未写 10×';
});
check('skill 数 = 11 且不再写 9 个', () => {
  // 只拦**肯定性陈述**（"内置 9 个 skill"），不拦否定性描述（"9 个 skill 里 8 个没写"）。
  // 60 章在 05 里补了实现状态说明，其中一句"下表列的 9 个 skill 里 8 个没写"
  // 被旧正则误伤 —— 判据要落在"声称有多少"，不是"出现过这个数字"。
  const bad9 = ['00-executive-summary.md', '05-skill-system.md', '08-roadmap.md'].filter(f => {
    const t = text[f] || '';
    return /(?:内置|默认|共)\s*9\s*个\s*skill/.test(t);
  });
  if (bad9.length) return '仍有 9 个: ' + bad9.join(',');
  // 05 章在 60 章改成"计划 11 个 / 实际 vendor 15 个，两者关系见 §3.4"。
  // 这里守的是"不能退回旧的 9 个"，不是"必须写死 11 个"——
  // 只认 11 会让 §3.4 的 15 个变成违规，那是把描述当判据。
  return /11\s*个/.test(text['05-skill-system.md'] || '') ? true : '05 未写 11 个';
});
check('注入策略 = 去污+告警 且 --strict 阻断（02/09）', () => {
  const bad = ['02-architecture.md', '09-risks-and-open-questions.md'].filter(f => {
    const t = text[f] || '';
    return !(t.includes('去污') && t.includes('--strict'));
  });
  return bad.length ? '缺策略: ' + bad.join(',') : true;
});
check('主指标 = 读入 token −30% 且 n≥57（00/06/08）', () => {
  const bad = ['00-executive-summary.md', '06-performance-budget.md', '08-roadmap.md'].filter(f => {
    const t = text[f] || '';
    return !(t.includes('−30%') && t.includes('57'));
  });
  return bad.length ? '缺主指标: ' + bad.join(',') : true;
});
check('图谱检索工具数 = 8（00/03/README 一致）', () => {
  const rd = readFileSync('README.md', 'utf8');
  const bad = [];
  if (!/8\s*个图谱检索工具/.test(text['00-executive-summary.md'] || '')) bad.push('00');
  if (!/8\s*个/.test(text['03-code-graph-integration.md'] || '')) bad.push('03');
  if (!/8\s*个图谱检索工具/.test(rd)) bad.push('README');
  const stale = scan(/5\s*个检索工具/, '工具数');
  return bad.length || stale !== true ? '不一致: ' + bad.join(',') + ' ' + (stale === true ? '' : stale) : true;
});
check('无临时标记 CANON / 裸 "10b §"', () => {
  const hits = [];
  for (const { f, t } of all) t.split('\n').forEach((l, i) => {
    if (/CANON/.test(l)) hits.push(`${f}:${i + 1} CANON`);
    if (/(?<!evidence\/)10b §/.test(l)) hits.push(`${f}:${i + 1} 10b`);
  });
  const rd = readFileSync('README.md', 'utf8');
  if (/CANON/.test(rd) || /(?<!evidence\/)10b §/.test(rd)) hits.push('README');
  return hits.length ? hits.join(' | ') : true;
});
check('"03 §12" 误引已清除（WASM 附录应为 §15）', () => {
  const hits = [];
  for (const { f, t } of all) if (t.includes('03 §12')) hits.push(f);
  return hits.length ? '仍有: ' + hits.join(',') : true;
});
check('预算乘积：30 次 × $8–15 = $240–450 出现于 08', () => {
  const t = text['08-roadmap.md'] || '';
  return /240[–-]450/.test(t) ? true : '08 未写 $240–450';
});

// ---- v0.3 长任务（docs/12） ----
import { existsSync, readFileSync as rf } from 'node:fs';
const t12 = rf('docs/12-long-horizon-tasks.md', 'utf8');
const ev12 = rf('research/evidence/12-longrun-power.md', 'utf8');
const rd = rf('README.md', 'utf8');

check('12 章存在且含 §0–§11 共 12 节', () => {
  const secs = [...t12.matchAll(/^## (\d+)\./gm)].map(m => +m[1]);
  return secs.length === 12 && secs.every((n, i) => n === i) ? true : `节数 ${secs.length}: ${secs.join(',')}`;
});
check('M6 = 3 周，15+3=18，18×1.2 取整 22（00/08）', () => {
  const bad = [];
  if (!/M6 \| 3 \|/.test(text['00-executive-summary.md'] || '')) bad.push('00 无 M6 行');
  if (!/M6[^\n]{0,40}3 周/.test(text['08-roadmap.md'] || '')) bad.push('08 无 M6 3 周');
  const t00 = text['00-executive-summary.md'] || '';
  const t08 = text['08-roadmap.md'] || '';
  if (!(t00.includes('含 M6 为 18 周') && t00.includes('22 周'))) bad.push('00 周数重算缺失');
  if (!(t08.includes('含 M6 为 18 周') && t08.includes('22 周'))) bad.push('08 周数重算缺失');
  if (!(15 + 3 === 18 && Math.ceil(18 * 1.2) === 22)) bad.push('算术');
  return bad.length ? bad.join(',') : true;
});
check('longrun 600 行（00/02/08/12 一致，且 02 注明不计入 7,700）', () => {
  const bad = [];
  for (const [f, re] of [['00-executive-summary.md', /600 行/], ['02-architecture.md', /600/], ['08-roadmap.md', /600 行/]]) {
    if (!re.test(text[f] || '')) bad.push(f);
  }
  if (!/600/.test(t12)) bad.push('12');
  if (/520 行/.test(t12.replace(/520 骨架/g, ''))) bad.push('12 仍有 520 行');
  if (!/不计入 7,700/.test(text['02-architecture.md'] || '')) bad.push('02 未注明不计入基线');
  return bad.length ? bad.join(',') : true;
});
check('12 章 LOC 表逐行求和 = 600', () => {
  const nums = [...t12.matchAll(/^\| `longrun\/[^|]+\|\s*(\d+)\s*\|/gm)].map(m => +m[1]);
  const sum = nums.reduce((a, b) => a + b, 0);
  return nums.length === 9 && sum === 600 ? true : `行数 ${nums.length} 求和 ${sum}`;
});
check('风险 R16–R23 在 09 且 12 章引用', () => {
  const t09 = text['09-risks-and-open-questions.md'] || '';
  const all = ['R16', 'R17', 'R18', 'R19', 'R20', 'R21', 'R22', 'R23'];
  const miss = all.filter(r => !new RegExp('\\| ' + r + ' \\|').test(t09));
  if (miss.length) return '09 缺: ' + miss.join(',');
  return /R16/.test(t12) && /R23/.test(t12) ? true : '12 未引用 R16–R23';
});
check('功效数字：291/臂 与 249 对（evidence/12 + docs/12）', () => {
  const bad = [];
  if (!/\*\*291\*\*/.test(ev12)) bad.push('evidence/12 无 291');
  if (!/\*\*249\*\*/.test(ev12)) bad.push('evidence/12 无 249');
  if (/\*\*230\*\*/.test(ev12)) bad.push('evidence/12 仍有旧 230');
  if (!/291\/臂/.test(t12)) bad.push('12 无 291/臂');
  if (!/249 对/.test(t12)) bad.push('12 无 249 对');
  if (!existsSync('tools/power-longrun.mjs')) bad.push('缺 power-longrun.mjs');
  return bad.length ? bad.join(',') : true;
});
check('12 章三张图存在且 README 列出', () => {
  const figs = ['diagrams/12-run-state.dot', 'diagrams/12-context-layers.dot', 'diagrams/12-resume-sequence.puml'];
  const miss = figs.filter(p => !existsSync(p));
  const notListed = figs.filter(p => !rd.includes(p.split('/')[1]));
  return miss.length || notListed.length ? `缺文件 ${miss.join(',')} / README 未列 ${notListed.join(',')}` : true;
});
check('README 收录 docs/12 与 evidence/12', () => {
  const bad = [];
  if (!rd.includes('docs/12-long-horizon-tasks.md')) bad.push('docs/12');
  if (!rd.includes('evidence/12-longrun-power.md')) bad.push('evidence/12');
  return bad.length ? bad.join(',') : true;
});
check('风险计数 = 23（00/README）', () => {
  const bad = [];
  if (!/23 项风险/.test(text['00-executive-summary.md'] || '')) bad.push('00');
  if (!/23 风险/.test(rd)) bad.push('README');
  return bad.length ? bad.join(',') : true;
});
check('旧数字已清除：9.2× 与统计口径', () => {
  const bad = [];
  for (const [name, body] of Object.entries(text)) {
    if (body.includes('9.2×')) bad.push(name + ':9.2×');
  }
  if (rd.includes('9.2×')) bad.push('README:9.2×');
  if (ev12.includes('省 15%–55%')) bad.push('evidence/12 旧省数区间');
  if (ev12.includes('蒙特卡洛（1500 次/点）')) bad.push('evidence/12 旧蒙卡记录');
  if (!ev12.includes('漏掉方差项')) bad.push('evidence/12 缺修正说明');
  return bad.length ? bad.join(',') : true;
});

for (const n of ok) console.log('PASS  ' + n);
for (const n of failures) console.log('FAIL  ' + n);
console.log(`\n${ok.length} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
