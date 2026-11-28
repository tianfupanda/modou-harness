#!/usr/bin/env node
// 图表布局自动校验：Graphviz 输出 plain 布局，检查节点重叠、标签越界、出画布。
// 用法：npm i -D @viz-js/viz && node diagrams/qa/check-layout.mjs
import { instance } from "@viz-js/viz";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const viz = await instance();
const isWide = (ch) => {
  const c = ch.codePointAt(0);
  return (c >= 0x2e80 && c <= 0x9fff) || (c >= 0xff00 && c <= 0xffef) || "·→：".includes(ch);
};
const textWidth = (s, fs) => {
  let w = 0;
  for (const ch of s) w += isWide(ch) ? fs : fs * 0.6;
  return w;
};

let failed = 0;
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".dot")).sort()) {
  const dot = fs.readFileSync(path.join(dir, f), "utf8");
  let plain;
  try {
    plain = viz.renderString(dot, { format: "plain" });
  } catch (e) {
    console.error(`FAIL ${f}: render error ${e}`);
    failed++;
    continue;
  }
  let gw = 0, gh = 0;
  const nodes = [];
  for (const ln of plain.split("\n")) {
    if (ln.startsWith("graph ")) { const p = ln.split(" "); gw = +p[2]; gh = +p[3]; }
    const m = ln.match(/^node\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+"(.*)"\s+/);
    if (!m) continue;
    nodes.push({ name: m[1], x: +m[2], y: +m[3], w: +m[4], h: +m[5], label: m[6] });
  }
  const problems = [];
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      const ox = Math.min(a.x + a.w / 2, b.x + b.w / 2) - Math.max(a.x - a.w / 2, b.x - b.w / 2);
      const oy = Math.min(a.y + a.h / 2, b.y + b.h / 2) - Math.max(a.y - a.h / 2, b.y - b.h / 2);
      if (ox > 1 && oy > 1) problems.push(`节点重叠 ${a.name}/${b.name}`);
    }
    if (a.x - a.w / 2 < -2 || a.x + a.w / 2 > gw + 2 || a.y - a.h / 2 < -2 || a.y + a.h / 2 > gh + 2) {
      problems.push(`出画布 ${a.name}`);
    }
    const inner = a.w * 72 - 2 * 0.22 * 72;
    const need = Math.max(...a.label.split("\\n").map((l) => textWidth(l, 10)));
    if (need > inner + 1) problems.push(`标签越界 ${a.name} 需要 ${need.toFixed(0)}pt 可用 ${inner.toFixed(0)}pt`);
  }
  if (problems.length) {
    failed++;
    console.log(`FAIL ${f}`);
    for (const p of problems) console.log("  - " + p);
  } else {
    console.log(`OK   ${f}（${nodes.length} 节点，画布 ${gw.toFixed(1)}×${gh.toFixed(1)} in）`);
  }
}
process.exit(failed ? 1 : 0);
