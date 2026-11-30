#!/usr/bin/env node
// 校验 DESIGN.md 与分章文档/图表/基线一致。用法：
//   node tools/verify-design-doc.mjs            # 校验
//   node tools/verify-design-doc.mjs --write    # 写入基线哈希（源文档变更后需重新确认再写）
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const doc = read("DESIGN.md");
const norm = (s) => s.replace(/[\s　]/g, "").replace(/[−–—]/g, "-").replace(/’/g, "'");
const ndoc = norm(doc);
const rows = (section) => section.split("\n").filter((l) => l.startsWith("|"));
const H2 = [...doc.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => ({ n: +m[1], title: m[2] }));
const sec = (n) => {
  const i = doc.indexOf("\n## " + n + ". ");
  if (i < 0) return "";
  const j = doc.indexOf("\n## ", i + 4);
  return doc.slice(i, j < 0 ? doc.length : j);
};
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.log("FAIL " + msg); } };
const has = (needle, where = "DESIGN.md") => ok(ndoc.includes(norm(needle)), where + " 缺少：" + needle);

// 1) 章节结构
ok(H2.length === 14, "应有 §0–§13 共 14 个二级章节，实际 " + H2.length);
for (let i = 0; i < 14; i++) ok(H2[i]?.n === i, "章节顺序错误：第 " + i + " 个是 §" + H2[i]?.n);

// 2) 表格行数与求和
const risks = rows(sec(10)).filter((l) => /^\| R\d+ \|/.test(l));
ok(risks.length === 23, "§10.1 风险表应为 23 行，实际 " + risks.length);
ok(["R1", "R8", "R16", "R23"].every((r) => risks.some((l) => l.startsWith("| " + r + " |"))), "风险表缺 R1/R8/R16/R23");
const lr = rows(sec(11)).filter((l) => /^\| R(1[6-9]|2[0-3]) \|/.test(l));
ok(lr.length === 8, "§11.9 长任务风险应为 8 行（R16–R23），实际 " + lr.length);
const ms = rows(sec(9)).filter((l) => /^\| \*\*M\d/.test(l));
ok(ms.length === 7, "§9.2 里程碑应为 M0–M6 共 7 行，实际 " + ms.length);
const qs = rows(sec(10)).filter((l) => /^\| Q\d \|/.test(l));
ok(qs.length === 6, "§10.2 拍板决策应为 Q1–Q6 共 6 行，实际 " + qs.length);

// 3) LOC 预算求和
const s3 = sec(3);
const modStart = s3.indexOf("| 模块 | 职责 | 关键接口 | LOC 预算 |");
const modBlock = s3.slice(modStart).split("\n").slice(1);
const modAll = [];
for (const l of modBlock) { if (!l.startsWith("|")) break; if (/^\| `[a-z]+`/.test(l)) modAll.push(l); }
const modRows = modAll.filter((l) => !/^\| `longrun`/.test(l));
const sum = modRows.reduce((a, l) => a + Number((l.split("|").at(-2) || "").trim()), 0);
ok(modRows.length === 12 && sum === 7700, "§3.4 十二模块 LOC 求和应为 7,700，实际 " + sum + "（行数 " + modRows.length + "）");
ok(modAll.some((l) => /^\| `longrun`（M6）/.test(l) && l.split("|").at(-2).trim() === "600"), "§3.4 缺 longrun 600 行单列");
const lrRows = rows(sec(11)).filter((l) => /^\| `longrun\//.test(l));
const lrSum = lrRows.reduce((a, l) => a + Number(l.split("|")[2].trim()), 0);
ok(lrRows.length === 9 && lrSum === 600, "§11.6 longrun 九模块求和应为 600，实际 " + lrSum);

// 4) 图表：引用存在、源文件存在、PNG/SVG 成对
const figs = [...new Set([...doc.matchAll(/\]\((diagrams\/[^)]+)\)/g)].map((m) => m[1]))];
for (const f of figs) {
  ok(fs.existsSync(path.join(root, f)), "图文件不存在：" + f);
  if (f.endsWith(".png")) {
    const base = f.replace(/\.png$/, "");
    ok(fs.existsSync(path.join(root, base + ".svg")), "缺 SVG：" + base + ".svg");
    ok(fs.existsSync(path.join(root, base + ".dot")) || fs.existsSync(path.join(root, base + ".puml")), "缺绘图源：" + base + ".{dot,puml}");
  }
}
ok(figs.length >= 10, "嵌入图数量过少：" + figs.length);
ok(!/[┌┐└┘├┤┬┴┼│─]/.test(doc), "正文出现 ASCII 制表符（图必须用专业绘图工具）");

// 5) 指向源文档/证据/工具的链接存在
for (const m of doc.matchAll(/\]\((docs\/[^)#]+|research\/[^)#]+|tools\/[^)#]+)\)/g)) {
  ok(fs.existsSync(path.join(root, m[1])), "链接目标不存在：" + m[1]);
}

// 6) 数字与术语锚点（整合后必须保留的当前设计事实）
const anchors = [
  "−30.1%", "−25%", "n≥57", "n≥200", "n≥356", "0.766", "[0.437,1.410]",
  "106,079", "74,176", "1,016MB", "8.2–8.6×", "60,845", "5.32–5.71s",
  "≤80ms", "≤1.2s", "≤200ms", "≤10ms", "≤50ms", "≤400ms",
  "7,700", "600", "15 周", "18 周", "22 周", "12,400",
  "R1–R23", "Q1–Q6", "M0–M6", "G1–G7", "11 个", "8 个", "7 道门禁",
  "2,000", "1,500", "4,000", "6,000", "≤8K", "≥80%", "0.95", "0.85",
  "20 分钟", "1.6×", "0.8×", "600 token", "2K", "8K", "15%",
  "12/60/20/12/10", "291", "354", "373", "385", "249", "97", "12.6 亿",
  "54,464", "19,200", "0.16", "0.8W", "65,536", "L0–L4", "L1–L7",
  "E-L1", "E-L2", "Ubuntu 24.04", "Node 22.5", "1.6.5", "1.6.2", "Apache-2.0",
];
for (const a of anchors) has(a, "锚点");

// 7) 基线哈希：源文档未在整合后被悄悄改动
const baselinePath = path.join(root, "tools/design-doc-baseline.json");
const sources = ["docs/00-executive-summary.md","docs/01-requirements-and-boundaries.md","docs/02-architecture.md","docs/03-code-graph-integration.md","docs/04-multi-agent-org.md","docs/05-skill-system.md","docs/06-performance-budget.md","docs/07-verification-and-eval.md","docs/08-roadmap.md","docs/09-risks-and-open-questions.md","docs/12-long-horizon-tasks.md","README.md"];
const hashOf = (p) => crypto.createHash("sha256").update(fs.readFileSync(path.join(root, p))).digest("hex");
if (process.argv.includes("--write")) {
  fs.writeFileSync(baselinePath, JSON.stringify({ generated: new Date().toISOString().slice(0, 10), files: Object.fromEntries(sources.map((p) => [p, hashOf(p)])) }, null, 2) + "\n");
  console.log("baseline written: " + sources.length + " files");
} else {
  const base = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  for (const p of sources) ok(base.files[p] === hashOf(p), "源文档在整合后被改动：" + p);
}

console.log("\n" + (fail ? "FAILED" : "PASSED") + "  " + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
