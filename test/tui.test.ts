// TUI 行为测试：用真实 ANSI 输出喂进屏幕模拟器，断言"屏幕上真的长这样"。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Screen } from './screen.ts';
import { Tui, width } from '../src/tui.ts';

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