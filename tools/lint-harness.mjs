#!/usr/bin/env node
// 防止"会让人得出错误结论"的 bug 复发。
//
// 这些不是风格问题——每一条都真实发生过，并直接导致过错误结论：
//   pipefail   → `vitest | tail` 把红灯判成绿灯，评测得错误结论
//   空真        → 0 个有效样本时 passed>=0 恒真，0/0 报成达标
//   裸 execSync → 绕过 lib.mjs 的 pipefail 保护
//   无 bind 的方法外传 → 只有接线后才炸，单测测不到
// 用法：node tools/lint-harness.mjs   失败即退出码 1
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { sh, exec } from './lib.mjs';

const fail = [];
const ok = [];
const check = (name, fn) => {
  try { const r = fn(); r === true ? ok.push(name) : fail.push(`${name} → ${r}`); }
  catch (e) { fail.push(`${name} → ${e.message}`); }
};

const files = (dir, re) => readdirSync(dir).filter(f => re.test(f)).map(f => join(dir, f));
const read = p => readFileSync(p, 'utf8');

// 1) 评测脚本不得直接用 execSync（必须走 lib.mjs 的 sh，它带 pipefail）
check('评测脚本不直接使用 execSync', () => {
  const hits = [];
  for (const f of files('tools', /\.mjs$/)) {
    if (f.endsWith('lib.mjs')) continue;          // sh 的实现本身
    const src = read(f);
    // 允许注释里提到 execSync
    const lines = src.split('\n').filter(l => /execSync\s*\(/.test(l) && !/^\s*(\/\/|\*)/.test(l));
    for (const l of lines) hits.push(`${f}: ${l.trim().slice(0, 70)}`);
  }
  return hits.length ? hits.join(' | ') : true;
});

// 2) 判定"达标"必须走 verdict()，不得自己算（空真的来源）
check('达标判定统一走 verdict()', () => {
  const hits = [];
  for (const f of files('tools', /\.mjs$/)) {
    if (f.endsWith('lib.mjs')) continue;
    const src = read(f);
    src.split('\n').forEach((l, i) => {
      if (/meets\s*:/.test(l) && !/v\.meets|verdict|_verdict/.test(l)) hits.push(`${f}:${i + 1} ${l.trim().slice(0, 60)}`);
    });
  }
  return hits.length ? hits.join(' | ') : true;
});

// 3) 管道命令必须有 pipefail 保护（通过 sh 或显式 set -o pipefail）
check('tools/ 里的管道命令有 pipefail 保护', () => {
  const hits = [];
  for (const f of files('tools', /\.mjs$/)) {
    if (f.endsWith('lib.mjs')) continue;
    const src = read(f);
    if (/execSync\s*\(\s*`[^`]*\|/.test(src)) hits.push(`${f}: execSync 里有裸管道`);
  }
  return hits.length ? hits.join(' | ') : true;
});

// 4) 把对象方法赋值给变量再调用，必须 bind（丢 this 的 bug）
check('对象方法外传时绑定 this', () => {
  const hits = [];
  for (const f of files('src', /\.ts$/)) {
    read(f).split('\n').forEach((l, i) => {
      const m = /const\s+\w+\s*=\s*(\w+)\.(\w+)\.(\w+)\s*;/.exec(l);
      if (!m || /bind/.test(l)) return;
      // **排除纯数据读取**（64 章）。规则本意是"把对象的方法摘下来单独传会丢 this"，
      // 但 `const outTok = this.usage.output` 只是读一个数字字段，没有 this 可丢。
      // 区分点：只有最后一级是**函数调用形式**（后面跟 `(`）或已知方法名才算危险。
      const [, , , last] = m;
      const isCallLike = new RegExp(`\\.${last}\\s*\\(`, 'm').test(read(f))
        || /^(push|map|filter|forEach|slice|join|then|run|emit)$/.test(last);
      if (isCallLike) hits.push(`${f}:${i + 1} ${l.trim().slice(0, 70)}`);
    });
  }
  return hits.length ? hits.join(' | ') : true;
});

// 5) --json 输出必须包含 verify 字段（漏掉会让下游把"没验证"读成"验证不适用"）
check('--json 输出序列化 verify 字段', () => {
  const src = read('src/cli.ts');
  const block = src.slice(src.indexOf('results: results.map'), src.indexOf('results: results.map') + 1200);
  return /verify:\s*r\.verify|verify:\s*r\.verify/.test(block)
    ? true
    : '--json 的输出里没有 verify 字段；校准/评测会读到 null 并静默当成"不适用"';
});

// 6) 复制仓库做实验的脚本必须建 git 基线（否则 verify 退化成自证）
check('复制仓库的评测脚本建 git 基线', () => {
  const hits = [];
  for (const f of files('tools', /\.mjs$/)) {
    const src = read(f);
    if (!/cpSync\(/.test(src)) continue;              // 不复制仓库的脚本不适用
    if (/git init/.test(src)) continue;
    // 白名单：只判断测试红绿、不调用 verify 的脚本不需要 git 基线
    if (f.endsWith('find-mutants.mjs')) continue;
    hits.push(`${f}: 用 cpSync 复制仓库但没有 git init——verify 的篡改检测会退化成自证`);
  }
  return hits.length ? hits.join(' | ') : true;
});

// 7) 通过判定不得依赖解析 agent 输出（解析失败会把"我们没抓到"错记成"agent 失败"）
check('通过判定以门禁为准，不依赖 agent 自述', () => {
  const hits = [];
  for (const f of files('tools', /\.mjs$/)) {
    if (f.endsWith('lint-harness.mjs')) continue;   // 本文件含示例文本，跳过自身
    read(f).split('\n').forEach((l, i) => {
      // 形如 pass: xxx && ev?.ok === true —— 把自述混进判定
      if (/pass:\s*[^,]*(ev\?\.ok|agent_ok)\s*===?/.test(l)) {
        hits.push(`${f}:${i + 1} ${l.trim().slice(0, 70)}`);
      }
    });
  }
  return hits.length ? hits.join(' | ') : true;
});

// 8) 编码规范必须存在且完整（CLAUDE.md 的 8 条验证原则）
check('CLAUDE.md 的 8 条验证原则完整', () => {
  const p = 'CLAUDE.md';
  let src;
  try { src = read(p); } catch { return 'CLAUDE.md 不存在——8 条验证原则会丢失'; }
  const missing = [];
  for (let i = 1; i <= 8; i++) {
    // 每条原则都有一个 "## N. " 标题
    // 模板字符串里要写四反斜杠才等于正则的字面点号：`\\.` 会被解析成正则的 `.`（任意字符），
    // 那样 `## 5. DELETED` 也能匹配，守卫形同虚设（实测踩到）。
    if (!src.split('\n').some(l => l.startsWith(`## ${i}. `))) missing.push(`原则 ${i}`);
  }
  if (missing.length) return `缺少：${missing.join(', ')}（规范被删减会让约束失效）`;
  return true;
});

// 9) 提交署名必须是用户指定的身份（写错需改写历史 + 强推，代价高）
check('最近提交的 Co-Authored-By 署名正确', () => {
  const r = sh('git log -20 --format=%B', '.', 30000);
  if (r.code !== 0) return true;   // 非 git 仓库不适用
  const bad = [];
  for (const block of r.out.split(/\n(?=commit )/)) {
    if (/Co-Authored-By:\s*Claude Code/i.test(block)) bad.push('Claude Code');
    const m = /Co-Authored-By:\s*(.+)/i.exec(block);
    if (m && !/熊彦 <bytepanda@163\.com>/.test(m[1])) bad.push(m[1].trim());
  }
  return bad.length ? `署名错误：${[...new Set(bad)].join(', ')}（必须为 熊彦 <bytepanda@163.com>）` : true;
});

// 10) 沙箱必须可降级（否则 CI/无 bwrap 机器上长任务完全无法工作）
check('verify 的沙箱有降级路径', () => {
  const src = read('src/verify.ts');
  if (!/hasBwrap/.test(src)) return 'src/verify.ts 缺 bwrap 探测：无 bwrap 的机器上长任务会硬失败';
  if (!/无网络隔离|降级/.test(src)) return '降级时必须醒目告警（不能静默削弱安全边界）';
  return true;
});

// 11) 沙箱测试必须可跳过（CI runner 未必装 bwrap）
check('沙箱测试在无 bwrap 时跳过而非失败', () => {
  const src = read('test/unit.test.ts');
  if (!/needsBwrap|HAS_BWRAP/.test(src)) return 'test/unit.test.ts 缺 bwrap 探测：无 bwrap 时 4 个用例会红';
  return true;
});

// 12) 两份 HELP 必须同步（bin/modou.mjs 是快速入口，有独立的 HELP 副本）
check('bin 与 src 的 CLI 帮助命令列表一致', () => {
  const src = read('src/cli.ts');
  const bin = read('bin/modou.mjs');
  // 从 src/cli.ts 的 HELP 里抽出所有 "modou <cmd>" 行的命令名
  const cmds = new Set([...src.matchAll(/^  modou (run|plan|verify|stats|org|index|doctor)\b/gm)].map(m => m[1]));
  const missing = [...cmds].filter(c => !new RegExp(`^  modou ${c}\\b`, 'm').test(bin));
  if (missing.length) {
    return `bin/modou.mjs 的 HELP 缺：${missing.join(', ')}——两份副本漂移会让 --version 路径的用户看不到新命令`;
  }
  // **选项也要比**：只比命令名会漏掉"新加的选项没进 bin 的 HELP"。
  // 实测：--reuse 只加进了 src/cli.ts 的 HELP，`modou --help`（走 bin 快速路径）
  // 看不到它——用户以为不支持，实际支持。比命令名更细一层的漂移。
  const optRe = /^\s{6}(--[a-z-]+)/gm;
  const srcOpts = new Set([...src.matchAll(optRe)].map(m => m[1]));
  const binOpts = new Set([...bin.matchAll(optRe)].map(m => m[1]));
  const optMissing = [...srcOpts].filter(o => !binOpts.has(o));
  if (optMissing.length) {
    return `bin/modou.mjs 的 HELP 缺选项：${optMissing.join(', ')}——用户从 --help 看不到就以为不支持`;
  }
  return true;
});

// 13) 真实仓库评测的任务集必须与已验证的变异清单一致
//     （踩过三次"文件恢复导致内容倒退"，其中一次把 7 个已验证任务退回成 2 个无覆盖的旧任务）
check('m1-real-eval 的任务集与已验证变异清单一致', () => {
  const evalSrc = read('tools/m1-real-eval.mjs');
  const ids = [...evalSrc.matchAll(/^    id: '([a-z0-9-]+)',$/gm)].map(m => m[1]);
  if (ids.length < 7) {
    return `只有 ${ids.length} 个任务（应为 7）——可能退回了旧版；旧任务多为无覆盖变异，会让评测全 skip`;
  }
  let manifest;
  try { manifest = JSON.parse(read('research/evidence/22-mutants.json')); }
  catch { return '缺 research/evidence/22-mutants.json（已验证变异清单）'; }
  const verified = new Set((manifest.mutants ?? []).map(m => m.id));
  const unknown = ids.filter(id => !verified.has(id));
  if (unknown.length) {
    return `任务集含未验证变异：${unknown.join(', ')}（必须先跑 find-mutants 确认可区分）`;
  }
  return true;
});

// 20) 把外部文本（prompt / 路径 / 用户输入）拼进 shell 命令 = 反引号会被执行
//
// 实测事故（40 章）：A 臂的 prompt 里有 `node test.js`（反引号），
// 经 sh() 交给 bash 后被当成命令替换，prompt 内容被破坏，调用失败，
// 1/3 的实验数据作废。凡是传外部文本都必须用 exec()（数组传参）。
check('不把外部文本拼进 shell 命令', () => {
  const hits = [];
  for (const f of files('tools', /\.mjs$/)) {
    if (f.endsWith('lib.mjs')) continue;
    read(f).split('\n').forEach((l, i) => {
      if (l.trim().startsWith('//') || l.trim().startsWith('*')) return;
      // sh(`... -p "..."`) 或 sh(`... -p ${JSON.stringify(...)}`)
      if (/sh\(\s*`[^`]*-p\s/.test(l) || /sh\(\s*`[^`]*(prompt|goal|task)\s*\}/.test(l)) {
        hits.push(`${f}:${i + 1} 用 sh 传 prompt（应用 lib.mjs 的 exec）`);
      }
    });
  }
  return hits.length ? hits.join(' | ') : true;
});

// 19) README 的章节索引必须按编号升序
//     （手工插新章节时挂错位置已发生三次：31/32/33 各一次）
check('README 章节索引按编号升序', () => {
  const readme = read('README.md');
  const nums = [...readme.matchAll(/^(\d+)\.\s+\[/gm)].map(m => Number(m[1]));
  if (nums.length < 3) return true;   // 还没建索引，不算错
  const bad = [];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] < nums[i - 1]) bad.push(`${nums[i - 1]} 后面是 ${nums[i]}`);
  }
  // 重复编号：手工插入章节时忘了替换旧条目，会留下两条同号（已踩过）
  const seen = new Set(); const dup = [];
  for (const n of nums) { if (seen.has(n)) dup.push(n); seen.add(n); }
  if (dup.length) bad.push(`重复编号：${[...new Set(dup)].join(', ')}`);
  return bad.length ? bad.join(' | ') : true;
});

