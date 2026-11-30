// 纯函数光度学计算：单灯对单点的照度、PAR 光子通量、DLI、藻类风险
// 全部无 DOM 依赖，可在 Web Worker 中运行
import type {
  AlgaeConfig,
  LampRuntime,
  PatchResult,
  SurfacePatch,
  GlareViewpoint,
  GlareHit,
} from "../core/types";
import { angleBetween, clamp, deg2rad, dot, norm, sub } from "../core/vecmath";
import type { Vec3 } from "../core/types";
import { sampleIES } from "./ies";
import { spectralFactors } from "./spectrum";

/**
 * 灯具在给定方向上的发光强度（坎德拉）。
 * 有 IES 用 IES，否则用光束角构造高斯型光束。
 */
export function candelaInDirection(lamp: LampRuntime, dir: Vec3): number {
  const angle = angleBetween(lamp.direction, dir);
  let cdPerKlumen: number;
  if (lamp.ies) {
    cdPerKlumen = sampleIES(lamp.ies, angle);
  } else {
    cdPerKlumen = syntheticBeam(angle, lamp.beamAngle, lamp.cutoffAngle);
  }
  // IES 数值通常是 cd/1000lm
  return (cdPerKlumen * lamp.lumens) / 1000;
}

/**
 * 无 IES 时的合成光束（cd/1000lm）。
 * 用 I(θ) = I0 · cos^n θ 建模，n 由光束角反解（光束角定义为光强降到 50% 的全角），
 * 在截光角外平滑截断。I0 归一化使全空间积分等于 1000 lm。
 */
function syntheticBeam(angleDeg: number, beamAngle: number, cutoffAngle: number): number {
  const halfBeamRad = deg2rad(beamAngle / 2);
  const halfCutRad = deg2rad(Math.max(cutoffAngle / 2, beamAngle / 2 + 4));
  // cos^n(halfBeam) = 0.5 → n = ln(0.5)/ln(cos(halfBeam))
  const n = Math.log(0.5) / Math.log(Math.max(0.05, Math.cos(halfBeamRad)));
  // ∫ I dΩ = 2π·I0/(n+2) = 1000 lm → I0
  const i0 = (1000 * (n + 2)) / (2 * Math.PI);
  const theta = deg2rad(angleDeg);
  if (theta >= halfCutRad) return 0;
  const base = i0 * Math.pow(Math.max(0, Math.cos(theta)), n);
  if (theta <= halfBeamRad) return base;
  // 光束角到截光角之间余弦过渡到 0
  const t = (theta - halfBeamRad) / (halfCutRad - halfBeamRad);
  return base * 0.5 * (1 + Math.cos(Math.PI * Math.min(1, t)));
}

export interface PatchContribution {
  lampId: string;
  /** 照度 lux (lm/m²) */
  lux: number;
  /** 光合光子通量密度 μmol/m²/s */
  par: number;
}

/** 单灯对单个表面片的贡献（不含遮挡，遮挡由调用方过滤） */
export function lampToPatch(lamp: LampRuntime, patch: SurfacePatch): PatchContribution {
  const toPatch = sub(patch.center, lamp.position);
  const r2 = dot(toPatch, toPatch);
  if (r2 < 0.04) return { lampId: lamp.id, lux: 0, par: 0 };
  const r = Math.sqrt(r2);
  const dir = scaleVec(toPatch, 1 / r);

  const intensity = candelaInDirection(lamp, dir);
  // 入射角余弦。洞壁法线朝外（指向洞内、朝向灯位），入射光 dir 从灯指向表面；
  // 受光面“指向光源”的法线就是其外法线本身，故 cosθ = normal·dir。
  const cosInc = clamp(dot(patch.normal, dir), 0, 1);
  // E = I·cosθ / r²，再乘灯具效率（藏灯位杂散损失）
  const lux = (intensity * cosInc / r2) * lamp.efficiency;

  // 光谱换算：PAR 光子占比（用归一化光谱形状，使比较不受总亮度影响）
  const { par: parW, vis, norm: specNorm } = spectralFactors(lamp.spectrum);
  const parRatio = vis > 0 ? parW / vis : 0.4;
  const par = lux * 0.018 * parRatio * (specNorm > 0 ? 1 : 1);

  return { lampId: lamp.id, lux, par };
}

function scaleVec(a: Vec3, s: number): Vec3 {
  return { x: a.x * s, y: a.y * s, z: a.z * s };
}

