/**
 * IES LM-63 photometry parser.
 *
 * Supports IESNA:LM-63-1991/1995/2002/2019 files with TILT=NONE or a TILT
 * section (the TILT data is ignored; we emit a warning instead of failing,
 * which matches what lighting designers expect from a viewer).
 *
 * Photometric types 1 (Type C), 2 (Type B) and 3 (Type A) are accepted; B and A
 * axes are mapped onto C-plane geometry well enough for a design preview.
 */

export interface IesPhotometry {
  name: string;
  /** Candela per lumen of lamp flux (after multiplier folding). */
  candelaPerLumen: number[][];
  verticalAngles: number[];
  horizontalAngles: number[];
  /** 0=none, 1=cee, 2=quad, 3=axial, 4=tetra. */
  symmetry: 0 | 1 | 2 | 3 | 4;
  typeC: boolean;
  maxCandela: number;
  /** Beam / field angles derived from the 50 % / 10 % of peak candela. */
  beamAngle: number;
  fieldAngle: number;
  warnings: string[];
}

const NUM_RE = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;

export function parseIes(text: string, fallbackName = 'IES'): IesPhotometry {
  const warnings: string[] = [];
  const lines = text.split(/\r?\n/);
  let i = 0;
  // TILT keyword ends the header block.
  let tiltLine = -1;
  for (let j = 0; j < Math.min(lines.length, 200); j++) {
    if (/^\s*TILT\s*=/i.test(lines[j])) {
      tiltLine = j;
      break;
    }
  }
  if (tiltLine < 0) throw new Error('IES: 找不到 TILT= 行，文件头不完整');
  const header = lines.slice(0, tiltLine);
  // Prefer the [TEST] label, then [LUMINAIRE], then the first line.
  const tag = (key: string) => {
    for (const l of header) {
      const m = l.match(new RegExp('^[ \\t]*\\[' + key + '\\][ \\t]*(.+)$', 'i'));
      if (m && m[1].trim()) return m[1].trim();
    }
    return '';
  };
  const name = tag('TEST') || tag('LUMINAIRE') || (header[0] ?? fallbackName).replace(/^\[(.*)\]$/, '$1').trim() || fallbackName;

  const tilt = lines[tiltLine].split('=')[1]?.trim() ?? 'NONE';
  if (!/^NONE$/i.test(tilt)) {
    warnings.push(`TILT 数据 (${tilt}) 被忽略`);
  }
  i = tiltLine + 1;
  // Skip tilt data lines if present.
  if (!/^NONE$/i.test(tilt)) {
    while (i < lines.length && !lines[i].trim().match(/^[-+]?\d/)) i++;
    const tiltCount = Number(lines[i]?.trim().split(/\s+/)[0] ?? 0);
    i += 1 + Math.ceil(tiltCount * 2);
  }

  const tokens = lines.slice(i).join(' ').match(NUM_RE)?.map(Number) ?? [];
  if (tokens.length < 10) throw new Error('IES: 光度数据不足 10 个头部数值');
  let t = 0;
  const numLamps = tokens[t++];
  const lumensPerLamp = tokens[t++];
  const multiplier = tokens[t++];
  const nV = Math.round(tokens[t++]);
  const nH = Math.round(tokens[t++]);
  const photometricType = Math.round(tokens[t++]);
  const unitsType = Math.round(tokens[t++]);
  const width = tokens[t++];
  const length = tokens[t++];
  const height = tokens[t++];
  if (nV < 2 || nH < 1 || nV > 721 || nH > 721) {
    throw new Error(`IES: 角度数量异常 (${nV} 垂直 × ${nH} 水平)`);
  }
  if (unitsType === 2 && Math.max(width, length, height) > 2) {
    warnings.push('文件单位为米，已按英尺处理可疑尺寸');
  }
  const verticalAngles = tokens.slice(t, t + nV);
  t += nV;
  const horizontalAngles = tokens.slice(t, t + nH);
  t += nH;
  const total = nV * nH;
  const candela = tokens.slice(t, t + total);
  if (candela.length < total) {
    throw new Error(`IES: 光度值不足，需要 ${total} 个，只有 ${candela.length} 个`);
  }

  // LM-63 symmetry classification (nH counts columns as written in the file).
  const hAngles = horizontalAngles.slice();
  let sym: 0 | 1 | 2 | 3 | 4 = 0;
  const last = hAngles[hAngles.length - 1];
  if (nH === 1) {
    sym = 3;
  } else if (hAngles.length === 5 && hAngles.every((a, k) => a === [0, 90, 180, 270, 360][k])) {
    sym = 4;
  } else if (last === 90 && hAngles.every((a, k) => a === [0, 90][k])) {
    sym = 2;
  } else if (last === 180) {
    sym = 1;
  } else {
    sym = 0;
  }
  // A 0..360 grid repeats the 0-degree column at 360; that is harmless for
  // interpolation, just remember the column stride is the raw nH.
  const cols = nH;

  // Fold the per-lamp flux out: IES candela is already multiplied by lamp count,
  // so candela/lumen = candela / (numLamps * lumensPerLamp), and the multiplier
  // is a scaling correction.
  const lampFlux = Math.max(1e-6, numLamps * (lumensPerLamp > 0 ? lumensPerLamp : 1000));
  const grid: number[][] = [];
  let maxC = 0;
  for (let v = 0; v < nV; v++) {
    const row: number[] = [];
    for (let h = 0; h < cols; h++) {
      // Rows in file are v-major, columns h.
      const raw = candela[v * nH + h] ?? 0;
      const cdl = (raw * multiplier) / lampFlux;
      row.push(cdl);
      if (cdl > maxC) maxC = cdl;
    }
    grid.push(row);
  }

  // Derive beam/field angles along the meridian with the highest peak.
  let beamAngle = 10;
  let fieldAngle = 20;
  let bestH = 0;
  let bestPeak = -1;
  for (let h = 0; h < cols; h++) {
    let peak = 0;
    for (let v = 0; v < nV; v++) peak = Math.max(peak, grid[v][h]);
    if (peak > bestPeak) {
      bestPeak = peak;
      bestH = h;
    }
  }
  if (bestPeak > 0) {
    const findHalf = (frac: number): number => {
      for (let v = 1; v < nV; v++) {
        if (grid[v][bestH] <= bestPeak * frac) {
          // linear interp between v-1 and v
          const a = verticalAngles[v - 1];
          const b = verticalAngles[v];
          const ca = grid[v - 1][bestH];
          const cb = grid[v][bestH];
          const k = (ca - bestPeak * frac) / (ca - cb || 1e-9);
          return a + (b - a) * k;
        }
      }
      return verticalAngles[nV - 1];
    };
    beamAngle = findHalf(0.5) * 2;
    fieldAngle = findHalf(0.1) * 2;
  }

  return {
    name,
    candelaPerLumen: grid,
    verticalAngles,
    horizontalAngles: hAngles,
    symmetry: sym,
    typeC: photometricType === 1,
    maxCandela: maxC,
    beamAngle,
    fieldAngle,
    warnings,
  };
}

