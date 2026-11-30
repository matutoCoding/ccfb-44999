// Node 冒烟测试：洞穴生成规模、光度/藻类计算正确性（不依赖 DOM）
import { generateCave } from "../src/cave/caveGenerator.ts";
import { lampToPatch, summarizePatch } from "../src/light/photometry.ts";
import { blackBodySpectrum, algaeWeights, spectralFactors, presetSpectrum } from "../src/light/spectrum.ts";
import { parseIES } from "../src/light/ies.ts";
import type { LampRuntime, SurfacePatch, AlgaeConfig } from "../src/core/types.ts";

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) {
    failures++;
    console.error("  ✗", msg);
  } else console.log("  ✓", msg);
}

console.log("== 1. 程序化洞穴 ==");
const cave = generateCave(20260001);
const tris = cave.mesh.indices.length / 3;
assert(tris > 250000 && tris < 360000, `三角面数量 ~30 万（实际 ${tris.toLocaleString()}）`);
assert(cave.features.length >= 30, `特征标注 ≥30（实际 ${cave.features.length}）`);
assert(cave.lampAnchors.length >= 30 && cave.lampAnchors.length <= 42, `灯位锚点 30-40（实际 ${cave.lampAnchors.length}）`);
assert(cave.patches.length > 400, `表面采样片充足（实际 ${cave.patches.length}）`);
assert(cave.walkway.length > 50, `游步道折线点（实际 ${cave.walkway.length}）`);
const types = new Set(cave.features.map((f) => f.type));
assert(["stalactite", "stalagmite", "curtain"].every((t) => types.has(t as never)), "含钟乳石/石笋/石幔三类");
// 顶点/索引一致性
assert(cave.mesh.positions.length / 3 === cave.mesh.normals.length / 3, "位置与法线数组等长");
assert(cave.mesh.indices.every((i) => i < cave.mesh.positions.length / 3), "索引不越界");
assert(cave.mesh.featureTags.length === cave.mesh.positions.length / 3, "特征标签逐顶点对应");

console.log("== 2. 光谱 ==");
const warm = blackBodySpectrum(3000);
const cool = blackBodySpectrum(5600);
assert(warm.length === 41 && cool.length === 41, "光谱 41 个采样（380-780nm）");
const wf = spectralFactors(warm);
const cf = spectralFactors(cool);
assert(wf.norm > 0 && cf.norm > 0, "黑体光谱归一化因子为正");
// 藻类权重曲线本身应在叶绿素吸收峰（435/475/665nm）高于绿光谷（550nm）
const aw = algaeWeights();
const wlIndex = (wl: number) => (wl - 380) / 10;
assert(aw[wlIndex(440)] > aw[wlIndex(550)], "叶绿素蓝峰(440nm)权重高于绿光谷(550nm)");
assert(aw[wlIndex(660)] > aw[wlIndex(550)], "叶绿素红峰(660nm)权重高于绿光谷(550nm)");
// RGB 紫彩灯（蓝紫+红双峰）的催藻指数应显著高于暖白 LED
const rgbFactor = spectralFactors(presetSpectrum("rgb-purple"));
const warmFactor = spectralFactors(presetSpectrum("warm-led"));
const rgbAlgae = rgbFactor.par / rgbFactor.norm;
const warmAlgae = warmFactor.par / warmFactor.norm;
assert(rgbAlgae > warmAlgae * 1.2, `RGB 紫彩灯单位亮度藻类刺激比暖白 LED 高 20% 以上（${(rgbAlgae / warmAlgae).toFixed(2)}×）`);
assert(algaeWeights().length === 41, "藻类权重表长度正确");

console.log("== 3. 光度与 DLI ==");
const lamp: LampRuntime = {
  id: "l1",
  position: { x: 0, y: 0, z: 0 },
  direction: { x: 0, y: -1, z: 0 },
  beamAngle: 30,
  cutoffAngle: 50,
  lumens: 2000,
  powerW: 24,
  spectrum: warm,
  efficiency: 0.9,
  enabled: true,
  dailyHours: 10,
  avgDim: 1,
};
// 受光判定：法线与入射方向（灯→表面）同向时受光，与真实洞壁“外法线朝灯、光打向墙”等价
const patchDirect: SurfacePatch = {
  id: 0,
  center: { x: 0, y: -3, z: 0 },
  normal: { x: 0, y: -1, z: 0 },
  area: 0.5,
};
const patchGrazing: SurfacePatch = {
  id: 1,
  center: { x: 5, y: -0.2, z: 0 },
  normal: { x: 0.999, y: -0.04, z: 0 },
  area: 0.5,
};
const c1 = lampToPatch(lamp, patchDirect);
const c2 = lampToPatch(lamp, patchGrazing);
assert(c1.lux > 50, `直射点照度合理（${c1.lux.toFixed(1)} lux）`);
assert(c1.lux > c2.lux * 3, `直射照度远大于掠射角照度（${c1.lux.toFixed(0)} vs ${c2.lux.toFixed(0)}）`);
const cfg: AlgaeConfig = { warnDLI: 3, dangerDLI: 6, defaultHours: 10 };
const summary = summarizePatch(0, [{ lampId: "l1", lux: c1.lux, par: c1.par, dailyHours: 10, avgDim: 1 }], cfg);
assert(summary.dli > 0, `DLI 为正（${summary.dli.toFixed(3)} mol/m²/d）`);
assert(summary.risk === "safe" || summary.risk === "warn", "单灯 3m 处风险不超标");
// 距离平方衰减
const far: SurfacePatch = { ...patchDirect, id: 2, center: { x: 0, y: -6, z: 0 } };
const c3 = lampToPatch(lamp, far);
assert(Math.abs(c3.lux / c1.lux - 0.25) < 0.05, `距离加倍照度约 1/4（比例 ${(c3.lux / c1.lux).toFixed(3)}）`);

console.log("== 4. IES 解析 ==");
const iesText = `IESNA:LM-63-1995
TILT=NONE
1 2000 1 9 1 1 1 1 1
24 1 1 1 1000
0 10 20 30 40 50 60 70 80
0
1200 1100 900 600 320 140 50 12 2
`;
try {
  const ies = parseIES(iesText, "test.ies");
  assert(ies.nAngles === 9, `IES 垂直角 9 个（实际 ${ies.nAngles}）`);
  assert(ies.totalLumens > 0, `IES 积分光通量为正（${ies.totalLumens}）`);
} catch (err) {
  assert(false, "IES 解析不抛错: " + (err as Error).message);
}

console.log("== 5. RGB 紫彩灯 vs 暖白灯藻类刺激 ==");
const rgbLamp: LampRuntime = { ...lamp, spectrum: blackBodySpectrum(3000).map((v, i) => {
  // 模拟紫双峰
  const wl = 380 + i * 10;
  return Math.max(v * 0.4, Math.exp(-((wl - 445) ** 2) / 400) + Math.exp(-((wl - 630) ** 2) / 500));
}) };
const rgbContrib = lampToPatch(rgbLamp, patchDirect);
const rgbRatio = rgbContrib.par / Math.max(1e-6, rgbContrib.lux);
const warmRatio2 = c1.par / Math.max(1e-6, c1.lux);
assert(rgbRatio > warmRatio2, `同照度下紫彩灯 PAR 光子占比更高（${rgbRatio.toFixed(4)} > ${warmRatio2.toFixed(4)}）`);

console.log(failures === 0 ? "\n全部冒烟测试通过 ✅" : `\n${failures} 项失败 ❌`);
process.exit(failures === 0 ? 0 : 1);
