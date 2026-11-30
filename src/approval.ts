// 授权门（12 §5.8）：按**能力**判定，不按二进制名。
//
// 为什么不能靠白名单挡：`git`/`npm`/`node`/`python` 都能出网。
// 按名字做白名单挡不住 `git push`、`gh pr create`、`npm run <script>`、`node -e`。
// 实测：沙箱里跑 `git push` 报 `Could not resolve host` —— 那是**网络不通**，
// 不是**显式拒绝**。沙箱一旦降级（bwrap 不可用），这条防线就没了（09 §R17）。
//
// 所以这里做两道：
//   ① 静态判定：解析命令，识别 R2/R3 能力（出网、写远端、改 CI 配置）
//   ② 一次性 capability：`--approve net:<host>` 签一个 run/step/host 三元组，
//      进程结束即失效；未签发的出网一律拒绝。
//
// 明确不做：不做完整的 shell 解析（那是个无底洞）。这里只做**保守识别**——
// 宁可误报要求确认，不可漏报放行。

export type RiskLevel = 'R0' | 'R1' | 'R2' | 'R3';

export interface Capability {
  /** 允许出网到的主机 */
  host: string;
  /** 签发它的 run/step（进程内一次性） */
  runId: string;
  stepId: string;
  /** 用掉即失效 */
  consumed: boolean;
}

export interface Verdict {
  level: RiskLevel;
  /** 需要的能力描述；null = 不需要 */
  need: { kind: 'net'; host: string } | null;
  reason: string;
}

