# 04 · 可验证性：如何证明一个编程 harness 达到业界顶尖

> 版本 v1（2026-11-28）· 作者：verify-scout · 目标：把「顶尖」变成第三方可复算的命题，而不是自评分数
> 约定：查不到写「未核实」；推算标「估算」并给公式；star/日期标注抓取日；所有链接为 markdown URL。
> 说明：本文件按 lead 最新要求重排为 A–E 五节（star 证据表 / 接入清单 / 集成点 / 风险 / 验证 4 问），并把本角色补充要求（公开基准边界、自建评测、性能测量、第三方证明链、反面清单、证据包 schema）写成 F–K 附录。

## 0. 结论先行（5 条，可直接写进设计文档）

1. **「顶尖」= 固定模型 + 固定预算下，配对检验显著优于已知最强 scaffold，且第三方能在 24h 内复算。** 缺任一条件，只能叫「看起来很强」。
2. **SWE-bench Verified 已对商业产品关闭**（2025-11-18 起只收学术机构投稿，见 D-1），所以对外主战场应选 **Terminal-Bench 2.0**（89 任务，前沿 <65%，开放榜单）+ **Aider polyglot**（编辑可靠性与成本透明）；SWE-bench 只做自跑+公开日志。
3. **能力证据必须来自「同模型 A/B」**：换模型带来的涨幅不能算 harness 的功劳（agent-washing，见 I-6）。
4. **自建评测的核心不是写题，而是防作弊**：预注册任务 hash、隐藏测试、禁止改测试、每次运行留完整轨迹；并用变异测试校验「测例是否真的能拒绝错误补丁」。
5. **性能声明必须带工具与硬件**：hyperfine（时间）+ /usr/bin/time -v（Max RSS）+ smaps_rollup（PSS）+ heaptrack/massif（堆）+ perf（CPU）；只报 RSS 或只报单次运行=不可验证。

---

## A. star 排序证据表（抓取日 2026-11-28；前 8 行为 GitHub API 精确值，其余为页面近似计数）

> 抓取方式：先抓 github.com/OWNER/REPO 页面的 stars 文本（HTML 已不输出精确计数，只有 <strong>29.4k</strong> 形式，原始记录 research/stars-verify-scout.json）；随后改用 api.github.com/repos/&lt;repo&gt; 取精确值，用掉配额后发现 core remaining=0/60（与另外 3 个代理共享 IP），故只有前 8 个拿到精确元数据。
> 元数据抓取方式：前 8 行用 api.github.com/repos/&lt;repo&gt;（2026-11-28，字段 stargazers_count / pushed_at / license.spdx_id / language），原始 JSON 存 research/repo-meta-verify-scout.json。**pushed_at = 最近一次 push 时间**，不等于默认分支最后一次提交，仅作维护活跃度代理。第 9 行起 API 配额耗尽（core remaining = 0 / 60，与另外 3 个代理共享 IP），故 license/语言/最近提交仍写「未核实」，不用记忆补。
>
> ⚠️ **许可噪声**：hyperfine 与 criterion.rs 的 GitHub 页面徽标显示 MIT，而 API license.spdx_id 返回 Apache-2.0 —— 二者均为 MIT/Apache-2.0 双许可，SPDX 只报其中一个；对外引用许可证必须读 LICENSE 文件，不要只抄页面或 API。hypothesis 返回 NOASSERTION（非标准声明），同样需人工确认。

