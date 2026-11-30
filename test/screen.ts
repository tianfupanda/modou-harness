// 最小 ANSI 屏幕模拟器：把 TUI 的输出还原成字符网格，用于确定性断言。
// 存在理由：`script`+`sed` 会把光标定位序列剥掉，多帧渲染被串成一帧——用它验证会得出错误结论。
import { width } from '../src/tui.ts';

export class Screen {
  rows: string[][];
  r = 0;
  c = 0;
  cols: number;
  rowsN: number;
  constructor(cols: number, rowsN: number) {
    this.cols = cols;
    this.rowsN = rowsN;
    this.rows = Array.from({ length: rowsN }, () => Array(cols).fill(' '));
  }

  feed(data: string): void {
    let i = 0;
    while (i < data.length) {
      const esc = /^\x1b\[([0-9;?]*)([A-Za-z])/.exec(data.slice(i));
      if (esc) {
        this.csi(esc[1], esc[2]);
        i += esc[0].length;
        continue;
      }
      const ch = String.fromCodePoint(data.codePointAt(i)!);
      if (ch === '\r') { this.c = 0; i++; continue; }
      if (ch === '\n') { this.r = Math.min(this.rowsN - 1, this.r + 1); i++; continue; }
      if (ch === '\x1b') { i += 2; continue; }
      this.put(ch);
      i += ch.length;
    }
  }

  private csi(params: string, final: string): void {
    switch (final) {
      case 'H': {
        // `\x1b[H` 只有一个参数（行缺省=1），必须给列一个默认值：
        // 直接解构会让 c=undefined，c-1=NaN，之后每个字符都写进 NaN 下标而被静默丢弃。
        const args = params.split(';').map(n => Number(n)).map(n => (Number.isFinite(n) && n > 0 ? n : 1));
        const r = args[0] ?? 1, c = args[1] ?? 1;
        this.r = Math.min(this.rowsN - 1, r - 1);
        this.c = Math.min(this.cols - 1, c - 1);
        break;
      }
      case 'K': this.rows[this.r].fill(' ', this.c); break;
      case 'J': this.rows = Array.from({ length: this.rowsN }, () => Array(this.cols).fill(' ')); break;
      default: break; // m / ?25h 等不影响字符网格
    }
  }

  private put(ch: string): void {
    const w = width(ch);
    if (this.c >= this.cols) return;
    this.rows[this.r][this.c] = ch;
    if (w === 2 && this.c + 1 < this.cols) this.rows[this.r][this.c + 1] = '';
    this.c += w;
  }

  line(n: number): string { return this.rows[n].join('').replace(/\s+$/, ''); }
  text(): string { return this.rows.map((_, i) => this.line(i)).join('\n'); }
}