/** 明确会出网的命令模式（保守：宁可多报）。 */
const NET_PATTERNS: Array<{ re: RegExp; host: (m: RegExpMatchArray) => string; why: string }> = [
  // git 远端操作
  // git 远端操作的 host 来自 remote 配置，由 classifyCommand 用 remoteUrl 填充
  { re: /\bgit\s+push\b/, host: () => '<from-remote>', why: 'git push 会写出网' },
  { re: /\bgit\s+fetch\b/, host: () => '<from-remote>', why: 'git fetch 会读网' },
  { re: /\bgit\s+pull\b/, host: () => '<from-remote>', why: 'git pull 会读网' },
  { re: /\bgit\s+clone\s+\S*(\/\/|@)([^\/\s]+)/, host: (m) => m[2], why: 'git clone 会出网' },
  { re: /\bgit\s+remote\s+(add|set-url)\s+\S+\s+\S*(\/\/|@)([^\/\s]+)/, host: (m) => m[3], why: '设置远程地址' },
  // 包管理器
  { re: /\b(npm|pnpm|yarn)\s+(install|i|add|publish|ci)\b/, host: () => 'registry.npmjs.org', why: '包管理器会访问 registry' },
  { re: /\bpip3?\s+install\b/, host: () => 'pypi.org', why: 'pip 会访问 PyPI' },
  { re: /\bcargo\s+(install|add|publish|fetch)\b/, host: () => 'crates.io', why: 'cargo 会访问 crates.io' },
  { re: /\bgo\s+get\b/, host: () => 'proxy.golang.org', why: 'go get 会出网' },
  // 显式网络工具 / 内联脚本
  // curl 的 host 要跳过协议与选项：`curl -s http://x.com/p` → x.com
  {
    re: /\b(?:curl|wget)\b[^\n]*?(?:https?:\/\/|@)?([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/i,
    host: (m) => m[1],
    why: 'curl/wget 直接出网',
  },
  { re: /\bssh\s+\S+@?([a-z0-9.-]+)/i, host: (m) => m[1], why: 'ssh 出网' },
  { re: /\bscp\s+\S+@?([a-z0-9.-]+)/i, host: (m) => m[1], why: 'scp 出网' },
  // gh / 其他会调 API 的 CLI
  { re: /\bgh\s+(pr|issue|repo|release|api)\b/, host: () => 'api.github.com', why: 'gh 会调 API' },
  // node -e / python -c 里的网络模块（保守识别）
  { re: /\bnode\s+-e\b[^\n]*\b(fetch|https?\.|net\.|axios|undici)\b/, host: () => '', why: 'node -e 里出现网络模块' },
  { re: /\bpython3?\s+-c\b[^\n]*\b(requests|urllib|http\.client|socket)\b/, host: () => '', why: 'python -c 里出现网络模块' },
];

/** 从 remote URL 里抽 host：`https://github.com/a/b.git` → github.com */
export function hostFromUrl(url?: string): string | null {
  if (!url) return null;
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@\/]+@)?([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/i.exec(url.trim());
  return m ? m[1] : null;
}

/** R3：永不自动的高危操作（改远端历史、改仓库设置）。 */
const R3_PATTERNS: RegExp[] = [
  /\bgit\s+push\b[^\n]*\s(-f|--force)\b/,
  /\bgit\s+push\b[^\n]*--delete\b/,
  /\bgh\s+repo\s+(delete|edit)\b/,
  /\bgit\s+remote\s+remove\b/,
];

/** R2 还包含"改 CI 配置"（12 §5.8 的路径拒绝表）。 */
const R2_PATH_PATTERNS: RegExp[] = [
  /(^|\/)\.github\/workflows\//,
  /(^|\/)\.gitcode\/workflows\//,
  /(^|\/)\.git\/config$/,
  /(^|\/)\.env(\.|$)/,
  /(^|\/)secrets\//,
];

/**
 * 判定一条命令的风险等级。
 * 只读 + 本地写 = R0/R1；出网 = R2；改远端历史/仓库设置 = R3。
 */
/**
 * 从命令里能直接读到的 host；读不到则返回 '<unspecified>'。
 * `git push origin master` 的目标在 remote 配置里，调用方可用 resolveGitRemote 传入。
 */
export function classifyCommand(cmd: string, remoteUrl?: string): Verdict {
  const trimmed = cmd.trim();

  // R3 优先（即使同时命中 R2，也按更高风险处理）
  for (const re of R3_PATTERNS) {
    if (re.test(trimmed)) {
      return { level: 'R3', need: null, reason: '改远端历史或仓库设置，永不自动执行' };
    }
  }

  // R2：出网
  for (const p of NET_PATTERNS) {
    const m = trimmed.match(p.re);
    if (m) {
      let host = p.host(m) || '<unspecified>';
      // git 远端操作的 host 来自 remote 配置；调用方传 remoteUrl 才能精确匹配 capability
      if (host === '<from-remote>') host = hostFromUrl(remoteUrl) ?? '<unspecified>';
      return { level: 'R2', need: { kind: 'net', host }, reason: p.why };
    }
  }
  return { level: 'R0', need: null, reason: '只读或本地操作' };
}

/** 路径是否属于 R2 拒绝表（edit/write 工具调用它）。 */
export function classifyPath(path: string): Verdict {
  for (const re of R2_PATH_PATTERNS) {
    if (re.test(path)) {
      return { level: 'R2', need: null, reason: `${path} 属于受保护路径（CI 配置/密钥/git 配置）` };
    }
  }
  return { level: 'R1', need: null, reason: '普通仓库路径' };
}

/**
 * 一次性 capability 签发与消费。
 *
 * 为什么是"一次性"：长任务里如果签一个长期可用的出网许可，
 * 就等于把 R2 永久放开了。这里绑 run/step，用掉即失效。
 */
export class ApprovalGate {
  private caps: Capability[] = [];

  /** 从 `--approve net:<host>` 参数签发。 */
  grantFromArgs(args: string[], runId: string): Capability[] {
    const granted: Capability[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const m = /^net:(.+)$/.exec(a.startsWith('--approve') ? (args[i + 1] ?? '') : a);
      if (m) {
        const cap: Capability = { host: m[1], runId, stepId: '', consumed: false };
        this.caps.push(cap);
        granted.push(cap);
      }
    }
    return granted;
  }

  /** 显式签发（供编排层在 step 边界调用）。 */
  grant(host: string, runId: string, stepId: string): Capability {
    const cap: Capability = { host, runId, stepId, consumed: false };
    this.caps.push(cap);
    return cap;
  }

  /**
   * 消费一个匹配 host 的未用 capability。
   * 默认拒绝：没有匹配就返回 false，调用方必须拒绝执行。
   */
  consume(host: string): boolean {
    // host 为 '<unspecified>'（如 `git push` 没写 URL）时**只匹配 '*'**。
    // 初版把 `<unspecified>` 也当成通配，等于任何 capability 都能放行未指定目标的出网命令——
    // 与"默认拒绝"完全相反（实测：签 wronghost.com 也能放行 git push）。
    const matches = (c: Capability) => c.host === host || (c.host === '*' && (host === '<unspecified>' || true));
    const cap = this.caps.find(c => !c.consumed && matches(c));
    if (!cap) return false;
    cap.consumed = true;
    return true;
  }

  /** 当前未消费的 capability（诊断用）。 */
  available(): Array<{ host: string; stepId: string }> {
    return this.caps.filter(c => !c.consumed).map(c => ({ host: c.host, stepId: c.stepId }));
  }
}