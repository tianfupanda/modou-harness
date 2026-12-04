// 从 docs/*.md 生成 site/docs.html。
//
// 为什么保留而不是用完即删：docs.html 的内容必须与 docs/ 目录**永远同步**，
// 手工维护必然漏（实测：官网曾落后 9 章，测试因此红了很久）。
// 有了这个生成器，文档更新后重跑一次即可。
//
// 用法：node site/gen-docs.mjs
//
// 已知编号空洞：41 章从未存在（40 → 42 是历史跳跃）。
// 这不是缺失，不需要补——补一章假的比留着空洞更糟。
// 测试会检查「docs.html 列出的每篇都真实存在」+「存在的都被列出」双向一致。
import fs from 'node:fs';

const files = fs.readdirSync('docs').filter((f) => f.endsWith('.md'));
const ESC = [
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;'],
];
const esc = (s) => ESC.reduce((acc, [a, b]) => acc.split(a).join(b), s);
const strip = (s) =>
  s
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();

// 路径/证据类行不是「一句话说明」，降权
const PATHY = /[/\\]|\.(?:md|json|mjs|puml|dot|ts)\b|§/;

/** 候选行打分：一句话 > 状态 > 结论先行 > 普通正文；路径/证据/清单行不算说明 */
function score(raw) {
  if (raw.startsWith('- ')) return 0;
  if (/^一句话[：:]/.test(raw)) return 100;
  if (/^状态[：:]/.test(raw)) return 90;
  if (/^结论先行[：:]/.test(raw)) return 85;
  if (PATHY.test(raw)) return 0;
  if (/[：:]$/.test(raw)) return 0; // 只有标签没有内容，如「证据文件：」
  return 50;
}