// 18) 通过率口径必须走 lib.mjs，不许各脚本自己写一份 Wilson / 裸比例
//
// 判据要落到"在算区间"，不是"出现了 1.96 或 sqrt"。
// 第一版太宽，把 power-continuous.mjs 误报了——它用的是正态**密度**
// （功效 = 两侧尾部面积），不是比例的置信区间，两者不该共用 wilson95。
// 区分点：Wilson 有 p(1−p)/n 这个方差项，功效分析没有。
//     （m1-eval 曾报裸比例、m1-real-eval 报 Wilson，同一个实验两个口径）
check('评测脚本的通过率统一走 lib.mjs', () => {
  const hits = [];
  for (const f of files('tools', /\.mjs$/)) {
    if (f.endsWith('lib.mjs')) continue;
    const src = read(f);
    // 自己实现 Wilson：必须同时出现 z 常数**和** Wilson 的特征式，
    // 只查常数会误报功效分析（power-longrun.mjs 也用 1.96 算 sample size，
    // 那是另一回事，不该统一到 wilson95）。
    // 必须同时满足：有 z 常数 + 有 Wilson 的方差项 p(1−p)/n。
    // 只查"有 1.96"或"有 sqrt"会误报正态密度/功效分析（见上方说明）。
    if (/1\.9599\d*/.test(src) && /p\s*\*\s*\(\s*1\s*-\s*p\s*\)\s*\/\s*n/i.test(src)) {
      hits.push(`${f}: 自己实现了 Wilson（应用 lib.mjs 的 wilson95）`);
    }
    // 裸比例：算 rate 但文件里既没 wilson95 也没 proportion
    if (/\bpass(ed)?\s*\/\s*[a-zA-Z_$][\w$]*\.length/.test(src)
        && !/wilson95|proportion/.test(src)) {
      hits.push(`${f}: 报裸比例但没有置信区间（应用 lib.mjs 的 proportion）`);
    }
  }
  return hits.length ? hits.join(' | ') : true;
});