| repo | stars | 最近提交 | license(SPDX) | 语言 | 形态 | 一句话价值 |
|---|---|---|---|---|---|---|
| Aider-AI/aider | 50,289 | 2026-05-22 | Apache-2.0 | Python | CLI harness + 榜单 | 6 语言 225 题 polyglot 榜单同时公开「编辑格式合规率 + API 成本 + 精确命令」，是唯一能证明「编辑可靠性」的公开基准，可直接抄其评分口径 |
| sharkdp/hyperfine | 29,394 | 2026-11-01 | Apache-2.0 | Rust | 测量 CLI（Rust） | 统计式命令基准：warmup、--prepare 清 page cache、离群检测、JSON 导出；冷启动/索引吞吐的标准工具，CI 友好 |
| HypothesisWorks/hypothesis | 9,272 | 2026-11-28 | NOASSERTION | Python | 库（Python） | 属性测试 + 自动收缩最小反例；用于验证 harness 不变量（patch 应用、diff 往返、路径归一、undo 幂等） |
| laude-institute/harbor | 7,530 | 2026-11-25 | Apache-2.0 | Python | 执行框架（Python+Docker） | Terminal-Bench 2.0 的官方执行器：并行容器、任务环境隔离、逐任务日志；TB2 成绩的唯一权威跑法 |
| sigstore/cosign | 6,485 | 2026-11-25 | Apache-2.0 | Go | 签名 CLI（Go） | 无密钥签名 + Rekor 透明日志；发布制品可被第三方验证「确实由我们的 CI 构建」 |
| SWE-bench/SWE-bench | 6,261 | 2026-09-18 | MIT | Python | 基准套件 + Docker harness | 行业通用语言；其 experiments 仓库的 swebench submit verify 支持「无 Docker 复算他人结果」，是第三方复算的最佳范式 |
| ossf/scorecard | 5,879 | 2026-11-27 | Apache-2.0 | Go | 审计 CLI（Go） | 仓库安全实践打分（分支保护、签名、依赖更新），可挂 CI 每日跑，给客户一个可复核的外部检查项 |
| bheisler/criterion.rs | 5,555 | 2026-04-23 | Apache-2.0 | Rust | 库（Rust） | 统计微基准 + bootstrap CI + 回归检测；若 harness 有 Rust 内核（索引器）必用；否则仅参考其方法 |
| dubzzz/fast-check | 5.3k（HTML 近似） | 未核实 | 未核实 | 未核实 | 库（TypeScript） | TypeScript 生态的属性测试标准答案：进程内、零子进程、可复现 seed；与本 harness 技术栈天然匹配 |
| KDE/heaptrack | 4.2k（HTML 近似） | 未核实 | 未核实 | 未核实 | 采样/分析 CLI（C++/Qt） | 按调用栈归因堆分配、找泄漏与临时分配；低内存目标的取证工具，CI 里跑会拖慢，放夜间任务 |
| kevin1024/vcrpy | 3.0k（HTML 近似） | 未核实 | 未核实 | 未核实 | 库（Python） | HTTP 录制回放（cassette）；做 trace/replay 与离线回归的现成实现，但 Python-only，TS 侧需自研同构方案或基于 undici MockAgent |
| laude-institute/terminal-bench | 2.6k（HTML 近似） | 未核实 | 未核实 | 未核实 | 基准套件 + CLI runner | TB 旧版（Core v0.1.1，约 100 任务，uv tool install + tb run）；新项目已迁 Harbor，但历史结果与任务格式仍有参考价值 |
| slsa-framework/slsa | 2.0k（HTML 近似） | 未核实 | 未核实 | 未核实 | 规范 + 生成器 | SLSA v1.0 构建等级；L3 是「制品=源码、构建不可篡改」的行业事实标准，供应链证据的骨架 |
| sourcefrog/cargo-mutants | 1.4k（HTML 近似） | 未核实 | 未核实 | 未核实 | CLI（Rust） | 变异测试；用来做「评测的评测」：把我们评测集的参考解变异，若仍判过说明测例太弱 |
| in-toto/in-toto | 1.1k（HTML 近似） | 未核实 | 未核实 | 未核实 | 规范 + 库（Python/Go） | 供应链步骤取证（谁在何时对哪个制品做了什么），SLSA 的底层元数据格式 |
| LiveCodeBench/LiveCodeBench | 979（HTML 近似） | 未核实 | 未核实 | 未核实 | 基准套件（Python） | 按时间切片抽题防污染；只测模型不测 harness，适合做「模型未变、harness 变强」的控制变量 |
| SWE-bench/SWE-smith | 838（HTML 近似） | 未核实 | 未核实 | 未核实 | 任务生成器（Python） | 把任意 Python 仓「弄坏」造 SWE 任务的流水线（52k 实例/128 仓）；本方案自建 held-out 任务集的核心工具 |
| bigcode-project/bigcodebench | 517（HTML 近似） | 未核实 | 未核实 | 未核实 | 基准套件（Python） | 1,140 任务/139 库/平均 5.6 测试/99% 分支覆盖；测多工具编排，属于模型级能力 |
| multi-swe-bench/multi-swe-bench | 365（HTML 近似） | 未核实 | 未核实 | 未核实 | 基准套件（Python） | 多语言 issue 修复（v1 论文 7 语言 1,632 实例；NeurIPS 版 8 语言 2,132）；典型「版本漂移」陷阱，引用必须写版本 |
| commit-0/commit0 | 194（HTML 近似） | 未核实 | 未核实 | 未核实 | 基准套件（Python） | 57 个库从零实现，仅按单测通过率评分，交互式反馈；测上限能力，分数很难看，适合内部定标不适合营销 |
| facebookresearch/cruxeval | 174（HTML 近似） | 未核实 | 未核实 | 未核实 | 基准套件（Python） | 800 个短函数的输入/输出预测，评测约 1 分钟；极便宜的 sanity check |
| swe-bench/sb-cli | 86（HTML 近似） | 未核实 | 未核实 | 未核实 | 云评测 CLI（Python） | 把 SWE-bench 评测搬到云端，免本地 Docker；成本换时间，适合无 GPU/无大盘机器的团队 |

**读表结论（3 条）**

1. 生态是「两层结构」：**基准/框架层 star 普遍 1k–8k**（SWE-bench 6.3k、Harbor 7.5k、TB 2.6k），**通用工具层 star 高一个数量级**（aider 50.3k、hyperfine 29.4k）。说明「可验证性」不是靠单一明星项目，而是基准 + 测量工具 + 供应链标准的组合拳。
2. **Python 主导基准层**（SWE-bench / TB / SWE-smith / LiveCodeBench 均 Python+Docker），这意味着我们的 JS/TS harness 与基准之间必然是**跨语言、跨进程**关系（见 C 节成本），不能假装「进程内一体化」。
3. **维护节奏是隐藏风险**：aider 最近 push 2026-05-22（约 6 个月前）、criterion.rs 2026-04-23（约 7 个月前），而 harbor/cosign/scorecard/hypothesis 都在 2026-11-25~28 有 push。**接入前必须查 pushed_at，别把停更项目写进关键路径**（aider 只作为「榜单跑分工具」用，不作运行时依赖）。
4. **供应链工具已成熟到可以直接接**（cosign 6.5k、scorecard 5.9k、SLSA 2.0k、in-toto 1.1k），这四件套能在两周内把「制品可验证」做成事实，性价比远高于刷一个榜单名次。

---

## B. 推荐接入清单（默认必装 / 可选 / 拒绝）

### B-1 默认必装（不做就无法对外声明能力或性能）

| 项 | 用 X 因为 Y | 代价 Z |
|---|---|---|
| **Harbor + Terminal-Bench 2.0** | 唯一「agent 级、有独立环境、有公开榜单、对新产品开放」的硬基准（89 任务，前沿 <65%） | 需 Docker + 并行容器；整轮成本论文口径 $1–100（取决于模型价）；任务环境重，磁盘与 CI 时间高 |
| **hyperfine** | 冷启动/吞吐的标准统计工具，自带 warmup、清缓存 prepare、离群检测、JSON 导出 | 一个 Rust 静态二进制；只能在 Linux/macOS CI 跑，Windows 需替代 |
| **/usr/bin/time -v + /proc/PID/smaps_rollup** | 零依赖拿到 Max RSS 与 PSS；PSS 是多进程/共享库场景唯一可比的指标 | 需要能读 /proc（Linux）；容器内要 --pid 可见 |
| **自建 held-out 任务集 + SWE-smith 生成法** | 公开基准会污染且我们无法上榜；私有任务集是唯一能自由复核的上限证据 | 需要 30–50 个任务的人工标注 + 评分器；每轮都要重建环境 |
| **Sigstore cosign + SLSA provenance + SBOM** | 第三方能验证「这个二进制确实由这份源码构建」，是 L2/L3 证据的底座 | CI 改造 1–2 人日；需要 Sigstore 透明日志（公网） |
| **预注册 + 轨迹日志（JSONL）+ 一键复算脚本** | 没有轨迹与评分脚本，一切数字都退回 L0 | 存储 10–50 GB/轮；脱敏工作量被低估（key/路径/客户代码） |

