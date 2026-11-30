// IESNA LM-63 (.ies) 文件解析 —— 提取垂直/水平角与坎德拉分布
import type { IESPhotometry } from "../core/types";

/**
 * 解析标准 IES 文件。支持最常见的 TILT=NONE 格式。
 * 失败时抛出带原文信息的错误。
 */
export function parseIES(text: string, fileName: string): IESPhotometry {
  const lines = text.split(/\r?\n/);
  const tokens: string[] = [];
  for (const line of lines) {
    if (line.trim().startsWith("TILT=")) {
      const tilt = line.trim().split("=")[1];
      if (tilt !== "NONE") throw new Error("仅支持 TILT=NONE 的 IES 文件");
      // TILT 行之后的内容全部按空白拆词
      const idx = lines.indexOf(line);
      for (let i = idx + 1; i < lines.length; i++) {
        for (const t of lines[i].trim().split(/\s+/)) if (t !== "") tokens.push(t);
      }
      break;
    }
  }
  if (tokens.length < 13) throw new Error("IES 文件结构不完整");

  let p = 0;
  const nLamp = parseInt(tokens[p++], 10);
  const lumensPerLamp = parseFloat(tokens[p++]);
  const multiplier = parseFloat(tokens[p++]);
  const nVertical = parseInt(tokens[p++], 10);
  const nHorizontal = parseInt(tokens[p++], 10);
  const photometryType = parseInt(tokens[p++], 10);
  const unitsType = parseInt(tokens[p++], 10);
  // 发光面尺寸字段（标准 5 个，精简文件 3 个）+ 功率。
  // 垂直角数组必以 0 起始且单调递增，从当前位置向后扫描该锚点，
  // 锚点前的数值字段即为尺寸+功率。
  let angleStart = -1;
  for (let i = p; i < tokens.length - nVertical; i++) {
    if (Math.abs(parseFloat(tokens[i])) > 1e-9) continue;
    let monotonic = true;
    for (let k = 1; k < nVertical; k++) {
      if (parseFloat(tokens[i + k]) <= parseFloat(tokens[i + k - 1])) {
        monotonic = false;
        break;
      }
    }
    if (monotonic) {
      angleStart = i;
      break;
    }
  }
  if (angleStart < 0) throw new Error("无法定位 IES 垂直角数组");
  // angleStart - p 个字段 = 尺寸字段 + 末尾功率
  const headerFields = tokens.slice(p, angleStart).map(Number);
  const inputPower = headerFields[headerFields.length - 1] ?? 0;
  void nLamp;
  void lumensPerLamp;
  void photometryType;
  void unitsType;
  p = angleStart;

  const verticalAngles: number[] = [];
  for (let i = 0; i < nVertical; i++) verticalAngles.push(parseFloat(tokens[p++]));
  const horizontalAngles: number[] = [];
  for (let i = 0; i < nHorizontal; i++) horizontalAngles.push(parseFloat(tokens[p++]));

  const candela: number[][] = [];
  for (let h = 0; h < nHorizontal; h++) {
    const row: number[] = [];
    for (let v = 0; v < nVertical; v++) {
      const raw = tokens[p++];
      if (raw === undefined) throw new Error("IES 数据点数与声明不符（提前结束）");
      row.push(parseFloat(raw) * multiplier);
    }
    candela.push(row);
  }
  if (candela.flat().some((v) => Number.isNaN(v))) throw new Error("IES 数值解析失败（数据点数与声明不符）");

  // 总光通量：对坎德拉分布做立体角积分（lm = ∫I dΩ）
  const totalLumens = integrateLumens(verticalAngles, candela[0] ?? []);
  void nLamp;
  void lumensPerLamp;

  return {
    fileName,
    nTilt: 0,
    nAngles: nVertical,
    verticalAngles,
    horizontalAngles,
    candela,
    inputPower,
    totalLumens: Math.round(totalLumens),
  };
}

function integrateLumens(angles: number[], intensity: number[]): number {
  let sum = 0;
  for (let i = 0; i < angles.length - 1; i++) {
    const a0 = (angles[i] * Math.PI) / 180;
    const a1 = (angles[i + 1] * Math.PI) / 180;
    const i0 = intensity[i] ?? 0;
    const i1 = intensity[i + 1] ?? 0;
    // 环形立体角 dΩ = 2π sin θ dθ
    sum += Math.PI * (i0 + i1) * (Math.cos(a0) - Math.cos(a1));
  }
  return sum;
}

/** 在 IES 分布上按垂直角（度）插值取坎德拉/1000lm；各向同性取第一行 */
export function sampleIES(ies: IESPhotometry, angleDeg: number): number {
  const row = ies.candela[0] ?? [];
  const a = ies.verticalAngles;
  if (row.length === 0) return 0;
  if (angleDeg <= a[0]) return row[0];
  if (angleDeg >= a[a.length - 1]) return row[row.length - 1];
  for (let i = 0; i < a.length - 1; i++) {
    if (angleDeg >= a[i] && angleDeg <= a[i + 1]) {
      const t = (angleDeg - a[i]) / Math.max(1e-6, a[i + 1] - a[i]);
      return row[i] + (row[i + 1] - row[i]) * t;
    }
  }
  return row[row.length - 1];
}
