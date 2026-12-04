// 一次性构建脚本：读取 docs/*.md 生成 site/docs.html（占位页）
import fs from 'node:fs';

const esc = (s) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const files = fs
  .readdirSync('docs')
  .filter((f) => f.endsWith('.md'))
  .sort();

const rows = files
  .map((f) => {
    const h1 = fs
      .readFileSync(`docs/${f}`, 'utf8')
      .split('\n')
      .find((l) => l.startsWith('# ')) || '';
    const raw = h1.replace(/^#+\s*/, '').trim();
    const m = f.match(/^(\d+)-/);
    const num = m ? m[1] : '—';
    const title = esc(
      raw.replace(/^\d+(\.\d+)?\.?\s+/, '').replace(/^墨斗 Modou\s*[—-]\s*/, '').trim() || raw,
    );
    return `      <li data-num="${num}"><span class="n">${num}</span><a href="../docs/${f}">${title}</a><span class="f">${f}</span></li>`;
  })
  .join('\n');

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
  </nav>
</header>

<main>

<section class="hero">
  <h1>文档索引</h1>
  <p class="lead">本页列出仓库 <code>docs/</code> 下全部 ${files.length} 篇文档的编号与标题，内容由脚本直接读取各文件的一级标题生成。</p>
  <p class="note">此页目前是占位结构：只做索引与跳转，暂不渲染正文。返回 <a href="index.html">首页</a>。</p>
  <p class="src">出处：<code>docs/</code> 目录实际存在的 <code>*.md</code> 文件</p>
</section>

<section>
  <h2>全部文档（${files.length}）</h2>
  <ul class="docs">
${rows}
  </ul>
  <p class="src">链接相对本页写作 <code>../docs/&lt;file&gt;.md</code> · 标题取自各文件一级标题</p>
</section>

</main>

<footer>
  <p>墨斗 Modou · CLI 编程 harness</p>
  <p><a href="index.html">返回首页</a> · <a href="../README.md">README</a></p>
</footer>
</body>
</html>
`;

fs.writeFileSync('site/docs.html', html);
console.log(`wrote site/docs.html (${html.length} chars, ${files.length} docs)`);