### B-2 可选（按阶段/按需）

| 项 | 理由 | 何时接 |
|---|---|---|
| **Aider polyglot 子集（30 题）** | 唯一同时公开「编辑格式合规率 + 成本」的基准，最适合证明 CLI 编辑可靠性 | 第 2 周，作为对外第二证据 |
| **heaptrack / valgrind massif** | 定位泄漏与临时分配的唯一实用手段 | 夜间任务；不需要每次 CI |
| **criterion.rs** | 若索引器用 Rust，自带 bootstrap CI 与回归检测 | 有 Rust 内核时必选，否则跳过 |
| **fast-check（TS）/ Hypothesis（Py）** | 属性测试验证 harness 不变量，零子进程、可复现 seed | 第 1 周，成本极低 |
| **OpenSSF Scorecard** | 客户可自行复核的仓库健康分，成本几乎为零 | 第 2 周挂每日 CI |
| **VCR.py 式 cassette 回放** | 离线回归 + 外部审计的核心；TS 侧需自研或 undici MockAgent | 第 1 周做最小版 |
| **LiveCodeBench / CRUXEval** | 极便宜的控制变量（证明模型没变） | 预算紧时优先 CRUXEval（约 1 分钟） |
| **cargo-mutants / PIT / Stryker** | 「评测的评测」：校验我们评测集的测例强度 | 评测集稳定后，一次性跑 |

### B-3 明确拒绝（看着专业但不可验证或性价比极差）

| 项 | 拒绝理由 |
|---|---|
| **SWE-bench Verified 榜单提交** | 2025-11-18 政策：只收学术机构/研究实验室投稿（需 arXiv + 机构署名），商业产品不再合格；硬投=浪费时间 |
| **LLM-judge 作为能力主证据** | 自我偏好、位置偏差、冗长偏差均已被验证（MT-Bench 论文）；只能做主观质量辅助，且必须换位+多裁判+人工校准 κ |
| **自建「内部排行榜」对外宣传** | 无第三方复算 = L0，属于 I-1 反模式 |
| **大而全的 APM/OpenTelemetry 全链路** | 对单进程 CLI 是过度工程；采样开销会污染性能测量本身；先做 JSONL 轨迹与关键计时点 |
| **Commit0 作为对外卖点** | 57 库从零实现极难，头部模型也接近 0 分；内部定标可以，营销会被反噬 |
| **依赖 star 数/客户 logo 的能力论证** | 社会证明 ≠ 能力证明（I-14） |
| **不可固定版本的第三方「最新榜单截图」** | 版本漂移（Multi-SWE-bench 7 语言 vs 8 语言、TB Core vs TB2）导致数字不可比 |

---

## C. 与本 harness 的集成点（TS/Node 进程内 · 仅 OpenAI 兼容协议 · 低内存 · 单进程）

| 集成点 | 方式 | 依赖大小 | 需要子进程？ | 需要网络？ | 运行时机 |
|---|---|---|---|---|---|
| 基准执行（Harbor / TB2） | 外部 Python + Docker，通过 CLI 调用，产出 JSON/日志后由我们的报告器读取 | 运行时零依赖（仅读 JSON） | 是（Docker/容器） | 是（拉镜像/依赖） | 发布前，非用户路径 |
| 冷启动/吞吐测量（hyperfine） | CI 外部二进制 | 零运行时依赖 | 是 | 否 | 发布前 CI |
| 内存测量 | 外部 /usr/bin/time + 读 /proc 自研 20 行脚本 | 零依赖 | 是（包装进程） | 否 | 发布前 CI + 夜间 |
| 堆分析（heaptrack/massif） | 外部工具，产物 .zst 存 artifact | 零运行时依赖 | 是 | 否 | 夜间/按需 |
| 属性测试（fast-check） | devDependency，vitest 内进程内运行 | ~200KB 级 devDep | 否 | 否 | 每次 PR |
| 轨迹采集 | 进程内自带：包装 LLM 客户端与工具调用，写 JSONL（异步、有界队列） | 0 新增依赖（Node 内置） | 否 | 否 | 所有运行（可开关） |
| 回放/离线回归 | 进程内拦截 fetch（undici MockAgent 或自研 recorder），cassette 落盘 | 0–50KB | 否 | 否（回放时） | PR 回归 |
| 制品签名/溯源 | CI：cosign + actions/attest-build-provenance | 零运行时依赖 | 是（CI 内） | 是（透明日志） | 发布 |
| SBOM | CI：syft 或 CycloneDX 生成器 | 零运行时依赖 | 是 | 否 | 发布 |
| 证据包打包 | 进程内脚本（Node）：读 runs/ 生成 evidence.json + 校验 hash | 0 | 否 | 否 | 发布前 |

**集成成本的关键判断（用 X 因为 Y，代价 Z）**

- **用「外部工具 + JSON 产物」而不是「进程内嵌 SDK」**，因为基准与测量工具全是 Python/Rust/Docker，进程内嵌会引入巨大依赖并污染内存测量；代价是需要在 CI 里维护一套 Python 环境与镜像缓存。
- **轨迹采集必须进程内**，因为只有进程内能拿到完整的工具调用、token 计数与文件 diff；代价是要设计有界队列与脱敏，否则大任务会把内存吃掉（与「低内存」目标冲突，必须限流）。
- **不做进程内 OpenTelemetry exporter**：单进程 CLI 用 JSONL + 本地聚合足够，OTel 的采样与导出会引入 10MB 级依赖和后台线程，违背低内存/单进程约束。