/** 一片表面的全日累计：DLI = PAR(μmol/m²/s) × 3600 × 小时 / 1e6 (mol/m²/d) */
export function summarizePatch(
  patchId: number,
  contributions: { lampId: string; lux: number; par: number; dailyHours: number; avgDim: number }[],
  config: AlgaeConfig
): PatchResult {
  let lux = 0,
    dli = 0;
  const lampDli = new Map<string, number>();
  for (const c of contributions) {
    lux += c.lux * c.avgDim;
    const patchDli = (c.par * c.avgDim * 3600 * c.dailyHours) / 1e6;
    dli += patchDli;
    lampDli.set(c.lampId, (lampDli.get(c.lampId) ?? 0) + patchDli);
  }
  const parNow = contributions.reduce((s, c) => s + c.par * c.avgDim, 0);
  let dominant: string | undefined;
  let best = 0;
  for (const [id, v] of lampDli) if (v > best) {
    best = v;
    dominant = id;
  }
  const risk: PatchResult["risk"] = dli >= config.dangerDLI ? "danger" : dli >= config.warnDLI ? "warn" : "safe";
  return { patchId, lux, dli, par: parNow, risk, dominantLamp: dominant };
}

/** 藻类全量/增量计算核心（在 worker 内调用） */
export function computeAlgae(
  lamps: LampRuntime[],
  patches: SurfacePatch[],
  config: AlgaeConfig,
  visibility: Record<number, string[]> | undefined,
  onProgress?: (done: number, total: number) => void
): { patches: PatchResult[]; lampContribution: Record<string, number> } {
  const lampMap = new Map(lamps.map((l) => [l.id, l]));
  const results: PatchResult[] = new Array(patches.length);
  const lampTotal = new Map<string, number>();

  const batch = Math.max(1, Math.floor(patches.length / 40));
  for (let pi = 0; pi < patches.length; pi++) {
    const patch = patches[pi];
    const visible = visibility ? new Set(visibility[patch.id] ?? []) : null;
    const contribs: Parameters<typeof summarizePatch>[1] = [];
    for (const lamp of lamps) {
      if (!lamp.enabled) continue;
      if (visible && !visible.has(lamp.id)) continue;
      const c = lampToPatch(lamp, patch);
      if (c.lux <= 0) continue;
      contribs.push({
        lampId: c.lampId,
        lux: c.lux,
        par: c.par,
        dailyHours: lamp.dailyHours,
        avgDim: lamp.avgDim,
      });
    }
    const summary = summarizePatch(patch.id, contribs, config);
    results[pi] = summary;
    if (summary.dominantLamp) {
      lampTotal.set(summary.dominantLamp, (lampTotal.get(summary.dominantLamp) ?? 0) + summary.dli);
    }
    if (onProgress && (pi % batch === 0 || pi === patches.length - 1)) onProgress(pi + 1, patches.length);
  }

  const lampContribution: Record<string, number> = {};
  for (const [id, v] of lampTotal) lampContribution[id] = v;
  return { patches: results, lampContribution };
}

/** 眩光评估：沿游步道视点，对视锥内灯具算等效光幕亮度 */
export function computeGlare(
  viewpoints: GlareViewpoint[],
  lamps: LampRuntime[],
  visibility: Record<number, string[]> | undefined
): { hits: GlareHit[]; worstPerView: Record<number, GlareHit | undefined> } {
  const hits: GlareHit[] = [];
  const worstPerView: Record<number, GlareHit | undefined> = {};

  for (const vp of viewpoints) {
    const visible = visibility ? new Set(visibility[vp.id] ?? []) : null;
    let worst: GlareHit | undefined;
    for (const lamp of lamps) {
      if (!lamp.enabled) continue;
      if (visible && !visible.has(lamp.id)) continue;
      const toLamp = sub(lamp.position, vp.position);
      const r = Math.sqrt(dot(toLamp, toLamp));
      if (r < 0.5) continue;
      const dir = norm(toLamp);
      const offAxis = angleBetween(vp.lookDir, dir);
      if (offAxis > vp.fovDeg / 2 + lamp.cutoffAngle / 2 + 12) continue;

      const angle = angleBetween(scaleVec(lamp.direction, -1), dir); // 灯出射方向与视线夹角
      const intensity = candelaInDirection(lamp, dir);
      // 视线方向上的灯亮度 → 等效光幕亮度（CIE 杂散角函数简化）
      const theta = Math.max(0.1, offAxis);
      const veiling = (10 * intensity * lamp.efficiency) / (r * r * theta * theta);
      void angle;

      const level: GlareHit["level"] =
        veiling > 0.6 ? "intolerable" : veiling > 0.25 ? "disturbing" : veiling > 0.08 ? "perceptible" : "none";
      if (level === "none") continue;
      const hit: GlareHit = {
        viewpointId: vp.id,
        lampId: lamp.id,
        angleDeg: Math.round(offAxis * 10) / 10,
        veilingLuminance: Math.round(veiling * 1000) / 1000,
        level,
      };
      hits.push(hit);
      if (!worst || hit.veilingLuminance > worst.veilingLuminance) worst = hit;
    }
    worstPerView[vp.id] = worst;
  }
  return { hits, worstPerView };
}
