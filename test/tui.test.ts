// TUI 行为测试：用真实 ANSI 输出喂进屏幕模拟器，断言"屏幕上真的长这样"。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Screen } from './screen.ts';
import { Tui, width } from '../src/tui.ts';
import { highlightCounts } from '../src/ansi.ts';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/** 捕获 Tui 写到 stdout 的字节，喂进模拟器。 */
function capture(cols = 100, rows = 24) {
  const screen = new Screen(cols, rows);
  const orig = process.stdout.write.bind(process.stdout);
  const origCols = process.stdout.columns, origRows = process.stdout.rows;
  Object.defineProperty(process.stdout, 'columns', { value: cols, configurable: true });
  Object.defineProperty(process.stdout, 'rows', { value: rows, configurable: true });
  (process.stdout as any).write = (chunk: string) => { screen.feed(String(chunk)); return true; };
  const restore = () => {
    (process.stdout as any).write = orig;
    Object.defineProperty(process.stdout, 'columns', { value: origCols, configurable: true });
    Object.defineProperty(process.stdout, 'rows', { value: origRows, configurable: true });
  };
  return { screen, restore };
}

test('TUI: 备用屏进出序列正确', () => {
  const { screen, restore } = capture();
  const t = new Tui({ enabled: true });
  let out = '';
  const orig = process.stdout.write;
  (process.stdout as any).write = (c: string) => { out += c; screen.feed(String(c)); return true; };
  t.start();
  assert.match(out, /\x1b\[\?1049h/, '必须进入备用屏');
  assert.match(out, /\x1b\[\?25l/, '必须隐藏光标');
  t.stop();
  restore();
  assert.match(out, /\x1b\[\?1049l/, '必须退出备用屏');
  assert.match(out, /\x1b\[\?25h/, '必须恢复光标');
});

test('TUI: 双栏布局——左右分栏、右栏展示任务与进度', () => {
  const { screen, restore } = capture(100, 24);
  const t = new Tui({ enabled: true });
  t.start();
  t.setStatus('EXECUTING');
  t.setTasks([
    { id: '1', subject: '读取入口', status: 'completed' },
    { id: '2', subject: '修复类型错误', status: 'in_progress' },
    { id: '3', subject: '跑测试', status: 'pending' },
  ]);
  t.push('⏺ 我先定位入口');
  t.endStream();

  const txt = screen.text();
  restore();
  t.stop();

  assert.ok(txt.includes('任务'), '右栏要有标题');
  assert.ok(txt.includes('✓ 读取入口'), '完成项用 ✓');
  assert.ok(txt.includes('● 修复类型错误'), '进行中用 ●');
  assert.ok(txt.includes('○ 跑测试'), '待办用 ○');
  assert.ok(txt.includes('进度 1/3'), '要显示进度计数');
  assert.ok(txt.includes('我先定位入口'), '左栏要有流式内容');
  // 竖线必须落在同一个"显示列"（不能用数组下标：宽字符占两个格子，行尾空单元会被裁掉）
  const barCols: number[] = [];
  for (let i = 0; i < 20; i++) {
    const line = screen.line(i);
    const at = line.indexOf('│');
    if (at < 0) continue;
    barCols.push(width(line.slice(0, at)));
  }
  assert.ok(barCols.length >= 10, `分隔线太少：${barCols.length}`);
  assert.equal(new Set(barCols).size, 1, `竖线错位：出现在显示列 ${[...new Set(barCols)]}`);
});

test('TUI: 每行宽度不超出终端（否则终端自动折行会撕裂画面）', () => {
  const cols = 100;
  const { screen, restore } = capture(cols, 24);
  const t = new Tui({ enabled: true });
  t.start();
  t.push('⏺ ' + '这是一段很长很长的中文内容'.repeat(6));
  t.appendStream('text', '流式输出也不应该超出宽度'.repeat(8));
  t.endStream();
  restore();
  t.stop();
  for (let i = 0; i < 22; i++) {
    const w = width(screen.line(i));
    assert.ok(w <= cols, `第 ${i} 行宽 ${w} 超过 ${cols}：${screen.line(i).slice(0, 60)}`);
  }
});

test('TUI: 任务状态变化后右栏立即反映', () => {
  const { screen, restore } = capture(100, 24);
  const t = new Tui({ enabled: true });
  t.start();
  t.setTasks([{ id: '1', subject: '改代码', status: 'pending' }]);
  assert.ok(screen.text().includes('○ 改代码'));
  t.setTasks([{ id: '1', subject: '改代码', status: 'completed' }]);
  restore();
  t.stop();
  assert.ok(screen.text().includes('✓ 改代码'), '状态更新必须重绘');
  assert.ok(!screen.text().includes('○ 改代码'), '旧状态不能残留');
});

test('TUI: usage 面板显示 token 计数', () => {
  const { screen, restore } = capture(100, 24);
  const t = new Tui({ enabled: true });
  t.start();
  t.setUsage({ input: 12400, output: 800, cacheRead: 9000, cacheCreate: 0 });
  t.setStatus('EXECUTING');
  const txt = screen.text();
  restore();
  t.stop();
  assert.ok(txt.includes('12.4k in'), '要有读入 token');
  assert.ok(txt.includes('800 out'), '要有输出 token');
  assert.ok(txt.includes('cached'), '命中缓存时要显示');
  assert.ok(txt.includes('EXECUTING'), '要有状态行');
});

test('TUI: thinking 折叠成一行，不刷屏', () => {
  const { screen, restore } = capture(100, 24);
  const t = new Tui({ enabled: true });
  t.start();
  t.appendStream('thinking', '第一行思考\n第二行思考\n第三行');
  t.appendStream('text', '答复正文');
  t.endStream();
  const txt = screen.text();
  restore();
  t.stop();
  assert.ok(txt.includes('思考'), 'thinking 要可见');
  assert.ok(txt.includes('答复正文'), '正文要可见');
  assert.ok(!txt.includes('第二行思考'), 'thinking 不应逐行刷屏');
});

test('TUI: 非 TTY 时退化为纯流式（不加任何控制序列）', () => {
  let out = '';
  const orig = process.stdout.write;
  (process.stdout as any).write = (c: string) => { out += c; return true; };
  const t = new Tui({ enabled: false });
  t.start();
  t.appendStream('text', 'hello');
  t.endStream();
  t.stop();
  (process.stdout as any).write = orig;
  assert.equal(out.includes('\x1b[?1049h'), false, '非 TTY 不得进入备用屏');
  assert.match(out, /hello/);
});
// ── 62 章：TUI 视觉对齐官网设计 ──────────────────────────
//
// 官网 site/index.html 的 02 节定义了 CLI 的视觉语言，这次把它落到真实 TUI。
// 这些断言守住"视觉契约"——一旦有人改回旧样式，这里会红。
// 为什么值得测：界面是用户唯一能看见的东西，却最容易在重构中被顺手改掉。
import { readFileSync } from 'node:fs';
const TUI_SRC = readFileSync(new URL('../src/tui.ts', import.meta.url), 'utf8');
const CLI_SRC = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');

test('62: 提示符是 ➜ 亮绿 + 方块光标（对齐官网）', () => {
  assert.match(TUI_SRC, /BRIGHT_GREEN\}➜\$\{RESET\}/, '提示符必须是 ➜');
  assert.ok(!/\$\{BOLD\}\$\{CYAN\}>/.test(TUI_SRC), '不能退回旧的 > 提示符');
  assert.ok(TUI_SRC.includes('▌'), '必须有方块光标');
  // 63 章改主意了：**不要**定时闪烁。实测每 560ms 整屏重绘会让输入框抖动、
  // 把用户正在敲的字盖掉（用户直接报障）。光标改为常亮，只在内容变化时重绘。
  assert.ok(!/caretTimer/.test(TUI_SRC), '不能有光标定时器——会造成输入框抖动');
});

test('62: 空输入时显示「输入你的任务…」占位提示', () => {
  assert.ok(TUI_SRC.includes('输入你的任务…'), '缺占位提示');
  // 占位必须是淡色，且带光标
  assert.match(TUI_SRC, /DIM\}输入你的任务…\$\{RESET\}/);
});

test('62: 任务三态配色对齐官网（✓灰 / ●琥珀 / ○淡）', () => {
  assert.match(TUI_SRC, /\$\{GREY\}✓\$\{RESET\}/, '完成用灰色 ✓');
  assert.match(TUI_SRC, /\$\{AMBER\}●\$\{RESET\}/, '进行中用琥珀 ●');
  assert.match(TUI_SRC, /\$\{DIM\}○\$\{RESET\}/, '待办用淡色 ○');
  assert.ok(TUI_SRC.includes('38;5;214'), 'AMBER 要定义成 214（官网 --amber）');
});

test('62: 用量与状态行对齐官网', () => {
  // cached 必须单独一行（官网是两行排版，不是挤在一行）
  assert.match(TUI_SRC, /if \(this\.usage\.cacheRead\) out\.push/, 'cached 要单独一行');
  // READY 用亮绿
  assert.match(TUI_SRC, /\$\{BRIGHT_GREEN\}\$\{this\.status\}/, '状态行要亮绿');
  assert.ok(TUI_SRC.includes('── 进度'), '缺进度行');
});

test('62: 工具行配色对齐官网（⏺绿 / 路径琥珀 / 计数着色）', () => {
  assert.ok(CLI_SRC.includes('ESC38_114}⏺'), '⏺ 要亮绿');
  assert.match(CLI_SRC, /function colorizeArgs/, '文件路径要单独着色');
  assert.ok(CLI_SRC.includes('38;5;214'), '路径用琥珀 214');
  // 65 章把着色抽到 ansi.ts（cli.ts 有顶层 main()，里面的纯函数无法测试）
  const ANSI_SRC = readFileSync(new URL('../src/ansi.ts', import.meta.url), 'utf8');
  assert.match(ANSI_SRC, /export function highlightCounts/, '测试计数要着色');
  // 那个死代码（${ok ? '' : ''}）必须清掉
  assert.ok(!/\$\{ok \? '' : ''\}/.test(CLI_SRC), '残留的死代码要清掉');
});

test('63: 输入必须走原始模式逐键处理（readline 会与 TUI 抢终端）', () => {
  // readline 只在整行回车后交付文本，打字过程中 TUI 不知道 → 占位提示叠在输入上。
  const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  assert.match(cli, /setRawMode\?\.\(true\)/, '必须进原始模式');
  assert.match(cli, /on\('keypress'/, '必须逐键处理');
  assert.ok(!/for await \(const line of rl\)/.test(cli), '不能再用 readline 逐行迭代');
  // 67 章改成多行输入：回车插入换行，Ctrl+D 才提交
  assert.match(cli, /key\?\.name === 'return'[\s\S]{0,140}setInput\(tui\.getInput\(\) \+ '\\n'\)/, '回车要插入换行而非提交');
  assert.match(cli, /key\?\.ctrl && key\.name === 'd'/, 'Ctrl+D 才是提交键');
});

test('63: 交互模式也必须写证据包（出口不能只开在 -p 路径）', () => {
  // 「出口缺失」第 4 次复发：53 章证据包 / 58 章 stats / 59 章 --json / 这次交互模式。
  const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  const loop = cli.slice(cli.indexOf("stdin.on('keypress'"));
  assert.match(loop.slice(0, 2500), /writeEvidence\(/, '交互模式也要落证据包');
});

test('63: 差量重绘必须是行为，不是"代码里有这个字符串"', () => {
  // 实测：spinner 120ms 一次整屏重写，每秒 8 次全屏擦画 →
  // 左栏抖，且**右栏任务清单一并被重画**（用户原话）。
  //
  // 初版这条只断言源码里有 lastFrame / 行定位串——**变异验证抓不住**
  // （把差量判断那行删掉，字符串还在）。改成真的渲两帧、比对输出。
  const tui = new Tui({ enabled: true, silent: false });
  const chunks: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (c: any) => { chunks.push(String(c)); return true; };
  try {
    (tui as any).started = true;
    (tui as any).enabled = true;
    (tui as any).cols = 100;
    (tui as any).rows = 20;
    // 注意 push() 内部就会 render()，所以捕获到的就是首帧
    chunks.length = 0;
    tui.push('第一行内容');
    const f1 = chunks.join('');
    assert.ok(f1.length > 0, `第 1 帧应有输出，实际 ${f1.length} 字节`);
    chunks.length = 0;
    tui.render();                     // 内容没变 → 不该输出任何字节
    const f2 = chunks.join('');
    chunks.length = 0;
    tui.push('第二行内容');
    tui.render();
    const f3 = chunks.join('');

    assert.ok(!f1.includes('\x1b[H'), '不能再用整屏回左上角');
    assert.equal(f2, '', `内容没变时不该有任何输出，实际 ${f2.length} 字节`);
    assert.ok(f3.length > 0, '内容变了必须有输出');
    assert.ok(f3.length < f1.length, `差量(${f3.length}) 应小于全画(${f1.length})`);
  } finally {
    (process.stdout as any).write = orig;
    tui.stop();
  }
});

test('63: thinking 文本不能取尾部滑动窗口（会横向滚动）', () => {
  // 先前用 `txt.slice(-N)`：thinking 每长一个字符，整段文字左移一格 → 视觉上在跳。
  assert.ok(!/txt\.slice\(-Math\.max/.test(TUI_SRC), '不能用尾部切片（会滚动）');
  assert.match(TUI_SRC, /txt\.slice\(0, room - 1\)/, '应从开头取定长');
});

test('63: 回车必须同时认 return 与 enter（管道输入的 \\n 是 enter）', () => {
  // 实测 bug：真终端发 \r → name='return'；管道/重定向的 \n → name='enter'。
  // 只认 return 的话，脚本化和 CI 里回车完全没反应（"打了字但任务不执行"）。
  const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  assert.match(cli, /key\?\.name === 'return' \|\| key\?\.name === 'enter'/, '两种键名都要认');
});

test('65: 测试计数着色只在 >0 时生效，且按 key=value 精确匹配', () => {
  // 两个实测 bug：
  //   1. `fail=0` 被染红（0 是好消息，不该用告警色）
  //   2. 正则 `(\d+)\s*(失败|fail)` 在 `pass=3 fail=0` 上命中 **`3 fail`**，
  //      把 pass 的 3 当成 fail 的数染红了
  //
  // **这条测试必须 import 真实现**。前两版都是"复刻一份逻辑"去验，
  // 变异验证全部抓不住（撤掉 >0 判断照样绿）——第 7 次踩"测试守着自己的影子"。
  // 为此把函数抽到 src/ansi.ts（cli.ts 有顶层 main() 不能 import）。
  const GREEN = '\x1b[38;5;114m';
  const RED = '\x1b[31m';

  // fail=0 不能红；pass=3 要绿
  const a = highlightCounts('pass=3 fail=0');
  assert.ok(!a.includes(RED), 'fail=0 不能染红');
  assert.ok(a.includes(GREEN), 'pass=3 要染绿');

  // pass=0 不能绿；fail=2 要红
  const b = highlightCounts('pass=0 fail=2');
  assert.ok(b.includes(RED), 'fail=2 要染红');
  assert.ok(!b.includes(GREEN), 'pass=0 不能染绿');

  // 中文格式同样要认
  assert.ok(!highlightCounts('3 通过 0 失败').includes(RED), '0 失败不染红');
  assert.ok(highlightCounts('0 通过 2 失败').includes(RED), '2 失败要染红');
});



test('66: cd 检查必须排在白名单之前（否则有用提示永远到不了模型）', () => {
  // 实测事故：模型 `cd /abs/path && <写文件>` 被白名单当"未知命令"拒，
  // 而"不需要 cd，工作目录已经是仓库根"这条提示根本没机会出现。
  // 它于是反复换法子探测目录，34 轮零写入、烧掉 47 万 token。
  //
  // 判据：对 `cd` 的报错必须是"不需要 cd"，不能是"不在白名单"。
  const src = readFileSync(new URL('../src/tools.ts', import.meta.url), 'utf8');
  const cdIdx = src.indexOf('不需要 cd');
  const wlIdx = src.indexOf('不在白名单');
  assert.ok(cdIdx > 0, '必须有 cd 提示');
  assert.ok(wlIdx > 0, '必须有白名单检查');
  assert.ok(cdIdx < wlIdx, `cd 检查(${cdIdx}) 必须在白名单(${wlIdx}) 之前`);
});

// ── 67 章：多行任务输入 ──────────────────────────────────
//
// 用户要求支持多行任务指令。键位（用户拍板）：
//   回车  → 插入换行
//   Ctrl+D → 提交整段
//   Ctrl+C → 退出 / Ctrl+U → 清空
test('67: 回车插入换行，Ctrl+D 提交，Ctrl+C 退出', () => {
  const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  const block = cli.slice(cli.indexOf("stdin.on('keypress'"));
  // 回车 → 插入 \n，不能提交
  assert.match(block.slice(0, 900), /name === 'return' \|\| key\?\.name === 'enter'[\s\S]{0,120}\+ '\\n'/,
    '回车必须插入换行');
  // Ctrl+D → 提交
  assert.match(block.slice(0, 1200), /key\?\.ctrl && key\.name === 'd'[\s\S]{0,200}onSubmit/,
    'Ctrl+D 必须触发提交');
  // Ctrl+C → 退出
  assert.match(block.slice(0, 400), /key\?\.ctrl && key\.name === 'c'[\s\S]{0,80}process\.exit/,
    'Ctrl+C 必须退出');
});

test('67: 多行输入要真的渲染成多行（不能只显示最后一行）', () => {
  const src = TUI_SRC;
  // 输入区行数要参与布局计算，否则多行会盖住内容
  assert.match(src, /inputRows/, '输入区行数必须参与 bodyRows 计算');
  assert.match(src, /MAX_INPUT_ROWS/, '要有上限，防止长任务吃掉整屏');
  // 续行要有视觉区分（不能和首行一样用 ➜）
  assert.match(src, /i === 0[\s\S]{0,100}➜/, '首行才用 ➜，续行缩进');
  // 空输入时要告诉用户怎么提交
  assert.match(src, /Ctrl\+D 提交/, '必须提示提交键');
});

test('67: 多行输入的行为验证（渲染真跑）', () => {
  const { Tui } = require('../src/tui.ts');
  const t = new Tui({ enabled: true, silent: false });
  const chunks: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (c: any) => { chunks.push(String(c)); return true; };
  try {
    (t as any).started = true; (t as any).enabled = true;
    (t as any).cols = 100; (t as any).rows = 24;
    t.setInput('第一行任务\n第二行任务');
    const out = chunks.join('');
    assert.ok(out.includes('第一行任务'), '第一行必须可见');
    assert.ok(out.includes('第二行任务'), '第二行必须可见');
    assert.ok(out.includes('2 行'), '要显示当前行数');
  } finally {
    (process.stdout as any).write = orig;
    t.stop();
  }
});