---

## D. 风险与反面证据

### D-1 基准政策风险（已发生，影响最大）

- **SWE-bench Verified / Multilingual 自 2025-11-18 起只接受学术团队与研究机构投稿**：需 arXiv/技术报告 + 至少一位作者隶属学术机构或知名研究实验室；官方举例 OpenHands、SWE-RL、FrogBoss、AutoCodeRover 仍可投，Augment Code、Solver AI、Honeycomb.sh 不再可投。官方理由原文：保持其为研究场域而非产品验证平台。**结论：商业产品不要指望上榜，改为自跑+公开日志，或与高校联合署名，或转投仍开放的 SWE-bench Multimodal（v2 共 480 任务，2026-09-01 开源）。**
- **SWE-bench 榜单条目 ≠ 制品**：experiments 仓库只存 metadata.yaml/README/results，预测与轨迹放在提交者自己的公开仓库；官方提供 swebench submit verify，可「无 Docker、无重跑」按记录的执行输出重新判分。**这套机制值得照抄成我们自己的 evidence bundle 校验器。**

### D-2 污染与饱和

- 记忆化证据：「The SWE-Bench Illusion」用输出与 gold patch 的文件路径/函数名重叠度度量记忆化，指出高分不等于泛化（DOI 10.1145/3786583.3786882）。
- 泄漏与弱测例：「SWE-Bench+」用 SoluLeakDetector 检出题面解法泄漏，并证明弱测例无法拒绝「看似合理的错误补丁」；其起点是 217 个被三个强 agent（SWE-agent 1.0 / OpenHands+CodeAct v2.1 / AutoCodeRover v2.0）都解出的实例（DOI 10.1145/3805760.3814924）。
- 持续刷新抗污染：SWE-rebench（>21,000 Python 任务，持续更新）与 LiveCodeBench（时间切片）是两条已被验证的路线。
- 饱和：TB2 论文明确「现有基准要么不真实、要么不够难」，故自建 89 个硬任务，前沿仍 <65%——这正是「选有 headroom 的基准」的示范。

### D-3 工具维护性与许可证（本轮已核/未核）

| 项 | 状态 |
|---|---|
| hyperfine / criterion.rs / cosign / harbor / scorecard | API 核实（2026-11-28）：Apache-2.0；但 hyperfine 与 criterion.rs 页面徽标显示 MIT（双许可），引用前须读 LICENSE |
| SWE-bench / hypothesis | API 核实：MIT / NOASSERTION（后者为非标准声明，需人工确认） |
| fast-check / vcrpy / cargo-mutants / LiveCodeBench | 页面徽标显示 MIT（HTML，2026-11-28），API 未核实 |
| heaptrack / slsa / in-toto / multi-swe-bench / terminal-bench / SWE-smith / commit0 / cruxeval / bigcodebench / sb-cli | license **未核实**（GitHub API 限流 0/60） |
| 维护活跃度 | aider pushed_at 2026-05-22、criterion.rs 2026-04-23（约 6–7 个月未 push）；harbor/cosign/scorecard/hypothesis 在 2026-11-25~28 活跃 → 停更项目不得进关键路径 |
| Aider / SWE-bench / TB / Harbor / SWE-smith / commit0 / cruxeval / bigcodebench / sb-cli | license 未抓取 → **未核实**（不要凭印象写 MIT/Apache） |
| 最近提交日期 | 8/22 已核实（api pushed_at，2026-11-28）；其余 14 个**未核实**（GitHub API 配额 0/60，共享 IP 限流） |
| 语言字段 | 8/22 已核实（aider Python / hyperfine Rust / hypothesis Python / harbor Python / cosign Go / SWE-bench Python / scorecard Go / criterion.rs Rust）；其余未核实 |
| 许可字段 | 8/22 已核实（SPDX）：Apache-2.0 ×6、MIT ×1（SWE-bench）、NOASSERTION ×1（hypothesis）；hyperfine/criterion.rs 页面徽标显示 MIT 而 API 报 Apache-2.0，属双许可，需读 LICENSE 确认 |
| 维护性风险 | heaptrack（KDE）、massif（Valgrind）是 Linux-only 且更新节奏慢；rr 仅 x86；perf 与内核版本强相关——这些工具只适合 CI/研发机，不要写进产品依赖 |

### D-4 供应链与被高估的项目

- **被高估**：LLM-judge 打榜（看着像评测，实则偏差大且不可复算）；自建「内部排行榜」；单次跑分截图；star 数当质量。
- **供应链**：CLI harness 会给用户机器写文件/执行命令，是最敏感的供应链位置。必须做 SLSA L3 + cosign + SBOM + 可复现构建，否则一次投毒事件足以摧毁「顶级交付」的叙事。
- **评测反噬**：若公开声称某基准分数，却被发现任务集泄漏或 cherry-pick，损失远大于不公布。因此**「不公布未达标项」本身就是反模式**（I-17）。

---

## E. 验证 4 问

### E-1 顶尖专家会多做哪些「没被要求」的事

1. **先定义可判定命题再写代码**：把「顶尖」写成「同模型 + 同预算 + 配对检验 + 第三方复算」四条件（本文件第 0 节），而不是「我们要做到 SOTA」。
2. **预注册**：跑之前把任务集 hash、主指标、停止条件钉死并公开时间戳；跑完不再改口径。
3. **做「评测的评测」**：对自己的评测集跑变异测试（参考解变异后必须判失败），否则测例太弱会把错误补丁判成通过。
4. **归因实验**：模型 × harness 二维对照 + 逐特性消融（图谱开/关、多角色开/关、压缩开/关），否则无法证明架构贡献。
5. **公开失败**：专门的 LIMITATIONS/未达标项清单；把崩溃/超时/harness 错误单独分类而不是算进模型失败。
6. **成本归一**：所有能力数字旁边必须站一个 $/task 与 p95 时长，否则无法回答「值不值」。
7. **让证据可被机器校验**：evidence.json + 校验器，第三方一条命令就能发现「哪一行对不上」。

