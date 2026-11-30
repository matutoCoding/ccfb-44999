// 光谱工具：380-780nm、10nm 步长，共 41 个采样
// 藻类光合加权参考 McCree 光合有效辐射(PAR) 曲线与叶绿素吸收峰
import type { LuminaireModel } from "../core/types";

export const SPEC_MIN = 380;
export const SPEC_STEP = 10;
export const SPEC_COUNT = 41; // 380..780

export function wavelengthAt(i: number): number {
  return SPEC_MIN + i * SPEC_STEP;
}

/** 黑体辐射近似光谱（归一化），用于按色温生成默认光谱 */
export function blackBodySpectrum(colorTempK: number): number[] {
  const c2 = 1.4388e7; // nm·K
  const out: number[] = [];
  for (let i = 0; i < SPEC_COUNT; i++) {
    const wl = wavelengthAt(i);
    // 普朗克定律相对值
    const v = 1 / (Math.pow(wl, 5) * (Math.exp(c2 / (wl * colorTempK)) - 1));
    out.push(v);
  }
  const max = Math.max(...out);
  return out.map((v) => v / max);
}

/**
 * 藻类光合有效权重（每 10nm）。
 * 叶绿素 a/b 在 430nm、475nm、660nm 附近吸收强，绿光 550nm 利用低。
 * 数值为经验相对权重，用于方案间相对比较而非实验室级定量。
 */
const ALGAE_WEIGHT_CACHE = new Map<number, number[]>();

export function algaeWeights(): number[] {
  const cached = ALGAE_WEIGHT_CACHE.get(0);
  if (cached) return cached;
  const gauss = (wl: number, mu: number, sigma: number) =>
    Math.exp(-((wl - mu) ** 2) / (2 * sigma * sigma));
  const w: number[] = [];
  for (let i = 0; i < SPEC_COUNT; i++) {
    const wl = wavelengthAt(i);
    const parEnvelope = wl >= 400 && wl <= 700 ? 1 : 0.15;
    const chlorophyll =
      0.9 * gauss(wl, 435, 18) + 0.7 * gauss(wl, 475, 20) + 1.0 * gauss(wl, 665, 16);
    w.push(parEnvelope * (0.35 + chlorophyll));
  }
  ALGAE_WEIGHT_CACHE.set(0, w);
  return w;
}

/** 人眼明视觉 V(λ) 权重（粗采样），用于把光谱折回照度 */
const V_LAMBDA = [
  0.004, 0.012, 0.04, 0.1, 0.21, 0.38, 0.6, 0.79, 0.91, 0.98, 1.0, 0.98, 0.93, 0.84, 0.71, 0.56,
  0.41, 0.28, 0.175, 0.1, 0.055, 0.029, 0.015, 0.007, 0.003, 0.0015, 0.0007, 0.0003, 0.00015,
  0.00007, 0.00003,
];

export function photopicWeights(): number[] {
  // V(λ) 采样起始 400nm，步长 10nm，共 31 点；对齐到 380 起始的 41 点数组
  const out = new Array(SPEC_COUNT).fill(0);
  for (let i = 0; i < V_LAMBDA.length; i++) out[i + 2] = V_LAMBDA[i];
  return out;
}

/** 光谱加权聚合：返回 [光合有效权重积分, 明视觉权重积分, 归一化因子] */
export function spectralFactors(spectrum: number[]): { par: number; vis: number; norm: number } {
  const aw = algaeWeights();
  const vw = photopicWeights();
  let par = 0,
    vis = 0,
    norm = 0;
  for (let i = 0; i < SPEC_COUNT; i++) {
    const s = spectrum[i] ?? 0;
    par += s * aw[i];
    vis += s * vw[i];
    norm += s;
  }
  return { par, vis, norm: norm || 1 };
}

/** 色温转 RGB（用于 Babylon 灯光颜色与预览），sRGB 0-255 */
export function colorTempToRGB(kelvin: number): [number, number, number] {
  const t = kelvin / 100;
  let r: number, g: number, b: number;
  if (t <= 66) {
    r = 255;
    g = 99.47 * Math.log(t) - 161.12;
    b = t <= 19 ? 0 : 138.52 * Math.log(t - 10) - 305.04;
  } else {
    r = 329.7 * Math.pow(t - 60, -0.1332);
    g = 288.12 * Math.pow(t - 60, -0.0755);
    b = 255;
  }
  const clamp = (x: number) => Math.max(0, Math.min(255, Math.round(x)));
  return [clamp(r), clamp(g), clamp(b)];
}

/** 常见灯具光谱预设 */
export function presetSpectrum(kind: "warm-led" | "neutral-led" | "cool-led" | "rgb-purple" | "halogen"): number[] {
  switch (kind) {
    case "warm-led":
      return blackBodySpectrum(3000).map((v, i) => v * (wavelengthAt(i) > 550 ? 1.1 : 0.75));
    case "neutral-led":
      return blackBodySpectrum(4000);
    case "cool-led":
      return blackBodySpectrum(5600).map((v, i) => v * (wavelengthAt(i) < 520 ? 1.25 : 0.9));
    case "rgb-purple": {
      // 老彩色灯：蓝紫+红双峰，正是容易催藻且显脏的组合
      const g = (mu: number, sig: number) =>
        Array.from({ length: SPEC_COUNT }, (_, i) => Math.exp(-((wavelengthAt(i) - mu) ** 2) / (2 * sig * sig)));
      const a = g(445, 14),
        b = g(630, 16);
      return a.map((v, i) => Math.max(v, b[i]));
    }
    case "halogen":
      return blackBodySpectrum(2700);
  }
}

/** 灯具型号缺省光谱（按色温自动生成） */
export function defaultSpectrumFor(model: LuminaireModel): number[] {
  if (model.spectrum && model.spectrum.length === SPEC_COUNT) return model.spectrum;
  return blackBodySpectrum(model.colorTemp || 4000);
}
