// 官网完整性测试：node --test site/site.test.ts（零依赖）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const SITE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(SITE, '..');

const read = (name: string) => fs.readFileSync(path.join(SITE, name), 'utf8');

const isExternal = (href: string) =>
  /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|$)/i.test(href);

/** 抽取 HTML 中的站内相对链接（href/src），去掉 query 与 hash */
function internalLinks(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/\b(?:href|src)="([^"]*)"/g)) {
    const raw = m[1].trim();
    if (isExternal(raw)) continue;
    out.push(raw.split('#')[0].split('?')[0]);
  }
  return out;
}

const exists = (abs: string) => fs.existsSync(abs) && fs.statSync(abs).isFile();

const PAGES = ['index.html', 'docs.html'];

/** 仓库 docs/ 下的真实文档名，作为「列全」的基准 */
const docsOnDisk = fs.readdirSync(path.join(ROOT, 'docs')).filter((f) => f.endsWith('.md'));

test('index.html 存在且标明项目名「墨斗」/「Modou」', () => {
  const html = read('index.html');
  assert.ok(/墨斗|Modou/.test(html), 'index.html 未出现产品名');
  assert.match(html, /<html[^>]*lang="zh-CN"/);
  // 内容取自 README 的四个必备板块
  for (const heading of ['一句话结论', '三条反证', '方案骨架', '实现状态']) {
    assert.ok(html.includes(heading), `index.html 缺少板块：${heading}`);
  }
  // 反证原文来自 README「现状是"边 grep 边猜"」
  assert.ok(html.includes('边 grep 边猜'), 'index.html 的反证应与 README 一致');
});

test('index.html 与 docs.html 的站内相对链接都指向真实文件', () => {
  let checked = 0;
  for (const page of PAGES) {
    const links = internalLinks(read(page));
    assert.ok(links.length > 0, `${page} 没有任何站内链接`);
    for (const href of links) {
      const abs = path.resolve(SITE, href);
      assert.ok(abs.startsWith(ROOT), `${page} 链接越出仓库：${href}`);
      assert.ok(exists(abs), `${page} 链接指向不存在的文件：${href}`);
      checked++;
    }
  }
  // 两页合计的站内链接数量下限，防止链接被悄悄删空
  assert.ok(checked >= 80, `站内链接总数过少：${checked}`);
});

test('docs.html 里列出的每个 docs/*.md 都真实存在', () => {
  const html = read('docs.html');
  const listed = new Set<string>();

  // 索引条目：<li data-num=".."><a href="../docs/xx.md">
  for (const m of html.matchAll(/<li data-num="([^"]*)">.*?<a href="(\.\.\/docs\/[^"]+\.md)"/g)) {
    listed.add(m[2]);
  }
  // 正文里任何形如 docs/xx.md 的引用
  for (const m of html.matchAll(/(?:\.\.\/)?docs\/[0-9a-z._-]+\.md/g)) {
    listed.add(m[0].startsWith('../') ? m[0] : `../${m[0]}`);
  }

  assert.ok(listed.size >= 30, `docs.html 列出的文档过少：${listed.size}`);
  for (const href of listed) {
    const abs = path.resolve(SITE, href);
    assert.ok(exists(abs), `docs.html 列出但文件不存在：${href}`);
  }

  // 列全：docs/ 下每个 .md 都应出现在索引里，且条数一一对应
  for (const f of docsOnDisk) {
    assert.ok(html.includes(`../docs/${f}"`), `docs.html 漏掉文档：${f}`);
  }
  assert.equal(listed.size, docsOnDisk.length, 'docs.html 索引条数与 docs/ 实际文档数不一致');
  assert.equal((html.match(/<li data-num="/g) ?? []).length, docsOnDisk.length, 'docs.html 的 <li> 条目数不符');
});

test('两个页面都有完整 HTML 骨架，docs.html 能返回首页', () => {
  for (const page of PAGES) {
    const html = read(page);
    assert.match(html, /^<!doctype html>/i, `${page} 缺少 doctype`);
    assert.match(html, /<html[^>]*lang="zh-CN"/, `${page} 缺少 lang="zh-CN"`);
    assert.match(html, /<meta charset="utf-8">/i, `${page} 缺少 charset`);
    assert.match(html, /<meta name="viewport"/, `${page} 缺少 viewport`);
    assert.match(html, /<title>[^<]+<\/title>/, `${page} 缺少 title`);
    assert.match(html, /<link rel="stylesheet" href="style\.css">/, `${page} 未引用 style.css`);
    assert.ok(/<h1[^>]*>[^<]+<\/h1>/.test(html), `${page} 缺少一级标题`);
  }
  const docs = read('docs.html');
  assert.ok(/<a href="index\.html"[^>]*>首页<\/a>|返回首页/.test(docs), 'docs.html 缺少返回首页的链接');
});

test('index.html 有出处标记，卖点可追溯到 docs', () => {
  const html = read('index.html');
  const srcBlocks = html.match(/class="src"/g) ?? [];
  assert.ok(srcBlocks.length >= 5, `出处标记过少：${srcBlocks.length}`);

  const docLinks = internalLinks(html).filter((h) => /^\.\.\/docs\/.+\.md$/.test(h));
  assert.ok(docLinks.length >= 10, `指向 docs 的引用过少：${docLinks.length}`);
  for (const href of docLinks) {
    assert.ok(exists(path.resolve(SITE, href)), `出处链接失效：${href}`);
  }
  // 出处表格给出「本页内容 → 出处」映射
  assert.ok(html.includes('本页所有论断均摘自仓库内文档'), 'index.html 缺少出处总表');
});

test('style.css 存在且中文字体优先', () => {
  const css = read('style.css');
  assert.ok(css.includes('-apple-system'));
  assert.ok(css.includes("'PingFang SC'"));
  assert.ok(css.includes("'Microsoft YaHei'"));
  assert.match(css, /--bg:\s*#[0-9a-f]{3,8}/i, 'style.css 未定义深色背景');
});

test('两页导航一致：都能到达首页、文档索引与 README', () => {
  for (const page of PAGES) {
    const html = read(page);
    for (const target of ['index.html', 'docs.html', '../README.md']) {
      assert.ok(html.includes(`href="${target}"`), `${page} 导航缺少 ${target}`);
    }
  }
});

test('VERIFY.md 存在，并给出带数字的检查结论', () => {
  const abs = path.join(SITE, 'VERIFY.md');
  assert.ok(exists(abs), 'site/VERIFY.md 不存在');
  const md = fs.readFileSync(abs, 'utf8');

  // 必须是逐项列出的检查结果
  assert.ok(md.includes('通过'), 'VERIFY.md 未给出通过结论');

  // 必须包含具体数字：链接数与文档数都要出现，且与仓库实际一致
  const numbers = [...md.matchAll(/\d+/g)].map((m) => Number(m[0]));
  assert.ok(numbers.length > 0, 'VERIFY.md 没有任何数字');
  assert.ok(numbers.includes(docsOnDisk.length), `VERIFY.md 未写出文档总数 ${docsOnDisk.length}`);

  let links = 0;
  for (const page of PAGES) links += internalLinks(read(page)).length;
  assert.ok(numbers.includes(links), `VERIFY.md 未写出站内链接总数 ${links}`);

  // 报告里点名的测试名必须与真实用例对得上
  for (const t of ['站内相对链接', 'docs/*.md', 'VERIFY.md']) {
    assert.ok(md.includes(t), `VERIFY.md 缺少检查项：${t}`);
  }
});