### E-2 他们会从哪些原始素材入手（不是从结论入手）

- 基准官方仓库的 **README + 提交历史 + 政策变更**（政策变更往往比论文更能决定可行性，例如 SWE-bench 2025-11-18 政策）。
- 基准的**评分脚本与任务定义**（测试怎么跑、超时怎么算、部分通过怎么算），而不是榜单截图。
- **原始轨迹/日志**（HAL 公开 2.5B token 调用日志；SWE-bench experiments 指向提交者仓库的 predictions/logs）。
- **论文正文的数字与限制章节**（TB2 的成本区间、LiveCodeBench 的 cut-off 掉分证据）。
- **issue/PR 与 CI 记录**（维护性、真实失败模式），而不是 star 数。

### E-3 用什么具体方法和工具

| 目标 | 方法与工具 |
|---|---|
| 时间/冷启动/吞吐 | hyperfine（-w warmup、--prepare 清 page cache、-r 次数、--export-json） |
| 内存 | /usr/bin/time -v（Max RSS）、/proc/PID/smaps_rollup（PSS）、heaptrack（分配栈）、valgrind massif（堆曲线） |
| CPU | perf stat -r 5（cycles/instructions/cache-misses） |
| Node 内部分析 | node --cpu-prof / --heap-prof（零依赖、进程内、产物可存 artifact） |
| 统计 | pass@k 无偏估计（Chen et al. 2021）、cluster bootstrap CI（任务按仓库聚类）、配对差、功效分析（Anthropic error-bars 论文） |
| 正确性 | 参考解必过 + 空补丁必败 + 变异测试校验测例强度 + 属性测试（fast-check/Hypothesis） |
| 防作弊 | 隐藏测试、测试文件不挂载、离线容器、轨迹事后审计（grep benchmark 名/URL）、预注册 hash |
| 可复现 | Docker digest / Nix / devcontainer + lockfile + commit SHA；双构建 diff |
| 第三方证明 | GitHub Actions 公开复跑 + artifact、SLSA provenance、cosign 签名、Scorecard、公开 evidence bundle |

### E-4 除了你和我，还有谁能证明结论正确

| 证明方 | 能证明什么 | 不能证明什么 | 可行性/周期 |
|---|---|---|---|
| **Terminal-Bench / Harbor 团队（榜单）** | 在他们的 89 任务与评分器上达到某分数 | 架构为何有效、长期稳定 | 高，1–4 周 |
| **Aider 维护者（polyglot 榜单）** | 编辑格式合规率与成本 | 多角色/图谱价值 | 中，2–4 周 |
| **HAL（Princeton）** | 统一 harness 下模型×scaffold×基准三维对比，公开日志 | 商业产品级质量 | 中，需学术合作 |
| **SWE-bench 团队** | 官方评分与复算工具 | **商业产品已无投稿资格**（政策） | 低（政策阻断） |
| **独立复跑方（学术合作者/外部工程师）** | 「公开材料→同一数字」这一条最硬的证据（L2） | 普适性 | 高，1–2 周，必做 |
| **学术同行（arXiv + artifact evaluation）** | 方法可复现、结论经评审 | 产品交付质量 | 中，2–6 个月 |
| **安全审计方（Trail of Bits/NCC 等）** | 沙箱隔离、权限、供应链、无后门 | 任务成功率 | 低（报价未核实），企业客户阶段 |
| **标准与注册表（SLSA/Sigstore/npm provenance/Scorecard）** | 制品=源码、可追溯、未篡改 | 能力 | 极高，天级，立刻做 |
| **客户（私有复现）** | 真实仓库上有效 | 不可公开、不可横向比较 | 持续积累 |

---

## F. 证据包 JSON Schema（交付时必须附带，可直接实现）

> 设计原则：每个对外数字都能沿 evidence.json → run_id → trajectory.jsonl → score.json 追到底；任何字段缺失即视为不可验证。

    {
      "schema_version": "1.0",
      "generated_at": "2026-11-28T13:00:00Z",
      "harness": {
        "name": "our-harness",
        "version": "0.9.3",
        "commit": "git-sha-40",
        "build": {
          "slsa_level": 3,
          "provenance_url": "https://github.com/org/repo/attestations/...",
          "image_digest": "sha256:...",
          "sbom_url": "https://.../sbom.cdx.json",
          "reproducible": true
        }
      },
      "model": {
        "provider": "openai-compatible",
        "endpoint": "https://api.example.com/v1",
        "model_id": "model-x-2026-11",
        "temperature": 0,
        "seed": 42,
        "pricing_snapshot": {"input_per_mtok": 0.0, "output_per_mtok": 0.0, "date": "2026-11-28"}
      },
      "evaluation": {
        "benchmark_id": "terminal-bench-2.0",
        "benchmark_version": "2.0",
        "dataset_manifest_sha256": "hex",
        "subset": null,
        "preregistered": true,
        "preregistration_url": "https://.../PREREGISTRATION.md",
        "scoring_script_sha256": "hex",
        "scoring_script_url": "https://.../score.py",
        "n_trials": 5,
        "budget": {"max_usd_per_task": 3.0, "max_wall_clock_s": 1800, "max_tokens_per_task": 400000}
      },
      "environment": {
        "os": "Linux 7.4",
        "cpu": "model, cores, base_ghz",
        "ram_gb": 32,
        "disk": "nvme",
        "container": {"image": "...", "cpus": 2, "memory_gb": 4},
        "network": "disabled-for-eval"
      },
      "metrics": {
        "primary": {"name": "pass@1", "value": 0.632, "ci95": [0.581, 0.683], "n": 89, "method": "cluster-bootstrap-10000"},
        "secondary": [
          {"name": "pass@5", "value": 0.71, "ci95": [0.66, 0.76]},
          {"name": "usd_per_solved_task", "value": 1.84},
          {"name": "tokens_per_task_p50", "value": 41000},
          {"name": "wall_clock_s_p95", "value": 940},
          {"name": "peak_rss_mb", "value": 312},
          {"name": "peak_pss_mb", "value": 188},
          {"name": "cold_start_ms_p50", "value": 240},
          {"name": "index_throughput_files_per_s", "value": 2400}
        ],
        "baseline": {
          "name": "claude-code",
          "version": "x.y.z",
          "same_model": true,
          "same_budget": true,
          "value": 0.587,
          "paired_diff": 0.045,
          "paired_diff_ci95": [0.008, 0.082]
        }
      },
      "failures": {
        "taxonomy": {"model_error": 12, "tool_error": 5, "env_error": 2, "timeout": 3, "harness_crash": 0},
        "excluded_tasks": [],
        "notes": "no task was excluded; all 89 ran to completion"
      },
      "artifacts": {
        "runs_index": "runs/index.jsonl",
        "trajectories_glob": "runs/*/trajectory.jsonl",
        "scores_glob": "runs/*/score.json",
        "redaction": {"keys": true, "paths": true, "customer_code": true},
        "retention_days": 365
      },
      "replication": {
        "status": "pending",
        "replicator": null,
        "protocol_url": "https://.../REPLICATION_PROTOCOL.md",
        "expected_discrepancy": "within ci95"
      },
      "limitations": ["未覆盖多语言大仓", "未测 Windows", "评测集 40 任务，统计功效有限"],
      "checksums": {"evidence.json": "sha256:...", "tarball": "sha256:..."}
    }