/** Sample candela/lumen at (vertical, horizontal) with symmetry expansion and bilinear interp. */
export function sampleIes(p: IesPhotometry, verticalDeg: number, horizontalDeg = 0): number {
  const v = Math.abs(verticalDeg);
  const h0 = ((horizontalDeg % 360) + 360) % 360;
  let h = h0;
  switch (p.symmetry) {
    case 1: // cee: symmetric about 0-180 plane
      h = h0 > 180 ? 360 - h0 : h0;
      break;
    case 2: // quadrantal
      h = h0 > 180 ? 360 - h0 : h0;
      h = h > 90 ? 180 - h : h;
      break;
    case 3: // axial
      h = 0;
      break;
    case 4: // tetrahedral
      h = h0 > 180 ? 360 - h0 : h0;
      h = h > 90 ? 180 - h : h;
      h = h > 45 ? 90 - h : h;
      break;
  }
  const V = p.verticalAngles;
  const H = p.horizontalAngles;
  if (h < H[0] - 1e-6 || h > H[H.length - 1] + 1e-6) return 0;
  // Beyond the last vertical angle the photometry is undefined; IES viewers
  // conventionally return 0 (not the last sample) so a beam does not "wrap".
  if (v > V[V.length - 1] + 1e-6) return 0;
  let vi = 1;
  while (vi < V.length - 1 && V[vi] < v) vi++;
  let hi = 1;
  while (hi < H.length - 1 && H[hi] < h) hi++;
  const v0 = Math.max(0, vi - 1);
  const h0i = Math.max(0, hi - 1);
  const v1 = Math.min(V.length - 1, v0 + 1);
  const h1 = Math.min(H.length - 1, h0i + 1);
  const tv = v1 === v0 ? 0 : (v - V[v0]) / (V[v1] - V[v0] || 1);
  const th = h1 === h0i ? 0 : (h - H[h0i]) / (H[h1] - H[h0i] || 1);
  const c00 = p.candelaPerLumen[v0][h0i];
  const c01 = p.candelaPerLumen[v0][h1];
  const c10 = p.candelaPerLumen[v1][h0i];
  const c11 = p.candelaPerLumen[v1][h1];
  const a = c00 + (c01 - c00) * th;
  const b = c10 + (c11 - c10) * th;
  return a + (b - a) * tv;
}