// 17) 「当前状态」类文档里的用例数必须与实测一致。
//
// 为什么只查少数几个文件：18/19/21/29 章是**历史记录**，写的是当时的数字
// （"当时 173 例"是事实，改成 234 反而造假）。会过期的只有声称"当前"的那几处：
//   26 章状态表、README、CLAUDE.md 的检查入口说明
// 这个数字漂移过四次（183→202→223→231），每次都是人工发现，所以固化成规则。
const CURRENT_STATE_DOCS = ['docs/26-implementation-status.md', 'README.md', 'CLAUDE.md'];
check('当前状态文档里的用例数与实测一致', () => {
  // 必须用**实跑**的数字：静态数 test( 调用会多算（条件分支里、被 skip 的），
  // 实测静态 234 vs 实跑 231。一个自己就会说谎的检查等于没有检查。
  // 代价是这条规则要跑一遍测试（约 8s），可接受。
  const r = sh('node --test --test-timeout=60000 test/*.test.ts 2>&1');
  const actual = Number(/^ℹ tests (\d+)$/m.exec(r.out)?.[1] ?? -1);
  if (actual < 0) return '跑测试失败，无法核对用例数';
  const hits = [];
  for (const doc of CURRENT_STATE_DOCS) {
    let text;
    try { text = read(doc); } catch { continue; }
    // 前后不能紧邻数字：否则 1428 例里的 428 会被当成一个独立的用例数（已踩过）
    for (const m of text.matchAll(/(?<!\d)(\d{3})\s*(?:例|个用例)/g)) {
      const claimed = Number(m[1]);
      if (claimed >= 100 && Math.abs(claimed - actual) > 1) {
        hits.push(`${doc}: 写 ${claimed}，实测 ${actual}`);
      }
    }
  }
  return hits.length ? [...new Set(hits)].join(' | ') : true;
});