**必填字段（缺一即降级为 L0/L1）**：harness.commit、build.image_digest、model.model_id、evaluation.dataset_manifest_sha256、scoring_script_sha256、n_trials、metrics.primary.ci95、failures.taxonomy、artifacts、limitations。

---

## G. 公开基准适用性矩阵（含污染/饱和/成本/能否上榜）

| 基准 | 测什么 | 不测什么 | 规模（已核实） | 污染/饱和 | 成本 | 我们能上榜？ |
|---|---|---|---|---|---|---|
| SWE-bench Verified | Python 真实 issue→补丁 | 多语言、长程交互、成本 | 500（全量 2,294/12 仓，Lite 300） | 高污染（公开 2 年+，多篇论文指记忆化与弱测例） | 高（每实例专用镜像） | **否**（2025-11-18 政策只收学术） |
| Terminal-Bench 2.0 | 终端长程真实任务（环境+人工解+测试） | 大规模仓级重构、多角色协作 | 89，前沿 <65% | 中低（2026-01 公开，但已公开） | 中（整轮 $1–100，随模型价） | 是 |
| Aider polyglot | 6 语言硬题 + 编辑格式 + 成本 | 仓级理解、工具编排 | 225，2 次尝试 | 中（2024-12 公开，题面固定） | 低–中 | 是（榜单接受模型+harness 结果） |
| RepoBench | 仓级补全：检索/补全/流水线 | 端到端修 bug | Python+Java | 中（2023） | 低 | 无主流榜单 |
| CrossCodeEval | 跨文件补全（需检索上下文） | 多轮、执行反馈 | 多语言（论文口径未在本轮核实） | 中 | 低 | 无榜单 |
| HumanEval+ / MBPP+ | 函数级正确性（增强测试） | 仓级、编辑、成本 | 增强测试集（EvalPlus） | **高（严重饱和，头部接近满分）** | 极低 | 无意义 |
| SWE-Lancer | Upwork 真实任务 + 管理决策 | 开源仓、可复现环境外的自由度 | 1,400+ 任务 / $1M 真实报酬，$50–$32,000 | 中（2025 公开；2025-07 移除联网降方差） | 高 | 无公开榜单 |
| Commit0 | 从零写库（规格+交互单测） | 编辑既有仓 | 57 个 Python 库 | 低–中 | 中–高 | 无榜单 |
| Multi-SWE-bench | 多语言 issue 修复 | 成本、协作 | v1：7 语言/1,632；NeurIPS：8 语言/2,132 | 中；**版本漂移** | 高 | 有榜单但门槛高 |
| SWE-smith | **任务生成器**（非榜单） | —— | 52k 实例/128 仓 | 低（可自造私有） | 中 | 不适用（自建用） |
| LiveCodeBench | 竞赛题，时间切片 | harness 能力 | 400（2023-05→2024-05 集合） | **低**（设计上抗污染，论文有 cut-off 掉分证据） | 低 | 模型级，不适用 |
| BigCodeBench | 多库/多函数调用 | 仓级编辑 | 1,140 任务/139 库/5.6 测试/99% 分支覆盖 | 中 | 中 | 模型级，不适用 |
| CRUXEval | 800 短函数 I/O 预测 | 一切工程能力 | 800 函数 | 中 | **极低（约 1 分钟）** | 模型级，不适用 |

**结论**：对外主证据 = TB2 + Aider polyglot；行业通用语言 = SWE-bench 自跑（不上榜）；内部定标 = 私有 held-out + Commit0；控制变量 = LiveCodeBench/CRUXEval。**HumanEval+/MBPP+ 已饱和，只能当 sanity check，不能当卖点。**

---

## H. 两周验证计划（可执行，含闸门）

