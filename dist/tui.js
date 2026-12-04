const ESC = '\x1b[';
const RESET = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const RED = `${ESC}31m`;
const GREEN = `${ESC}32m`;
const YELLOW = `${ESC}33m`;
const BLUE = `${ESC}34m`;
const MAGENTA = `${ESC}35m`;
const CYAN = `${ESC}36m`;
export const ANSI_RE = /\x1b\[[0-9;]*m/g;
/** 显示宽度：CJK/emoji 占 2 列，组合字符 0 列，ANSI 转义 0 列。 */
export function width(s) {
    let w = 0;
    // 先剥掉 ANSI：否则 "\x1b[31m" 里的 "[31m" 会被算成 4 列，彩色行的右边框全部错位。
    for (const ch of s.replace(ANSI_RE, '')) {
        const cp = ch.codePointAt(0);
        if (cp === 0x200d || (cp >= 0x300 && cp <= 0x36f) || (cp >= 0xfe00 && cp <= 0xfe0f))
            continue;
        if (cp < 32)
            continue;
        w += isWide(cp) ? 2 : 1;
    }
    return w;
}
function isWide(cp) {
    return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0x303e) || (cp >= 0x3041 && cp <= 0x33ff)
        || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xa000 && cp <= 0xa4cf)
        || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f)
        || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f)
        || (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x20000 && cp <= 0x3fffd);
}
/** 按显示宽度硬折行（不破 ANSI 序列）。 */
export function wrap(text, max) {
    const out = [];
    for (const raw of text.split('\n')) {
        if (width(raw) <= max) {
            out.push(raw);
            continue;
        }
        let line = '', w = 0, i = 0;
        while (i < raw.length) {
            const ansi = /^\x1b\[[0-9;]*m/.exec(raw.slice(i));
            if (ansi) {
                line += ansi[0];
                i += ansi[0].length;
                continue;
            }
            const ch = String.fromCodePoint(raw.codePointAt(i));
            const cw = width(ch);
            if (w + cw > max) {
                out.push(line);
                line = '';
                w = 0;
            }
            line += ch;
            w += cw;
            i += ch.length;
        }
        out.push(line);
    }
    return out;
}
/** 按显示宽度截断并在尾部补空格，保证列对齐。 */
function pad(s, w) {
    const cur = width(s);
    if (cur > w) {
        // 逐字符截断（保留 ANSI 序列，它们不占宽度）
        let out = '', acc = 0, i = 0;
        while (i < s.length) {
            const ansi = /^\x1b\[[0-9;]*m/.exec(s.slice(i));
            if (ansi) {
                out += ansi[0];
                i += ansi[0].length;
                continue;
            }
            const ch = String.fromCodePoint(s.codePointAt(i));
            const cw = width(ch);
            if (acc + cw > w)
                break;
            out += ch;
            acc += cw;
            i += ch.length;
        }
        return out + RESET + ' '.repeat(Math.max(0, w - acc));
    }
    return s + ' '.repeat(w - cur);
}
export class Tui {
    left = [];
    tasks = [];
    status = 'IDLE';
    input = '';
    usage = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
    partial = ''; // 当前正在流的助手文本
    thinking = ''; // 当前 thinking 文本（累积）
    inThinking = false;
    spinner = 0;
    spinnerTimer;
    enabled;
    /** 静默：连纯流式都不写 stdout（--json 用，stdout 只能有一个 JSON 文档）。 */
    silent = false;
    started = false;
    cols = 80;
    rows = 24;
    onResize = () => { this.cols = process.stdout.columns || 80; this.rows = process.stdout.rows || 24; this.render(); };
    constructor(opts = {}) {
        this.silent = opts.silent ?? false;
        this.enabled = !this.silent && (opts.enabled ?? (process.stdout.isTTY === true && process.env.MODOU_PLAIN !== '1'));
        this.cols = process.stdout.columns || 80;
        this.rows = process.stdout.rows || 24;
    }
    start() {
        if (!this.enabled || this.started)
            return;
        this.started = true;
        process.stdout.write(`${ESC}?1049h${ESC}?25l`); // 备用屏 + 隐藏光标
        process.on('SIGWINCH', this.onResize);
        this.tick();
    }
    tick() {
        if (this.spinnerTimer)
            return;
        this.spinnerTimer = setInterval(() => {
            if (this.status === 'EXECUTING' || this.status === 'PLANNING' || this.status === 'VERIFYING') {
                this.spinner = (this.spinner + 1) % SPIN;
                this.render();
            }
        }, 120);
    }
    stop() {
        if (!this.enabled || !this.started)
            return;
        if (this.spinnerTimer) {
            clearInterval(this.spinnerTimer);
            this.spinnerTimer = undefined;
        }
        process.off('SIGWINCH', this.onResize);
        process.stdout.write(`${ESC}?25h${ESC}?1049l`); // 显示光标 + 退出备用屏
        this.started = false;
    }
    setStatus(s) { this.status = s; this.render(); }
    setTasks(t) { this.tasks = t; this.render(); }
    setUsage(u) { this.usage = u; }
    /** 追加一条"不可变"的历史行（工具调用、用户输入等）。 */
    push(line) {
        if (this.silent)
            return;
        if (!this.enabled) {
            process.stdout.write(line + '\n');
            return;
        }
        this.left.push({ text: line });
        this.trim();
        this.render();
    }
    /** 流式文本：累积后重绘（不逐字符写屏，避免撕裂）。 */
    appendStream(kind, delta) {
        if (this.silent)
            return;
        if (!this.enabled) {
            process.stdout.write(delta);
            return;
        }
        if (kind === 'thinking') {
            this.inThinking = true;
            this.thinking += delta;
        }
        else {
            if (this.inThinking) {
                this.flushThinking();
            }
            this.partial += delta;
        }
        this.render();
    }
    flushThinking() {
        if (!this.thinking)
            return;
        const lines = this.thinking.split('\n').filter(l => l.trim());
        // thinking 折叠成一行摘要（默认不刷屏，和 Claude Code 一致）
        this.left.push({ text: `${DIM}${MAGENTA}✻ 思考${RESET} ${DIM}${lines.slice(0, 1).join(' ').slice(0, 120)}${lines.length > 1 ? ` …(${lines.length} 行)` : ''}${RESET}` });
        this.thinking = '';
        this.inThinking = false;
    }
    /** 结束当前流式段落，把它冻结进历史。 */
    endStream() {
        if (this.silent)
            return;
        if (!this.enabled) {
            process.stdout.write('\n');
            return;
        }
        this.flushThinking();
        if (this.partial.trim()) {
            const lines = this.partial.replace(/\s+$/, '').split('\n');
            lines.forEach((l, i) => this.left.push({ text: i === 0 ? `${CYAN}⏺${RESET} ${l}` : `  ${l}` }));
        }
        this.partial = '';
        this.trim();
        this.render();
    }
    setInput(s) { this.input = s; this.render(); }
    trim() {
        const max = Math.max(200, (this.rows - 4) * 4);
        if (this.left.length > max)
            this.left = this.left.slice(-max);
    }
    render() {
        if (!this.enabled || !this.started)
            return;
        const cols = this.cols, rows = this.rows;
        const rightW = Math.min(44, Math.max(24, Math.floor(cols * 0.34)));
        const leftW = cols - rightW - 1;
        const bodyRows = rows - 3; // 顶部 1 行 + 分隔 1 行 + 输入 1 行
        const leftLines = this.buildLeft(leftW, bodyRows);
        const rightLines = this.buildRight(rightW, bodyRows);
        const out = [`${ESC}H`];
        for (let i = 0; i < bodyRows; i++) {
            const l = leftLines[i] ?? '';
            const r = rightLines[i] ?? '';
            out.push(pad(' ' + l, leftW) + `${DIM}│${RESET}` + pad(' ' + r, rightW) + '\r\n');
        }
        // 分隔线
        out.push(`${DIM}${'─'.repeat(cols)}${RESET}\r\n`);
        // 输入行
        const prompt = `${BOLD}${CYAN}>${RESET} `;
        const avail = cols - 3;
        const inputLines = wrap(this.input || '', avail);
        const shown = inputLines[inputLines.length - 1] ?? '';
        out.push(prompt + shown.slice(0, avail) + `${ESC}K`);
        process.stdout.write(out.join(''));
    }
    buildLeft(w, rows) {
        const items = [];
        for (const l of this.left)
            items.push(...wrap(l.text, w));
        if (this.thinking) {
            const spin = SPINNER[this.spinner];
            const txt = this.thinking.split('\n').filter(x => x.trim()).slice(-2).join(' ');
            items.push(...wrap(`${MAGENTA}${spin} Thinking…${RESET} ${DIM}${txt.slice(-Math.max(10, w - 14))}${RESET}`, w));
        }
        if (this.partial) {
            const lines = this.partial.split('\n');
            lines.forEach((l, i) => items.push(...wrap(i === 0 ? `${CYAN}⏺${RESET} ${l}` : `  ${l}`, w)));
        }
        return items.slice(-rows);
    }
    buildRight(w, rows) {
        const out = [`${BOLD}任务${RESET}`];
        if (!this.tasks.length) {
            out.push(`${DIM}（模型还没有列出清单）${RESET}`);
        }
        else {
            for (const t of this.tasks) {
                const mark = t.status === 'completed' ? `${GREEN}✓${RESET}`
                    : t.status === 'in_progress' ? `${YELLOW}●${RESET}` : `${DIM}○${RESET}`;
                const body = t.status === 'completed' ? `${DIM}${t.subject}${RESET}` : t.subject;
                out.push(...wrap(`${mark} ${body}`, w));
            }
            const done = this.tasks.filter(t => t.status === 'completed').length;
            out.push(`${DIM}── 进度 ${done}/${this.tasks.length} ──${RESET}`);
        }
        out.push('');
        const cache = this.usage.cacheRead ? ` ${DIM}cached ${this.fmt(this.usage.cacheRead)}${RESET}` : '';
        out.push(`${DIM}${this.fmt(this.usage.input)} in / ${this.fmt(this.usage.output)} out${RESET}${cache}`);
        out.push(`${DIM}${this.status}${RESET}`);
        return out.slice(0, rows);
    }
    fmt(n) { return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n); }
}
const SPINNER = ['✻', '✽', '✶', '✳', '✢', '✳', '✶', '✽'];
const SPIN = SPINNER.length;