// 14) 评测脚本里出现除法求通过率时，必须防 0 分母
check('通过率计算防除零', () => {
  const hits = [];
  for (const f of files('tools', /\.mjs$/)) {
    read(f).split('\n').forEach((l, i) => {
      if (/\/\s*valid\.length|\/\s*tasks\.length|\/\s*total\b/.test(l) && !/\?|\|\||verdict|Math\.max/.test(l)) {
        hits.push(`${f}:${i + 1} ${l.trim().slice(0, 70)}`);
      }
    });
  }
  return hits.length ? hits.join(' | ') : true;
});

// 16) 文档里写的复跑命令，脚本必须真的支持那些参数
//     （28 章写了 `--json out.json`，脚本根本没解析 --json——命令照抄会失败）
check('文档里的脚本参数在脚本里真的被解析', () => {
  const missing = [];
  for (const doc of files('docs', /\.md$/)) {
    const text = read(doc);
    // 抓 `node tools/xxx.mjs ... --flag` 形式的命令行
    for (const m of text.matchAll(/node (tools\/[\w-]+\.mjs)([^\n`]*)/g)) {
      const [, script, rest] = m;
      const flags = [...rest.matchAll(/(--[a-z-]+)/g)].map(x => x[1]);
      if (!flags.length) continue;
      if (!existsSync(script)) { missing.push(`${doc}: 脚本不存在 ${script}`); continue; }
      const src = read(script);
      for (const f of flags) {
        if (!src.includes(f)) missing.push(`${doc}: ${script} 不支持 ${f}`);
      }
    }
  }
  return missing.length ? [...new Set(missing)].join(' | ') : true;
});

// 15) shell 脚本里 `cmd | filter` 之后再用 $? 判成败 → 读的是 filter 的退出码
//     （push-all.sh 初版两端都失败却返回 0；同类问题在本仓库已第二次出现）
check('shell 脚本不把管道退出码当命令退出码', () => {
  const hits = [];
  for (const f of files('tools', /\.sh$/)) {
    const lines = read(f).split('\n');
    lines.forEach((l, i) => {
      const piped = /\|\s*(sed|grep|awk|tail|head|tee)\b/.test(l);
      // 往下一行找 $?
      if (piped) {
        const next = lines[i + 1] ?? '';
        if (/\$\?/.test(next) && !/^\s*#/.test(l)) hits.push(`${f}:${i + 1} 管道后紧跟 $?`);
      }
    });
  }
  return hits.length ? hits.join(' | ') : true;
});

// 21) 提交进 git 的 dist/ 必须与当前 src 一致
//
// 为什么需要：bin/modou.mjs 在 node_modules 下强制走 dist/（Node 的类型剥离
// 不覆盖 node_modules）。而 **npm 安装不跑任何构建钩子**——实测 `npm i -g .`
// 和 tarball 安装都不跑 prepare/prepack/prepublishOnly。所以发布包里的 dist
// 只能来自仓库里提交的那一份。
//
// 实测事故：src 已改（加了 --reuse 等 4 个修复），dist 停在 9 小时前，
// `npm i -g .` 后 `modou --help` 里没有 --reuse——用户拿到的是旧代码，
// 而所有源码目录内的测试都是绿的（它们跑的是 src）。
//
// 判据：用 git 里的 dist 与**现构建**的 dist 逐文件比对。比 mtime 可靠
// （CI 里 clone 出来 mtime 全一样），比 grep 某个符号可靠（会漏新增/删除）。
check('提交进 git 的 dist 与当前 src 一致', () => {
  if (!existsSync('dist')) return 'dist/ 不存在——bin 在 node_modules 下没有可加载的产物';
  const tracked = sh('git ls-files dist/', undefined).out.trim().split('\n').filter(Boolean);
  if (!tracked.length) return 'dist/ 没有被 git 追踪——npm 安装后 bin 找不到 dist（除非改成发布时构建）';
  // 在临时目录构建，不污染工作区。
  // **必须用 exec 传数组参数**，不能把路径拼进 sh 的命令串——
  // 临时路径来自 mktemp，但仍属"外部文本拼 shell"（lint #20 拦的就是这个）。
  const tmp = sh('mktemp -d', undefined).out.trim();
  try {
    const b = exec('npx', ['tsc', '-p', 'tsconfig.build.json', '--outDir', tmp], { timeoutMs: 180000 });
    if (b.code !== 0) return '构建失败，无法比对：' + String(b.err ?? b.out).slice(-300);
    const built = new Set(readdirSync(tmp));
    const drift = [];
    for (const f of tracked) {
      const name = f.slice('dist/'.length);
      if (!built.has(name)) { drift.push(`${name} 已不在构建产物里（源文件被删/改名？）`); continue; }
      if (read(f) !== read(join(tmp, name))) drift.push(`${name} 与当前 src 不一致`);
    }
    for (const name of built) {
      if (!tracked.includes('dist/' + name)) drift.push(`${name} 是新构建产物，但没提交`);
    }
    return drift.length ? drift.slice(0, 4).join(' | ') + (drift.length > 4 ? ` 等 ${drift.length} 项` : '') : true;
  } finally {
    sh(`rm -rf ${JSON.stringify(tmp)}`, undefined);
  }
});

// 22) 发布包体积与内容必须符合 05 §2 的预算
//
// 为什么需要：58 章之前包解压 1015 KB，而 src/ 283 KB 与 dist/ 266 KB
// 是**同一份代码编译前后的两份**——bin 在 node_modules 下永远走 dist，
// src/ 在安装包里纯属白占。加上它之后余量只剩 9 KB，再加一个 skill 就破线。
//
// 判据分两个，不能混：
//   · 05 §2 的「< 1 MB 纯文本」管的是 **skills/ 内容**
//   · npm 包总量是另一回事，这里只盯"解压后留没留余量"
check('发布包体积与内容符合 05 §2 预算', () => {
  const r = sh('npm pack --dry-run --json', undefined);
  if (r.code !== 0) return 'npm pack --dry-run 失败：' + r.out.slice(-200);
  let d;
  try { d = JSON.parse(r.out)[0]; } catch { return 'npm pack --json 输出无法解析'; }
  const bad = [];
  // 1) skills/ 内容 < 1 MB（05 §2 的硬承诺）
  const sk = d.files.filter(f => f.path.startsWith('skills/')).reduce((a, f) => a + f.size, 0);
  if (sk > 1024 * 1024) bad.push(`skills/ ${(sk / 1024).toFixed(0)} KB 超过 05 §2 的 <1MB 承诺`);
  // 2) 包里不能有 src/（与 dist 重复，白占 283KB）
  //    bin/modou.mjs 在 node_modules 下永远走 dist，src 从不被加载。
  if (d.files.some(f => f.path.startsWith('src/'))) {
    bad.push(`包里含 src/（${d.files.filter(f => f.path.startsWith('src/')).length} 个文件）——`
      + '它与 dist/ 是同一份代码的两份，安装后永远不加载，白占体积');
  }
  // 3) 解压后留足余量：低于 150KB 视为悬崖（加一个 skill 就可能破线）
  const unpacked = d.unpackedSize;
  if (unpacked > 1024 * 1024 - 150 * 1024) {
    bad.push(`解压 ${(unpacked / 1024).toFixed(0)} KB，余量不足 150KB（加 skill 就会破 1MB 线）`);
  }
  return bad.length ? bad.join(' | ') : true;
});

// 23) README 调研索引里的行数必须与实测一致
//
// 为什么需要：这类"文档里写 462 行、实际 451 行"的漂移不会让人得出错误结论，
// 但会让人怀疑整份文档的可信度——而这个仓库靠"数字可核"立身。
// 与第 17 条（用例数）同类：写进文档的实测值必须来自实测。
check('README 调研索引的行数与实测一致', () => {
  const readme = read('README.md');
  // 只要求"以该文件链接开头的表格行"，末尾取最后一个 `N 行`。
  // 初版写死了 6 列结构，而实际表格是 4 列 —— 于是 0 命中、恒真、变异也不红。
  const rows = [];
  for (const line of readme.split('\n')) {
    const m = /^\| \[(\d\d-[a-z-]+\.md)\]\(research\/\1\) \|/.exec(line);
    if (!m) continue;
    const tail = /(\d+)\s*行\s*\|\s*$/.exec(line);
    if (tail) rows.push([null, m[1], tail[1]]);
  }
  if (!rows.length) return true;
  const bad = [];
  for (const [, file, claimed] of rows) {
    let actual;
    try { actual = read('research/' + file).split('\n').length - 1; } catch { bad.push(`${file} 不存在`); continue; }
    if (Number(claimed) !== actual) bad.push(`${file} 写 ${claimed}，实测 ${actual}`);
  }
  return bad.length ? bad.join(' | ') : true;
});

// 24) docs/ 的章节编号不能重复
//
// 为什么需要：59 章我写了两份（预注册 + 结论），编号撞车而没人发现——
// 直到 site/gen-docs.mjs 报 `dup ['59']`。手工往 docs/ 里加章节时很容易犯。
// 修法是 59a/59b（同一章的两个部分），不是删掉一份。
check('docs/ 章节编号不重复', () => {
  const files = readdirSync('docs').filter(f => /^\d+[a-z]?-[a-z0-9-]+\.md$/.test(f));
  const base = new Map();   // "59" → [文件名...]
  const dup = [];
  for (const f of files) {
    const num = /^(\d+)/.exec(f)[1];
    if (!base.has(num)) base.set(num, []);
    base.get(num).push(f);
  }
  for (const [num, fs_] of base) {
    // 允许 59 + 59a 这种"同章分册"，但要都是带字母后缀的才算合法
    const bare = fs_.filter(f => !/^\d+[a-z]-/.test(f));
    if (bare.length > 1) dup.push(`${num}: ${fs_.join(', ')}`);
  }
  return dup.length ? '编号重复：' + dup.join(' | ') : true;
});

// 25) docs/ 的编号不能有空洞（62–65 章曾只有提交信息、没有文档）
//
// 为什么需要：加章节时容易只写提交信息忘了写文档，编号就断了。
// 实测：site/gen-docs.mjs 报 `missing [62,63,64,65]` 才发现。
check('docs/ 章节编号无空洞', () => {
  const files = readdirSync('docs').filter(f => /^\d+[a-z]?-[a-z0-9-]+\.md$/.test(f));
  const nums = new Set(files.map(f => Number(/^(\d+)/.exec(f)[1])));
  // **上界不能用 max(nums)**：删掉最后一章时 max 会跟着降，空洞就消失了
  // （实测变异验证时发现的——删掉 66 章规则照样绿）。
  // 改用 README 索引里声明的最大编号 + 文档 max，取较大者。
  const readme = read('README.md');
  const declared = [...readme.matchAll(/^(\d+)\.\s+\[/gm)].map(m => Number(m[1]));
  const upper = Math.max(...nums, ...declared, 0);
  // 41 是历史跳跃（40 → 42），从未存在过，不算空洞
  const KNOWN_GAPS = new Set([41]);
  const missing = [];
  for (let i = 0; i <= upper; i++) if (!nums.has(i) && !KNOWN_GAPS.has(i)) missing.push(i);
  return missing.length ? `缺章节：${missing.join(', ')}` : true;
});

// 26) site/VERIFY.md 的数字必须与实测一致
//
// 这已经是第三次因为"新增章节导致文档数变了"而让官网测试变红。
// 测试本身会抓（site/site.test.ts 有断言），但那是 npm test 里的事；
// 加这条让 lint 阶段就能看见，省一轮反复。
check('site/VERIFY.md 的数字与实测一致', () => {
  const verify = read('site/VERIFY.md');
  const actual = readdirSync('docs').filter(f => f.endsWith('.md')).length;
  // **必须检查所有出现处**：初版只看第一处，而表格里还有一处
  // （变异验证时发现的：把表格里的「文档总数 69」改成 99，规则照样绿）。
  // 只认"文档总数 N"和独占一行的"N 篇"——不收"需补齐上述 10 篇"这类
  // （那是"缺了多少"，不是"总共多少"，语义不同）。
  const claims = [
    ...[...verify.matchAll(/文档总数\D{0,3}(\d+)/g)].map(m => Number(m[1])),
    ...[...verify.matchAll(/^\s*(?:\|\s*)?(\d+)\s*篇\s*(?:\||$)/gm)].map(m => Number(m[1])),
    ...[...verify.matchAll(/(\d+)\s*篇\s*\.md/g)].map(m => Number(m[1])),
  ];
  if (!claims.length) return 'VERIFY.md 里找不到文档数';
  const wrong = claims.filter(c => c !== actual);
  if (wrong.length) return `VERIFY.md 有 ${wrong.length} 处文档数不对（写 ${[...new Set(wrong)]}，实测 ${actual}）`;
  // 链接总数也要对
  const linkClaim = /(\d+)\s*个站内链接|站内链接总数\D*(\d+)/.exec(verify);
  if (linkClaim) {
    const c = Number(linkClaim[1] ?? linkClaim[2]);
    let real = 0;
    for (const page of ['index.html', 'docs.html']) {
      real += [...read('site/' + page).matchAll(/(?:href|src)="([^"#:]+\.(?:md|html|css))"/g)].length;
    }
    if (c !== real) return `VERIFY.md 写 ${c} 个链接，实测 ${real} 个`;
  }
  return true;
});

for (const o of ok) process.stdout.write(`PASS  ${o}\n`);
for (const f of fail) process.stdout.write(`FAIL  ${f}\n`);
process.stdout.write(`\n${ok.length} passed, ${fail.length} failed\n`);
process.exit(fail.length ? 1 : 0);