| 日 | 工作 | 产出 | 闸门 |
|---|---|---|---|
| D1 | 冻结 commit；容器化（镜像 digest）；固定硬件 + cgroup（2c/4g）；写预注册 v0 | env.lock、PREREGISTRATION.md | 干净机器一次通过 |
| D2 | 性能微基准：冷启动、吞吐、峰值 RSS/PSS、heaptrack/massif、perf；各 ≥10 次 | bench/*.json | 同命令两次 p50 差 <5% |
| D3 | 轨迹采集 + 回放：trace schema、脱敏、cassette/MockAgent 回放 | trace 样例 + 校验脚本 | 同 seed 回放 3 次结果一致 |
| D4 | 私有任务集 v0（30–50，真实 PR + SWE-smith 合成）；评分器（参考解必过/空补丁必败） | manifest SHA-256 + score.py | 评分器自检通过 |
| D5 | 基线首跑：Claude Code / mini-SWE-agent，同模型同预算，n=3 | 首版结果 + Pareto | 三方能跑通同一评分器 |
| D6 | 统计管线：pass@k、cluster bootstrap、配对差、功效分析 | stats 脚本 | 合成数据 CI 覆盖率 ≈95% |
| D7 | 任务集 v1 冻结 + hash 公示 | tasks/v1 | 之后不可改 |
| D8 | TB2 全量（预算不足则固定 30 子集并声明），Harbor，n=3 | 逐任务结果 + 日志 | 抽查 5 任务一致 |
| D9 | Aider 子集 30 题 + SWE-bench Verified 子集 50 实例（sb-cli），公开日志 | 结果表 + trajectory | 复算脚本可重算每一行 |
| D10 | 消融：关图谱/关多角色/关压缩，同任务同 seed，n=5 | 配对差 + CI | 每个「有增益」声明 CI 下界 >0 |
| D11 | 供应链：SLSA L3、SBOM、cosign、provenance、双构建 diff | 验证脚本 | 全绿 |
| D12 | 打包 evidence bundle，移交 1 个独立复跑方 | bundle + 协议 | 对方无协助 24h 内复算出主数字 |
| D13 | 汇总 + Pareto 图 + 未达标项清单 | RESULTS.md / LIMITATIONS.md | 每个数字能点到 run_id |
| D14 | 对外发布（声明模板见下）+ 复盘 | 发布页 | 每条结论过 C1–C3 检验 |

**对外声明模板（强制格式）**：在 Terminal-Bench 2.0（89 任务，版本 2.0，2026-01）上，模型 X、预算 ≤$Y/任务、n=5，本 harness 通过率 63.2%（95% CI 58.1–68.3），同模型 Claude Code 基线 58.7%（配对差 +4.5pp，CI 下界 +0.8pp）。轨迹/镜像 digest/评分脚本：链接；独立复算记录：链接；未达标项：链接。

**预算估算（估算，须 D2 实测替换）**：单任务单次成本 c（强模型约 $0.5–3，未核实）→ 私有集 40×3=120c；TB2 89×3=267c；Aider 30×2=60c；SWE-V 50×3=150c；消融 400c；合计约 $0.5k–3k + 机器时间（Docker 镜像构建是大头）。

---

## I. 反面清单（自欺指标 → 可验证替代）

| # | 反模式 | 为何不可验证 | 替代 |
|---|---|---|---|
| I-1 | 自评分数/内部排行榜 | 无原始日志 | run_id + 轨迹 + 评分脚本 |
| I-2 | demo 视频/精剪截图 | 只展示成功样本 | 全任务结果 + 失败分类 |
| I-3 | 单次跑分或只报最好一次 | 无方差，最好≈上界 | n≥3（建议 5）+ 全部试验 |
| I-4 | 只报均值不报 n/CI | 无法判断显著性 | cluster bootstrap CI |
| I-5 | 针对基准调 prompt / 把答案塞进 system prompt | 不可迁移 | 预注册 prompt + 私有任务复核 |
| I-6 | agent-washing：换更强模型算 harness 功劳 | 归因错误 | 固定模型 + 模型×harness 二维对照 |
| I-7 | 不声明基准版本（Lite 冒充 Verified、TB Core 冒充 2.0） | 数字不可比 | 版本 + 数据集 hash + 日期同句出现 |
| I-8 | 隐藏重试/预算（10 次重试换 1 次成功） | 成本被藏 | 报 $/task、token/task、重试放大系数 |
| I-9 | 用 RSS 当内存（含 page cache/共享库重复计） | 随环境漂移 | PSS + 峰值 + 采样曲线 |
| I-10 | 开发机上跑性能，不写硬件/频率/容器限制 | 不可复现 | 固定机器 + cgroup + 环境清单 |
| I-11 | LLM-judge 自评、不校准 | 自我偏好/位置偏差 | 换位 + 多裁判 + 人工 κ |
| I-12 | 把 harness 崩溃/超时算成模型失败或丢弃 | 成功率虚高 | 失败四分类全公开 |
| I-13 | 「对标 Claude Code」但不同模型/版本/预算 | 不可比 | 同模型+同预算+同版本+配对 |
| I-14 | 拿 star/融资/客户 logo 当能力证据 | 社会证明≠能力 | 只认 A 节证据矩阵 |
| I-15 | 环境浮动（latest、拉 main） | 明天复现不出今天 | lockfile + digest + commit |
| I-16 | 只测「能跑通」不测「跑得对」 | 无正确性判定 | 测试判定 + 变异测试 |
| I-17 | 不公布未达标项/只挑子集报告 | p-hacking | 预注册 + LIMITATIONS 强制公开 |
| I-18 | 把二手汇总数字当官方榜单 | 传播错误 | 回源官方页 + 标注抓取日 |

---

## J. URL 清单（2026-11-28 逐条 HTTP 验证，除注明外均 200）

**基准与榜单**
- https://www.swebench.com/ （全量 2,294 / Lite 300）
- https://www.swebench.com/verified.html （500 实例，与 OpenAI 合作）
- https://www.swebench.com/lite
- https://www.swebench.com/submit.html
- https://github.com/SWE-bench/experiments （entries not artifacts；submit verify；2025-11-18 政策）
- https://github.com/SWE-bench/SWE-bench
- https://openai.com/index/introducing-swe-bench-verified/
- https://arxiv.org/abs/2601.11868 （TB2，89 任务，前沿 <65%）
- https://openreview.net/forum?id=a7Qa4CcHak （ICLR 2026）
- https://www.tbench.ai/ （官方榜单，JS 渲染）
- https://github.com/laude-institute/terminal-bench （旧版 Core v0.1.1）
- https://github.com/laude-institute/harbor
- https://agentbeats.dev/jngan00/terminal-bench-2-0 （第三方镜像，逐 agent 通过数）
- https://aider.chat/docs/leaderboards/
- https://epoch.ai/benchmarks/aider-polyglot （225 题、2 次尝试、头部约 88%）
- https://github.com/Aider-AI/aider
- https://arxiv.org/abs/2306.03091 （RepoBench R/C/P）
- https://pypi.org/project/repobench/0.2.0/ （⚠️ 同名不同物）
- https://arxiv.org/abs/2412.01769 （Commit0，57 库）
- https://github.com/commit-0/commit0
- https://openai.com/index/swe-lancer/ （1,400+ 任务/$1M；Diamond 子集；2025-07 移除联网）
- https://arxiv.org/abs/2403.07974 （LiveCodeBench）
- https://livecodebench.github.io/
- https://arxiv.org/abs/2406.15877 （BigCodeBench 1,140/139 库）
- https://bigcode-bench.github.io/
- https://arxiv.org/abs/2401.03065 （CRUXEval 800 函数）
- https://arxiv.org/abs/2504.02605 （Multi-SWE-bench，v1 7 语言 1,632）
- https://arxiv.org/abs/2504.21798 （SWE-smith，52k/128 仓）
- https://swesmith.com/
- https://arxiv.org/abs/2505.20411 （SWE-rebench，21k+ 持续刷新）
- https://arxiv.org/abs/2510.11977 （HAL，21,730 rollouts/$40k/2.5B token 日志）

**统计与方法**
- https://arxiv.org/abs/2107.03374 （pass@k 无偏估计）
- https://arxiv.org/abs/2411.00640 （Anthropic error bars：CI/聚类/配对/功效）
- https://arxiv.org/abs/2306.05685 （MT-Bench：>80% 一致性与三类偏差）
- https://arxiv.org/abs/2305.17926 （位置偏差）
- https://arxiv.org/abs/2410.21819 （自我偏好偏差）
- https://docs.scipy.org/doc/scipy/reference/generated/scipy.stats.bootstrap.html （默认 9999 次、BCa）
- https://doi.org/10.1145/3786583.3786882 （SWE-Bench Illusion）
- https://doi.org/10.1145/3805760.3814924 （SWE-Bench+：泄漏与弱测例）

**性能工具**
- https://github.com/sharkdp/hyperfine （warmup/prepare/离群/JSON）
- https://www.gnu.org/software/time/manual/ （Max RSS；脚本抓取 403，浏览器可访问）
- https://docs.kernel.org/filesystems/proc.html （smaps_rollup/PSS）
- https://docs.kernel.org/admin-guide/sysctl/vm.html （drop_caches）
- https://github.com/KDE/heaptrack
- https://valgrind.org/docs/manual/ms-manual.html （massif）
- https://perfwiki.github.io/ （原 perf.wiki 已迁移）
- https://bheisler.github.io/criterion.rs/book/

**自建评测工具箱**
- https://pitest.org/ （Java 变异测试）
- https://stryker-mutator.io/ （JS/TS 变异测试）
- https://mutants.rs/ （cargo-mutants）
- https://hypothesis.readthedocs.io/en/latest/
- https://fast-check.dev/
- https://proptest-rs.github.io/proptest/
- https://github.com/kevin1024/vcrpy （原文档域 404，用仓库页）
- https://rr-project.org/

**供应链**
- https://slsa.dev/spec/v1.0/levels
- https://in-toto.io/
- https://www.sigstore.dev/
- https://cyclonedx.org/
- https://spdx.dev/ （ISO/IEC 5962:2021）
- https://reproducible-builds.org/
- https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations
- https://docs.npmjs.com/generating-provenance-statements
- https://scorecard.dev/

---

## K. 事实核验状态

| 结论 | 状态 |
|---|---|
| SWE-bench Verified=500；全量 2,294/12 仓；Lite 300 | ✅ 官方页 |
| SWE-bench 2025-11-18 政策（仅学术机构） | ✅ experiments README 原文 |
| swebench submit verify 可无 Docker 复算 | ✅ README 原文 |
| TB2=89 任务、前沿 <65%、每任务独立环境+人工解+测试 | ✅ arXiv 摘要 |
| TB2 整轮 $1–100 | ✅ 论文正文（ar5iv 镜像）；区间宽，引用注明「取决于模型价」 |
| TB2 32,155 trials / 93 contributors / Daytona | ⚠️ 二手论文笔记，未在一手正文核实 |
| Aider polyglot=225 题/6 语言/2 次尝试 | ✅ 官方文档 + epoch.ai |
| Aider 头部约 88% | ⚠️ 第三方汇总，非官方榜单原页 |
| SWE-Lancer=1,400+/$1M/$50–$32,000/三重复核测试 | ✅ OpenAI 官方博客 |
| LiveCodeBench=400 题/时间切片/四类场景 | ✅ arXiv 摘要 |
| BigCodeBench=1,140/139 库/5.6 测试/99% 分支覆盖 | ✅ arXiv 摘要 |
| CRUXEval=800 函数、I/O 两任务 | ✅ arXiv/仓库 |
| Multi-SWE-bench 版本漂移（1,632/7 语 vs 2,132/8 语） | ✅ 论文 v1 摘要 vs NeurIPS 2025 摘要 |
| SWE-smith=52k/128 仓 | ✅ arXiv/ACM 摘要 |
| HAL=21,730 rollouts/~$40k/2.5B token 日志 | ✅ arXiv 摘要 |
| Commit0=57 库 | ✅ PyPI 项目页（论文未逐字核） |
| A 表 star 数 | ✅ 2026-11-28 HTML 抓取（近似计数） |
| A 表最近提交、语言 | ❌ 未抓取，全部「未核实」 |
| 多数仓库 license | ❌ 未核实（仅 hyperfine/criterion/fast-check/vcrpy/cargo-mutants/cosign/LiveCodeBench 可见 MIT/Apache-2.0） |
| 各基准「当前 SOTA 分数」 | ❌ 未核实（榜单动态，引用当日回源） |
| H 节性能阈值「建议初值」 | ❌ 非行业标准，需实测校准 |
| H 节预算估算 | ❌ 推算，公式已给，须实测替换 |
| CrossCodeEval 规模/口径 | ❌ 未核实 |
| 审计报价/周期 | ❌ 未核实 |
