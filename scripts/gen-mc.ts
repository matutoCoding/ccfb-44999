// 一次性构建脚本：由 Bourke 三角表派生边表与补集行，产出 mcTables.ts
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const raw = readFileSync(join(here, "..", "src", "cave", "bourkeTable.ts"), "utf8");
const parsed = new Map<number, number[]>();
raw.split("\n").forEach((line) => {
  const t = line.trim();
  if (!t.startsWith("[")) return;
  const vals = t.replace(/[[\]]/g, "").split(",").filter((s) => s.length).map(Number);
  // 行号按出现顺序对应 cubeIndex
  parsed.set(parsed.size, vals);
});

const full: number[][] = new Array(256);
for (const [idx, row] of parsed) full[idx] = row;

// 补集补全：cube 255-i 的等值面与 i 同构，三角形反向
const pad = (row: number[]) => {
  const r = row.filter((v) => v >= 0);
  while (r.length < 16) r.push(-1);
  return r;
};
for (let i = 0; i < 256; i++) {
  if (full[i]) continue;
  const mirror = full[255 - i];
  if (!mirror) throw new Error(`无法补全 cube ${i}（镜像 ${255 - i} 也缺失）`);
  const edges = mirror.filter((v) => v >= 0);
  const reversed: number[] = [];
  for (let k = 0; k < edges.length; k += 3) reversed.push(edges[k + 2], edges[k + 1], edges[k]);
  full[i] = pad(reversed);
}
for (let i = 0; i < 256; i++) if (!full[i]) throw new Error(`cube ${i} 仍缺失`);

// 边表：每个 cubeIndex 用到了哪些边
const edgeTable = new Array(256).fill(0);
full.forEach((tri, cube) => {
  let bits = 0;
  for (const e of tri) if (e >= 0) bits |= 1 << e;
  edgeTable[cube] = bits;
});

let out = `// 自动生成的 Marching Cubes 查找表（Paul Bourke 公共域三角表 + 补集派生 + 边表）
// 由 scripts/gen-mc.ts 生成，勿手改
export const EDGE_TABLE: number[] = [
`;
for (let i = 0; i < 256; i += 8) out += "  " + edgeTable.slice(i, i + 8).join(", ") + ",\n";
out += "];\n\nexport const TRI_TABLE: number[][] = [\n";
for (const row of full) out += "  [" + row.join(", ") + "],\n";
out += "];\n";
writeFileSync(join(here, "..", "src", "cave", "mcTables.ts"), out);
console.log("mcTables.ts generated: 256 rows, source rows =", parsed.size);
