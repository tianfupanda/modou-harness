const ESC = '\x1b[';
/** 输入区最多显示几行（67 章多行输入）。超出只显示尾部。 */
const MAX_INPUT_ROWS = 3;
const RESET = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const RED = `${ESC}31m`;
const GREEN = `${ESC}32m`;
const YELLOW = `${ESC}33m`;
const BLUE = `${ESC}34m`;
const MAGENTA = `${ESC}35m`;
const CYAN = `${ESC}36m`;
// 官网设计用的两个额外色（site/style.css 的 --amber / --green）
const AMBER = `${ESC}38;5;214m`; // 任务进行中
const BRIGHT_GREEN = `${ESC}38;5;114m`; // ⏺ 助手行、➜ 提示符、READY
const GREY = `${ESC}38;5;245m`; // 已完成任务（比 DIM 可读）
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
    /** 光标相位。只用来在"有内容"和"空占位"之间切换视觉，不做定时闪烁。 */
    caretOn = true;
    /** 上一帧的每一行内容，用来做差量重绘（63 章：整屏重写会抖）。 */
    lastFrame = [];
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
        // **刻意不做光标闪烁定时器**（63 章）。
        // 每 560ms 重绘整屏会让输入框不停跳动、把正在敲的字盖掉——实测用户直接报障。
        // 正确做法：光标常亮，只在内容变化时重绘（见 setInput）。
        // 闪烁是装饰，抖动是缺陷；两者冲突时选不抖。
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
    /** 当前输入内容（原始模式下由 CLI 逐键维护，TUI 只负责画）。 */
    getInput() { return this.input; }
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
        // 输入区最多显示 MAX_INPUT_ROWS 行（67 章多行输入）。
        // 超出就只显示尾部，并标注"N 行"——不然长任务会把整个屏幕吃掉。
        const inputLinesAll = this.input.length === 0
            ? ['']
            : wrap(this.input, Math.max(1, cols - 3 - 2)); // 给 ➜ 和光标留位
        const shown = inputLinesAll.slice(-MAX_INPUT_ROWS);
        const inputRows = Math.max(1, shown.length);
        const bodyRows = rows - 2 - inputRows; // 顶部分隔 1 行 + 底部分隔 1 行 + 输入区
        const leftLines = this.buildLeft(leftW, bodyRows);
        const rightLines = this.buildRight(rightW, bodyRows);
        // ── 差量重绘（63 章）────────────────────────────
        //
        // 原先每帧 `\x1b[H` 回左上角 + 整屏重写。spinner 120ms 一次，于是
        // 每秒 8 次全屏擦写 → 视觉上整屏都在抖，而且**左栏的抖动会连带右栏一起重画**
        // （用户原话："跳动问题还影响到右栏的任务清单"）。
        //
        // 现在只重画内容真正变化的行：每行用 `\x1b[<row>;1H` 定位后覆写。
        // 没变的行一个字节都不发。
        const frame = [];
        for (let i = 0; i < bodyRows; i++) {
            const l = leftLines[i] ?? '';
            const r = rightLines[i] ?? '';
            frame.push(pad(' ' + l, leftW) + `${DIM}│${RESET}` + pad(' ' + r, rightW));
        }
        // 分隔线
        frame.push(`${DIM}${'─'.repeat(cols)}${RESET}`);
        // 输入区（多行）：首行带 ➜，续行用两个空格对齐；光标画在最后一行。
        const caret = `${BRIGHT_GREEN}▌${RESET}`;
        if (this.input.length === 0) {
            // 空输入：占位提示 + 提示怎么提交
            frame.push(`${BOLD}${BRIGHT_GREEN}➜${RESET} ${DIM}输入你的任务…${RESET} ${caret}`);
            frame.push(`${DIM}  回车换行 · Ctrl+D 提交${RESET}`);
        }
        else {
            const hidden = inputLinesAll.length - shown.length;
            for (let i = 0; i < shown.length; i++) {
                const isLast = i === shown.length - 1;
                const prefix = i === 0
                    ? `${BOLD}${BRIGHT_GREEN}➜${RESET} `
                    : `${DIM}  ${hidden > 0 && i === 0 ? `↑ 还有 ${hidden} 行 ` : ''}${RESET}`;
                frame.push(prefix + shown[i] + (isLast ? caret : '') + `${ESC}K`);
            }
            // 提示行：告诉用户怎么提交、当前几行
            frame.push(`${DIM}  ${inputLinesAll.length} 行 · Ctrl+D 提交${RESET}`);
        }
        const out = [];
        const fullRedraw = this.lastFrame.length !== frame.length;
        for (let i = 0; i < frame.length; i++) {
            if (!fullRedraw && this.lastFrame[i] === frame[i])
                continue;
            out.push(`${ESC}${i + 1};1H` + frame[i] + `${ESC}K`);
        }
        this.lastFrame = frame;
        if (out.length)
            process.stdout.write(out.join(''));
    }
    buildLeft(w, rows) {
        const items = [];
        for (const l of this.left)
            items.push(...wrap(l.text, w));
        if (this.thinking) {
            const spin = SPINNER[this.spinner];
            // **不取尾部滑动窗口**（63 章）：先前用 `txt.slice(-N)`，thinking 每增长一个字符
            // 整段文字就横向左移一格，视觉上是"左栏在不停跳"。配合 120ms 整屏重绘，
            // 用户直接报障。改为**取开头定长**：文字从左往右长出来，已显示的部分不动。
            const txt = this.thinking.split('\n').filter(x => x.trim()).join(' ');
            const room = Math.max(10, w - 14);
            const clipped = txt.length > room ? txt.slice(0, room - 1) + '…' : txt;
            items.push(...wrap(`${MAGENTA}${spin} Thinking…${RESET} ${DIM}${clipped}${RESET}`, w));
        }
        if (this.partial) {
            const lines = this.partial.split('\n');
            lines.forEach((l, i) => items.push(...wrap(i === 0 ? `${BRIGHT_GREEN}⏺${RESET} ${l}` : `  ${l}`, w)));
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
                // 官网设计：✓ 完成（灰，划掉的视觉效果）/ ● 进行中（琥珀）/ ○ 待办（暗）
                const mark = t.status === 'completed' ? `${GREY}✓${RESET}`
                    : t.status === 'in_progress' ? `${AMBER}●${RESET}` : `${DIM}○${RESET}`;
                const body = t.status === 'completed' ? `${GREY}${t.subject}${RESET}` : t.subject;
                out.push(...wrap(`${mark} ${body}`, w));
            }
            const done = this.tasks.filter(t => t.status === 'completed').length;
            out.push(`${DIM}── 进度 ${done}/${this.tasks.length} ──${RESET}`);
        }
        out.push('');
        // 官网设计：用量两行（in/out 一行，cached 另一行），状态用亮绿
        out.push(`${DIM}${this.fmt(this.usage.input)} in / ${this.fmt(this.usage.output)} out${RESET}`);
        if (this.usage.cacheRead)
            out.push(`${DIM}cached ${this.fmt(this.usage.cacheRead)}${RESET}`);
        out.push(`${BRIGHT_GREEN}${this.status}${RESET}`);
        return out.slice(0, rows);
    }
    fmt(n) { return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n); }
}
const SPINNER = ['✻', '✽', '✶', '✳', '✢', '✳', '✶', '✽'];
const SPIN = SPINNER.length;