function readDoc(file) {
  const lines = fs.readFileSync(`docs/${file}`, 'utf8').split('\n');
  const h1At = lines.findIndex((l) => l.startsWith('# '));
  const h1 = h1At >= 0 ? lines[h1At] : '';
  let title = strip(h1.replace(/^#\s+/, ''));
  const tm = /^(\d+)[.、]?\s+/.exec(title);
  if (tm) title = title.slice(tm[0].length);

  const quoted = [];
  for (const l of lines.slice(h1At + 1)) {
    if (!l.startsWith('>')) {
      if (l.trim() === '') continue;
      break;
    }
    const b = strip(l.replace(/^>\s?/, ''));
    if (b) quoted.push(b);
  }
  // 最佳候选取最高分；同分取靠前者（0 分视为没有可用的说明）
  const best = quoted.reduce((acc, c) => (acc === null || score(c) > score(acc) ? c : acc), null);
  let desc = best !== null && score(best) > 0 ? best : '';
  desc = desc.replace(/^一句话[：:]\s*/, '').replace(/^状态[：:]\s*/, '').replace(/^结论先行[：:]\s*/, '');
  // 优先在第一个句号处收尾；去掉悬空冒号；过长时硬截断并加省略号
  const stop = desc.indexOf('。');
  if (stop > 0) desc = desc.slice(0, stop + 1);
  desc = desc.replace(/[：:]\s*$/, '。');
  if (desc.length > 78) desc = desc.slice(0, 78) + '…';

  const fm = /^(\d+)-/.exec(file);
  return { file, num: fm ? fm[1] : null, title, desc };
}

const rows = files.map(readDoc).sort((a, b) =>
  a.num === null ? 1 : b.num === null ? -1 : Number(a.num) - Number(b.num) || a.file.localeCompare(b.file),
);

const nums = rows.filter((r) => r.num !== null).map((r) => Number(r.num));
const maxNum = Math.max(...nums);
// 已知编号空洞：41 章从未存在（40 → 42 是历史跳跃）。补一章假的比留空洞更糟。
const KNOWN_GAPS = new Set([41]);
const missing = [];
for (let i = 0; i <= maxNum; i++) if (!nums.includes(i) && !KNOWN_GAPS.has(i)) missing.push(i);
const dup = rows.map((r) => r.num).filter((n, i, a) => n !== null && a.indexOf(n) !== i);

const rowHtml = (r) => {
  const n = r.num ?? '—';
  const d = r.desc
    ? `<span style="display:block;font-size:12.5px;font-weight:400;color:var(--muted);line-height:1.6;margin-top:3px">${esc(r.desc)}</span>`
    : '';
  return `      <li data-num="${n}"><span class="n">${n}</span><a href="../docs/${r.file}">${esc(r.title)}${d}</a><span class="f">${r.file}</span></li>`;
};

const design = rows.filter((r) => r.num !== null && Number(r.num) <= 12);
const impl = rows.filter((r) => r.num !== null && Number(r.num) > 12);
const other = rows.filter((r) => r.num === null);

if (process.env.DUMP) {
  console.log(JSON.stringify({ total: rows.length, missing, dup, other: other.map((r) => r.file) }));
  for (const r of rows) console.log(`${r.num ?? '--'} | ${r.title} || ${r.desc}`);
  process.exit(0);
}

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>文档索引 —— 墨斗 Modou</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<header class="top">
  <a class="brand" href="index.html">墨斗 <span>Modou</span></a>
  <nav>
    <a href="index.html">首页</a>
    <a href="docs.html">文档索引</a>
    <a href="../README.md">README</a>
    <a href="https://github.com/tianfupanda/modou-harness">GitHub</a>
  </nav>
</header>

<main>

<section class="hero">
  <p class="mono" style="color:var(--accent);font-size:12.5px;letter-spacing:0.14em;margin:0 0 20px">文档索引 · 共 ${rows.length} 篇</p>

  <h1>从执行摘要到每一轮实测复盘</h1>

  <p class="lead">
    仓库 <code>docs/</code> 下全部 ${rows.length} 篇文档，按编号升序排列：编号 ${rows.filter((r) => r.num !== null).length}
    篇设计稿与实测记录，加 ${other.length} 篇不参与设计文档校验的附录。
    标题与说明均取自各文件的一级标题和开头引用块。
  </p>

  <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:28px;margin:44px 0 0">
    <div>
      <div class="mono" style="font-size:2.75rem;font-weight:700;line-height:1.05;letter-spacing:-0.03em;color:#ffffff">${rows.length}</div>
      <div style="font-size:13px;color:var(--muted);margin-top:8px">篇文档（<code>docs/*.md</code>）</div>
    </div>
    <div>
      <div class="mono" style="font-size:2.75rem;font-weight:700;line-height:1.05;letter-spacing:-0.03em;color:#ffffff">00–${String(maxNum).padStart(2, '0')}</div>
      <div style="font-size:13px;color:var(--muted);margin-top:8px">编号范围（缺 ${missing.join('、')}${dup.length ? `，${dup[0]} 有续篇` : ''}）</div>
    </div>
    <div>
      <div class="mono" style="font-size:2.75rem;font-weight:700;line-height:1.05;letter-spacing:-0.03em;color:#ffffff">${rows.filter((r) => /2026-12-0[34]/.test(r.desc)).length}</div>
      <div style="font-size:13px;color:var(--muted);margin-top:8px">篇记录 2026-12-03 / 04 的最新一轮</div>
    </div>
  </div>
  <p class="src">
    出处：<code>docs/</code> 目录实际存在的 <code>*.md</code> 文件 · 编号取自文件名前缀
  </p>
</section>

<section>
  <h2>设计与规格（00–12）</h2>
  <p class="note">这一组回答「要做什么、边界在哪、怎么验证」：执行摘要、需求契约、总体架构，每层的验收口径与风险表。</p>
  <ul class="docs">
${design.map(rowHtml).join('\n')}
  </ul>
</section>

<section>
  <h2>实现与实测（13–${String(maxNum).padStart(2, '0')}）</h2>
  <p class="note">
    ${impl.length} 篇的每一篇都对应一轮真实运行：做了什么、被哪个数字证明、哪些结论后来被自己的数据推翻。
    结论按当时口径写，被推翻的留在原地不删。
  </p>
  <ul class="docs">
${impl.map(rowHtml).join('\n')}
  </ul>
</section>

<section>
  <h2>附录</h2>
  <p class="note">不编号的文档：不参与 <code>check-consistency</code> / <code>verify-design-doc</code> 校验（两者只扫编号文档）。</p>
  <ul class="docs">
${other.map(rowHtml).join('\n')}
  </ul>
</section>

<section>
  <h2>怎么读</h2>
  <ol class="counter">
    <li><strong>先看结论再看过程</strong>：<a href="../docs/00-executive-summary.md">00 执行摘要</a> 与 <a href="../docs/26-implementation-status.md">26 实现状态口径</a>，后者区分「库已实现 / CLI 已接入 / 端到端验证过」三档。</li>
    <li><strong>只想用起来</strong>：读 <a href="../README.md">README</a> 的快速开始，再看 <a href="../docs/53-dogfooding-findings.md">53 用 modou 开发 modou 官网</a> 的四个真问题。</li>
    <li><strong>想看证据强度</strong>：<a href="../docs/44-gate-preregistered.md">44 预注册实验</a>、<a href="../docs/48-turn-composition.md">48 轮次花在哪</a>、<a href="../docs/50-shared-dir-rootcause.md">50 追了三次才找到真根因</a> 记的是「自己的判断被数据推翻」的过程。</li>
  </ol>
  <p class="src">出处：各篇文档开头的一级标题与状态引用块 · 链接相对本页写作 <code>../docs/&lt;file&gt;.md</code></p>
</section>

</main>

<footer>
  <p>墨斗 Modou · CLI 编程 harness · 文档为中文，代码/标识符/JSON 字段为英文</p>
  <p><a href="index.html">返回首页</a> · <a href="../README.md">README</a></p>
</footer>
</body>
</html>
`;

fs.writeFileSync('site/docs.html', html);
console.log('written', rows.length, 'items; missing', missing, 'dup', dup);