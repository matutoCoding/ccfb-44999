/**
 * Procedural test cave: a big entrance chamber → narrow crawl → high main hall
 * → second squeeze → exit gallery. Deterministic for a given seed so the demo,
 * the tests and the worker all see identical geometry.
 *
 * Pipeline: signed distance field (SDF) → surface-nets polygonisation → feature
 * tagging (stalactites, stalagmites, curtains…) → adaptive midpoint subdivision
 * with surface reprojection → smooth normals.
 *
 * The subdivision is what turns the cheap ~70k-face coarse cage into the
 * 300k-face production mesh used for the frame-rate target, without paying for
 * a 0.2 m SDF grid (which costs ~30× more evaluations).
 */
import { clamp, fbm3, noise3, Rng, smoothstep, softMax } from '../core/math.ts';
import type { Vec3 } from '../core/math.ts';
import type { CaveMeta, Feature, FeatureKind } from '../core/types.ts';

export interface CaveMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  /** Per-triangle feature id. */
  triFeature: Int32Array;
  /** Per-vertex feature id (majority vote). */
  vertFeature: Uint16Array;
  /** Per-vertex wetness 0..1. */
  vertWetness: Float32Array;
  features: Feature[];
  meta: CaveMeta;
}

export interface CaveOptions {
  seed: number;
  /** Target triangle count; the mesh is subdivided to reach it. */
  targetTriangles?: number;
  /** 0..1 progress callback. */
  onProgress?: (p: number, label: string) => void;
}

interface SpineSample {
  t: number;
  cx: number;
  cy: number;
  cz: number;
  rx: number;
  ry: number;
}

const PROFILE: [number, number, number][] = [
  [0.0, 8.0, 6.2],
  [0.09, 10.4, 7.4],
  [0.19, 7.4, 5.8],
  [0.28, 2.5, 2.9],
  [0.36, 1.9, 2.2],
  [0.42, 2.3, 2.7],
  [0.5, 9.2, 9.6],
  [0.58, 11.2, 10.4],
  [0.66, 8.6, 8.0],
  [0.73, 2.9, 3.1],
  [0.8, 2.0, 2.6],
  [0.87, 5.6, 5.0],
  [0.94, 7.2, 5.6],
  [1.0, 3.6, 3.2],
];

export function spineAt(t: number): SpineSample {
  const cx = 34 * Math.sin(t * Math.PI * 1.15) + 6 * Math.sin(t * Math.PI * 3.1);
  const cz = 74 * t + 7 * Math.sin(t * Math.PI * 2.4);
  const cy = 3.5 * Math.sin(t * Math.PI * 1.7) + 7.0 * t * t;
  let rx = 4;
  let ry = 4;
  for (let i = 0; i < PROFILE.length - 1; i++) {
    const a = PROFILE[i];
    const b = PROFILE[i + 1];
    if (t >= a[0] && t <= b[0]) {
      const k = smoothstep(0, 1, (t - a[0]) / (b[0] - a[0]));
      rx = a[1] + (b[1] - a[1]) * k;
      ry = a[2] + (b[2] - a[2]) * k;
      break;
    }
    rx = b[1];
    ry = b[2];
  }
  return { t, cx, cy, cz, rx, ry };
}

const Z0 = -18;
const Z1 = 98;

interface Cone {
  x: number;
  y: number;
  z: number;
  r: number;
  h: number;
  up: boolean;
  id: number;
  kind: FeatureKind;
}

const KIND_COLORS: Record<FeatureKind, [number, number, number]> = {
  floor: [0.34, 0.31, 0.26],
  wall: [0.36, 0.33, 0.28],
  ceiling: [0.30, 0.27, 0.23],
  stalactite: [0.78, 0.74, 0.66],
  stalagmite: [0.6, 0.54, 0.44],
  column: [0.68, 0.63, 0.53],
  curtain: [0.82, 0.73, 0.6],
  flowstone: [0.54, 0.47, 0.39],
  pool: [0.16, 0.29, 0.34],
  boulder: [0.3, 0.29, 0.26],
  walkway: [0.44, 0.41, 0.37],
};

const KIND_WET: Record<FeatureKind, number> = {
  floor: 0.5,
  wall: 0.35,
  ceiling: 0.25,
  stalactite: 0.95,
  stalagmite: 0.7,
  column: 0.6,
  curtain: 0.85,
  flowstone: 0.5,
  pool: 1,
  boulder: 0.2,
  walkway: 0.1,
};

/** Cave bounds, shared by the SDF grid and the meta bounding box. */
const BOUNDS = {
  min: [-32, -10, -18] as Vec3,
  max: [64, 36, 98] as Vec3,
};

/**
 * March from an interior point along a horizontal direction until the SDF says
 * we are outside the void, then bisect back to the surface. Returns the hit
 * distance and a wall normal estimated from the SDF gradient.
 */
function marchWall(
  sdf: (x: number, y: number, z: number) => number,
  x: number,
  y: number,
  z: number,
  dx: number,
  dz: number,
  maxT: number,
): { t: number; nx: number; ny: number; nz: number } {
  const step = 0.12;
  let prev = 0;
  let hit = maxT;
  for (let t = step; t <= maxT; t += step) {
    if (sdf(x + dx * t, y, z + dz * t) > 0) {
      hit = t;
      break;
    }
    prev = t;
  }
  let lo = prev;
  let hi = hit;
  for (let k = 0; k < 18; k++) {
    const mid = (lo + hi) / 2;
    if (sdf(x + dx * mid, y, z + dz * mid) > 0) hi = mid;
    else lo = mid;
  }
  const t = (lo + hi) / 2;
  const hx = x + dx * t;
  const hz = z + dz * t;
  const e = 0.15;
  let nx = sdf(hx + e, y, hz) - sdf(hx - e, y, hz);
  let ny = sdf(hx, y + e, hz) - sdf(hx, y - e, hz);
  let nz = sdf(hx, y, hz + e) - sdf(hx, y, hz - e);
  const nl = Math.hypot(nx, ny, nz) || 1;
  // SDF grows outward, so the gradient points into the rock; flip it to face
  // the cavity.
  return { t, nx: -nx / nl, ny: -ny / nl, nz: -nz / nl };
}

export function generateCave(opts: CaveOptions): CaveMesh {
  const { seed, onProgress } = opts;
  const target = opts.targetTriangles ?? 300_000;
  const rng = new Rng(seed);
  const h = 0.4; // coarse grid spacing, metres

  const features: Feature[] = [];
  let featureId = 1;
  const addFeature = (kind: FeatureKind, name: string): number => {
    const id = featureId++;
    features.push({
      id,
      kind,
      name,
      triCount: 0,
      color: KIND_COLORS[kind],
      wetness: KIND_WET[kind],
      legacyDose: 0,
    });
    return id;
  };
  // Generic rock is split per cave *section*, not lumped into one "洞壁":
  // algae risk is a property of a place, and a 190 000-triangle wall averaged
  // into a single number tells a maintenance crew nothing actionable.
  const sections: { from: number; to: number; name: string }[] = [
    { from: 0.0, to: 0.2, name: '入口大厅' },
    { from: 0.2, to: 0.45, name: '窄道' },
    { from: 0.45, to: 0.7, name: '主厅' },
    { from: 0.7, to: 0.86, name: '二段窄道' },
    { from: 0.86, to: 1.0, name: '出口廊道' },
  ];
  const sectionIndex = (t: number): number => {
    for (let i = 0; i < sections.length; i++) if (t < sections[i].to) return i;
    return sections.length - 1;
  };
  const kindLabel: Partial<Record<FeatureKind, string>> = {
    floor: '洞底',
    wall: '洞壁',
    ceiling: '洞顶',
    pool: '水潭',
    boulder: '崩落岩块',
  };
  const genericBySection: Partial<Record<FeatureKind, number[]>> = {};
  for (const k of ['floor', 'wall', 'ceiling', 'pool'] as FeatureKind[]) {
    genericBySection[k] = sections.map((sec) => addFeature(k, `${sec.name}·${kindLabel[k]}`));
  }
  const generic: Partial<Record<FeatureKind, number>> = {};
  for (const k of Object.keys(genericBySection) as FeatureKind[]) {
    generic[k] = genericBySection[k]![0];
  }
  generic.boulder = addFeature('boulder', '崩落岩块');

  const cones: Cone[] = [];
  // Ornaments seeded along the spine in the wide sections.
  let ornamentNo = 0;
  for (let i = 0; i < 52; i++) {
    const t = 0.025 + (i / 52) * 0.95 + rng.range(-0.006, 0.006);
    const s = spineAt(t);
    if (s.rx < 3.4) continue;
    const ang = rng.range(0, Math.PI * 2);
    const radial = rng.range(0.1, 0.78);
    const x = s.cx + Math.cos(ang) * s.rx * radial;
    const z = s.cz + Math.sin(ang) * s.rx * radial;
    ornamentNo++;
    if (rng.next() < 0.6) {
      const id = addFeature('stalactite', `钟乳石 ${ornamentNo}`);
      cones.push({
        x,
        y: s.cy + s.ry * rng.range(0.74, 0.93),
        z,
        r: rng.range(0.5, 1.45),
        h: rng.range(2.0, 8.0),
        up: true,
        kind: 'stalactite',
        id,
      });
    } else {
      const id = addFeature(rng.next() < 0.6 ? 'stalagmite' : 'column', `石笋/石柱 ${ornamentNo}`);
      const baseY = s.cy - s.ry * rng.range(0.5, 0.78);
      const hh = rng.range(1.4, 5.6);
      cones.push({ x, y: baseY, z, r: rng.range(0.45, 1.35), h: hh, up: false, kind: 'stalagmite', id });
      if (rng.next() < 0.3) {
        cones.push({
          x,
          y: baseY + hh + rng.range(0.3, 0.9),
          z,
          r: rng.range(0.45, 0.8),
          h: Math.max(1.2, s.cy + s.ry - (baseY + hh)),
          up: true,
          kind: 'column',
          id,
        });
      }
    }
  }
  // Curtains (石幔): flat-ish sheets along hall walls.
  for (let ci = 0; ci < 7; ci++) {
    const t = [0.05, 0.08, 0.12, 0.53, 0.56, 0.61, 0.9][ci] + rng.range(-0.008, 0.008);
    const s = spineAt(t);
    const side = ci % 2 === 0 ? -1 : 1;
    const id = addFeature('curtain', `石幔 ${ci + 1}`);
    cones.push({
      x: s.cx + side * s.rx * 0.9,
      y: s.cy + s.ry * 0.78,
      z: s.cz + rng.range(-2.5, 2.5),
      r: rng.range(0.45, 0.8),
      h: rng.range(5, 10),
      up: true,
      kind: 'curtain',
      id,
    });
  }

  // ---- fast SDF ----
  const NT = 512;
  const tblCx = new Float32Array(NT + 1);
  const tblCy = new Float32Array(NT + 1);
  const tblCz = new Float32Array(NT + 1);
  const tblRx = new Float32Array(NT + 1);
  const tblRy = new Float32Array(NT + 1);
  for (let i = 0; i <= NT; i++) {
    const s = spineAt(i / NT);
    tblCx[i] = s.cx;
    tblCy[i] = s.cy;
    tblCz[i] = s.cz;
    tblRx[i] = s.rx;
    tblRy[i] = s.ry;
  }
  const coneBox = cones.map((c) => {
    const rad = Math.max(c.r, 0.1);
    const ylo = c.up ? c.y - c.h : c.y;
    const yhi = c.up ? c.y : c.y + c.h;
    return [c.x - rad * 1.4, ylo - 0.6, c.z - rad * 1.4, c.x + rad * 1.4, yhi + 0.6, c.z + rad * 1.4];
  });

  const sdf = (px: number, py: number, pz: number): number => {
    const f = clamp(((pz - tblCz[0]) / (tblCz[NT] - tblCz[0])) * NT, 0, NT - 1e-4);
    const i0 = f | 0;
    const ft = f - i0;
    const cx = tblCx[i0] + (tblCx[i0 + 1] - tblCx[i0]) * ft;
    const cy = tblCy[i0] + (tblCy[i0 + 1] - tblCy[i0]) * ft;
    const cz = tblCz[i0] + (tblCz[i0 + 1] - tblCz[i0]) * ft;
    const rx = tblRx[i0] + (tblRx[i0 + 1] - tblRx[i0]) * ft;
    const ry = tblRy[i0] + (tblRy[i0 + 1] - tblRy[i0]) * ft;
    const dx = (px - cx) / rx;
    const dy = (py - cy) / ry;
    const radial = Math.sqrt(dx * dx + dy * dy);
    // Ellipse-approx distance.
    let d = (radial - 1) * Math.min(rx, ry) * 0.92;
    // Close the tube at both ends so the mesh is watertight (no ray leaks).
    const tRaw = (pz - tblCz[0]) / (tblCz[NT] - tblCz[0]);
    if (tRaw < 0 || tRaw > 1) {
      d = Math.max(d, (tRaw < 0 ? -tRaw : tRaw - 1) * (tblCz[NT] - tblCz[0]));
    }
    // Flat floor.
    if (dy < 0.3) {
      const floorY = cy - ry * 0.8;
      const plane = py - floorY;
      d = Math.max(d, -plane - 0.35);
    }
    if (Math.abs(d) > 4.0) {
      // Far from the tunnel wall: no ornaments or detail can reach here.
      return d + (d > 0 ? 0.6 : -0.3);
    }
    // Wall roughness (strong on walls, gentle on the floor).
    const wallness = smoothstep(0.15, 0.95, Math.abs(dy));
    const rough = (fbm3(px * 0.35, py * 0.35, pz * 0.35, 3) - 0.5) * 1.5 * wallness +
      (noise3(px * 0.85, py * 0.85, pz * 0.85) - 0.5) * 0.16;
    d += rough;
    // Ornaments (smooth union).
    for (let ci = 0; ci < cones.length; ci++) {
      const b = coneBox[ci];
      if (px < b[0] || py < b[1] || pz < b[2] || px > b[3] || py > b[4] || pz > b[5]) continue;
      const c = cones[ci];
      const ax = px - c.x;
      const az = pz - c.z;
      const ay = c.up ? c.y - py : py - c.y;
      if (ay < -0.35 || ay > c.h + 0.35) continue;
      const radiusAt = Math.max(0.05, c.r * Math.pow(1 - clamp(ay / c.h, 0, 1), 0.85));
      const k = Math.sqrt(ax * ax + az * az) - radiusAt;
      // Rounded tip.
      const tipY = c.up ? -ay : ay - c.h;
      const tipD = Math.hypot(k < 0 ? 0 : k, Math.max(0, tipY));
      const cd = k > 0 && tipY > 0 ? tipD : Math.max(k, -Math.max(-ay, tipY) * 0.4);
      d = -softMax(-d, -cd, 0.3);
    }
    return d;
  };
  onProgress?.(0.05, '采样洞穴距离场');

  // ---- surface nets ----
  const [gx0, gy0, gz0] = BOUNDS.min;
  const [gx1, gy1, gz1] = BOUNDS.max;
  const nx = Math.ceil((gx1 - gx0) / h) + 1;
  const ny = Math.ceil((gy1 - gy0) / h) + 1;
  const nz = Math.ceil((gz1 - gz0) / h) + 1;
  const values = new Float32Array(nx * ny * nz);
  let idx = 0;
  for (let k = 0; k < nz; k++) {
    const pz = gz0 + k * h;
    for (let j = 0; j < ny; j++) {
      const py = gy0 + j * h;
      for (let i = 0; i < nx; i++) {
        values[idx++] = sdf(gx0 + i * h, py, pz);
      }
    }
    if (k % 48 === 0) onProgress?.(0.05 + 0.45 * (k / nz), '采样洞穴距离场');
  }
  const at = (i: number, j: number, k: number) => values[i + nx * (j + ny * k)];

  const cw = nx - 1;
  const ch = ny - 1;
  const cd = nz - 1;
  const cellVert = new Int32Array(cw * ch * cd).fill(-1);
  const verts: number[] = [];
  let vcount = 0;
  const corners: [number, number, number][] = [
    [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
    [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1],
  ];
  const edges: [number, number][] = [
    [0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4],
    [0, 4], [1, 5], [2, 6], [3, 7],
  ];
  for (let k = 0; k < cd; k++) {
    for (let j = 0; j < ch; j++) {
      for (let i = 0; i < cw; i++) {
        const cs = [
          at(i, j, k), at(i + 1, j, k), at(i + 1, j + 1, k), at(i, j + 1, k),
          at(i, j, k + 1), at(i + 1, j, k + 1), at(i + 1, j + 1, k + 1), at(i, j + 1, k + 1),
        ];
        let mask = 0;
        for (let c = 0; c < 8; c++) if (cs[c] < 0) mask |= 1 << c;
        if (mask === 0 || mask === 255) continue;
        let sx = 0, sy = 0, sz = 0, cnt = 0;
        for (const [a, b] of edges) {
          const va = cs[a];
          const vb = cs[b];
          if (va < 0 === vb < 0) continue;
          const t = va / (va - vb || 1e-9);
          const ca = corners[a];
          const cb = corners[b];
          sx += ca[0] + (cb[0] - ca[0]) * t;
          sy += ca[1] + (cb[1] - ca[1]) * t;
          sz += ca[2] + (cb[2] - ca[2]) * t;
          cnt++;
        }
        if (!cnt) continue;
        cellVert[i + cw * (j + ch * k)] = vcount++;
        verts.push(gx0 + (i + sx / cnt) * h, gy0 + (j + sy / cnt) * h, gz0 + (k + sz / cnt) * h);
      }
    }
  }
  onProgress?.(0.55, '提取等值面');

  const tris: number[] = [];
  const quad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) tris.push(a, c, b, a, d, c);
    else tris.push(a, b, c, a, c, d);
  };
  for (let k = 1; k < cd; k++) {
    for (let j = 1; j < ch; j++) {
      for (let i = 1; i < cw; i++) {
        const v0 = at(i, j, k);
        const cv = (a: number, b: number, c: number) => cellVert[a + cw * (b + ch * c)];
        // x-edge
        if (v0 < 0 !== at(i + 1, j, k) < 0) {
          quad(cv(i, j - 1, k - 1), cv(i, j, k - 1), cv(i, j, k), cv(i, j - 1, k), v0 < 0);
        }
        // y-edge
        if (v0 < 0 !== at(i, j + 1, k) < 0) {
          quad(cv(i - 1, j, k - 1), cv(i, j, k - 1), cv(i, j, k), cv(i - 1, j, k), v0 < 0);
        }
        // z-edge
        if (v0 < 0 !== at(i, j, k + 1) < 0) {
          quad(cv(i - 1, j - 1, k), cv(i, j - 1, k), cv(i, j, k), cv(i - 1, j, k), v0 < 0);
        }
      }
    }
  }
  onProgress?.(0.65, '标记钟乳石与石幔');

  // Drop degenerate triangles (surface nets emits a few where a cell has only
  // one crossing); they would otherwise become pinholes in the closed mesh.
  {
    const keep = new Uint8Array(tris.length / 3).fill(1);
    for (let t = 0; t < tris.length / 3; t++) {
      const a = tris[t * 3], b = tris[t * 3 + 1], c = tris[t * 3 + 2];
      if (a === b || b === c || a === c) {
        keep[t] = 0;
        continue;
      }
      const e1x = verts[b * 3] - verts[a * 3], e1y = verts[b * 3 + 1] - verts[a * 3 + 1], e1z = verts[b * 3 + 2] - verts[a * 3 + 2];
      const e2x = verts[c * 3] - verts[a * 3], e2y = verts[c * 3 + 1] - verts[a * 3 + 1], e2z = verts[c * 3 + 2] - verts[a * 3 + 2];
      const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      if (nx * nx + ny * ny + nz * nz < 1e-12) keep[t] = 0;
    }
    let w = 0;
    for (let t = 0; t < keep.length; t++) {
      if (!keep[t]) continue;
      tris[w++] = tris[t * 3];
      tris[w++] = tris[t * 3 + 1];
      tris[w++] = tris[t * 3 + 2];
    }
    tris.length = w;
  }

  // ---- feature tagging on the coarse cage ----
  let triCount = tris.length / 3;
  const triFeature = new Int32Array(triCount);
  for (let t = 0; t < triCount; t++) {
    const a = tris[t * 3] * 3;
    const b = tris[t * 3 + 1] * 3;
    const c = tris[t * 3 + 2] * 3;
    const mx = (verts[a] + verts[b] + verts[c]) / 3;
    const my = (verts[a + 1] + verts[b + 1] + verts[c + 1]) / 3;
    const mz = (verts[a + 2] + verts[b + 2] + verts[c + 2]) / 3;
    let fid = generic.floor!;
    let best = 0.75;
    for (const cn of cones) {
      const ay = cn.up ? cn.y - my : my - cn.y;
      if (ay < -0.1 || ay > cn.h) continue;
      const rad = Math.max(0.05, cn.r * Math.pow(1 - clamp(ay / cn.h, 0, 1), 0.85));
      const dd = Math.abs(Math.hypot(mx - cn.x, mz - cn.z) - rad);
      if (dd < best) {
        best = dd;
        fid = cn.id;
      }
    }
    if (best === 0.75) {
      const ax = verts[a], ay = verts[a + 1], az = verts[a + 2];
      const e1x = verts[b] - ax, e1y = verts[b + 1] - ay, e1z = verts[b + 2] - az;
      const e2x = verts[c] - ax, e2y = verts[c + 1] - ay, e2z = verts[c + 2] - az;
      const nxv = e1y * e2z - e1z * e2y;
      const nyv = e1z * e2x - e1x * e2z;
      const nzv = e1x * e2y - e1y * e2x;
      const nl = Math.hypot(nxv, nyv, nzv) || 1;
      const nyv2 = nyv / nl;
      const tz = clamp((mz - tblCz[0]) / (tblCz[NT] - tblCz[0]), 0, 1);
      const s = spineAt(tz);
      const sec = sectionIndex(tz);
      const pick = (k: FeatureKind) => genericBySection[k]![sec];
      if (nyv2 > 0.62 && my > s.cy) fid = pick('ceiling');
      else if (nyv2 < -0.55) {
        // Puddles: low-frequency noise picks out a few depressions on the
        // floor. A blanket "anything facing up is water" rule paints the whole
        // cave floor blue. Pools only form in the calmer, wider sections.
        const pnoise = fbm3(mx * 0.06, my * 0.06, mz * 0.06, 2);
        const wide = s.rx > 5.0;
        fid = wide && pnoise > 0.63 ? pick('pool') : pick('floor');
      }
      else fid = pick('wall');
    }
    triFeature[t] = fid;
  }

  // ---- coarse normals, then adaptive subdivision ----
  const normals = computeNormals(verts, tris, vcount);
  onProgress?.(0.72, '细分网格');
  const subdiv = subdivide(verts, tris, triFeature, normals, vcount, target, sdf);
  const verts2 = subdiv.verts;
  const tris2 = subdiv.tris;
  const triFeature2 = subdiv.triFeature;

  // Midpoint projection can invert a triangle's winding on strongly curved
  // rock. A flipped triangle shades with an inverted normal, which shows up as
  // a regular grid of dark patches on the walls. Repair by comparing each face
  // normal with the smooth vertex normals and swapping the winding where they
  // disagree, then recompute the smooth normals.
  fixWinding(verts2, tris2);
  const normals2 = computeNormals(verts2, tris2, subdiv.vcount);
  onProgress?.(0.9, '平滑法线');

  // ---- per-vertex attributes ----
  const vertCount = subdiv.vcount;
  const vertFeature = new Uint16Array(vertCount).fill(generic.floor!);
  const votes = new Int32Array(featureId + 1);
  const seen = new Int32Array(vertCount).fill(-1);
  for (let t = 0; t < tris2.length / 3; t++) {
    const fid = triFeature2[t];
    for (let k = 0; k < 3; k++) {
      const vi = tris2[t * 3 + k];
      if (seen[vi] !== fid) {
        // vote with one sample per triangle-vertex pair
        vertFeature[vi] = fid;
        seen[vi] = fid;
      }
    }
    void votes;
  }
  // Majority vote pass: vertices on the border between two features take the
  // feature of the triangle that gave them the strongest claim (stalactite >
  // curtain > floor), which keeps tips from being swallowed by the cave wall.
  const rank: Record<string, number> = { stalactite: 5, curtain: 5, column: 4, stalagmite: 4, ceiling: 2, wall: 2, floor: 1, pool: 1, boulder: 1 };
  const kindOf = (fid: number) => features[fid - 1].kind;
  for (let t = 0; t < tris2.length / 3; t++) {
    const fid = triFeature2[t];
    for (let k = 0; k < 3; k++) {
      const vi = tris2[t * 3 + k];
      const cur = vertFeature[vi];
      if (rank[kindOf(fid)] > rank[kindOf(cur)]) vertFeature[vi] = fid;
    }
  }
  const vertWetness = new Float32Array(vertCount);
  for (let i = 0; i < vertCount; i++) {
    const f = features[vertFeature[i] - 1];
    // Wetness also depends on height inside the cave: pool margins and tips drip.
    const n = noise3(verts2[i * 3] * 0.6, verts2[i * 3 + 1] * 0.6, verts2[i * 3 + 2] * 0.6);
    vertWetness[i] = clamp(f.wetness * (0.75 + 0.5 * n), 0, 1);
  }
  for (const f of features) f.triCount = 0;
  for (let t = 0; t < triCount2(tris2); t++) features[triFeature2[t] - 1].triCount++;
  // Area-weighted centroids so the layout tool can aim a spot at an ornament
  // without guessing where it is.
  const fcX = new Float64Array(featureId + 1);
  const fcY = new Float64Array(featureId + 1);
  const fcZ = new Float64Array(featureId + 1);
  const fcW = new Float64Array(featureId + 1);
  for (let t = 0; t < tris2.length / 3; t++) {
    const fid = triFeature2[t];
    const a = tris2[t * 3] * 3;
    const b = tris2[t * 3 + 1] * 3;
    const c = tris2[t * 3 + 2] * 3;
    const e1x = verts2[b] - verts2[a], e1y = verts2[b + 1] - verts2[a + 1], e1z = verts2[b + 2] - verts2[a + 2];
    const e2x = verts2[c] - verts2[a], e2y = verts2[c + 1] - verts2[a + 1], e2z = verts2[c + 2] - verts2[a + 2];
    const w = 0.5 * Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x);
    fcX[fid] += ((verts2[a] + verts2[b] + verts2[c]) / 3) * w;
    fcY[fid] += ((verts2[a + 1] + verts2[b + 1] + verts2[c + 1]) / 3) * w;
    fcZ[fid] += ((verts2[a + 2] + verts2[b + 2] + verts2[c + 2]) / 3) * w;
    fcW[fid] += w;
  }
  for (const f of features) {
    const w = fcW[f.id] || 1;
    f.centroid = [fcX[f.id] / w, fcY[f.id] / w, fcZ[f.id] / w];
  }

  // ---- walkway, viewpoints, mounting sockets ----
  const path: Vec3[] = [];
  const viewpoints: CaveMeta['viewpoints'] = [];
  const sockets: CaveMeta['sockets'] = [];
  const groundAt = (x: number, z: number, fromY: number): number => {
    let y = fromY;
    for (let i = 0; i < 400; i++) {
      if (sdf(x, y, z) > 0) {
        const lo = y;
        const hi = y + 0.05;
        let a = lo, b = hi;
        for (let k = 0; k < 20; k++) {
          const m = (a + b) / 2;
          if (sdf(x, m, z) > 0) b = m;
          else a = m;
        }
        return b;
      }
      y -= 0.05;
    }
    return fromY - 20;
  };
  const STEPS = 96;
  for (let i = 0; i <= STEPS; i++) {
    const t = i / STEPS;
    const s = spineAt(clamp(t, 0.005, 0.995));
    const gy = groundAt(s.cx, s.cz, s.cy);
    path.push([s.cx, gy + 0.18, s.cz]);
    if (i % 3 === 0) {
      const nxt = spineAt(clamp(t + 0.03, 0, 1));
      viewpoints.push({
        pos: [s.cx, gy + 1.62, s.cz],
        look: [nxt.cx - s.cx, 0.15, nxt.cz - s.cz],
        name: `观景点 ${String(viewpoints.length + 1).padStart(2, '0')}`,
      });
    }
    if (i % 3 === 1) {
      // Fixture mounts must sit *inside the void*, just off the rock face.
      // A fixed fraction of the spine radius is wrong wherever the ellipse
      // narrows: the "socket" ends up embedded in the wall, so every shadow
      // ray from it starts inside geometry and every lamp reads 0 lx.
      const side = i % 6 === 1 ? -1 : 1;
      const ang = Math.PI / 2 + side * (0.55 + ((i * 7) % 5) * 0.06);
      const dirX = Math.cos(ang);
      const dirZ = Math.sin(ang);
      const py = groundAt(s.cx, s.cz, s.cy) + 1.0 + ((i * 3) % 4) * 0.32;
      const wall = marchWall(sdf, s.cx, py, s.cz, dirX, dirZ, s.rx + 2.5);
      // 0.45 m clear of the face: enough that the fixture body, its shadow
      // rays and the 5 cm normal offset never start inside a triangle.
      const inset = 0.45;
      const px = s.cx + dirX * Math.max(0.4, wall.t - inset);
      const pz = s.cz + dirZ * Math.max(0.4, wall.t - inset);
      // Outward normal of the rock, flipped to face the cavity.
      sockets.push({
        pos: [px, py, pz],
        normal: [wall.nx, Math.max(0.25, wall.ny), wall.nz],
        mount: i % 9 === 1 ? 'ground' : i % 9 === 4 ? 'hide' : 'clip',
      });
    }
  }

  // Bounding box from the real mesh.
  const bmin: Vec3 = [Infinity, Infinity, Infinity];
  const bmax: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertCount; i++) {
    for (let k = 0; k < 3; k++) {
      const v = verts2[i * 3 + k];
      if (v < bmin[k]) bmin[k] = v;
      if (v > bmax[k]) bmax[k] = v;
    }
  }

  onProgress?.(1, '完成');
  return {
    positions: new Float32Array(verts2),
    normals: normals2,
    indices: new Uint32Array(tris2),
    triFeature: triFeature2,
    vertFeature,
    vertWetness,
    features,
    meta: {
      min: bmin,
      max: bmax,
      path,
      viewpoints,
      sockets,
      triangles: tris2.length / 3,
      vertices: vertCount,
    },
  };
}

/**
 * Make triangle winding agree with the smooth (area-weighted) normal field.
 * Runs two passes so a bad face cannot flip its neighbours back.
 */
function fixWinding(verts: number[], tris: number[]): void {
  for (let pass = 0; pass < 4; pass++) {
    const smooth = computeNormals(verts, tris, verts.length / 3);
    let flipped = 0;
    for (let t = 0; t < tris.length / 3; t++) {
      const ia = tris[t * 3];
      const ib = tris[t * 3 + 1];
      const ic = tris[t * 3 + 2];
      const ax = verts[ia * 3], ay = verts[ia * 3 + 1], az = verts[ia * 3 + 2];
      const e1x = verts[ib * 3] - ax, e1y = verts[ib * 3 + 1] - ay, e1z = verts[ib * 3 + 2] - az;
      const e2x = verts[ic * 3] - ax, e2y = verts[ic * 3 + 1] - ay, e2z = verts[ic * 3 + 2] - az;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const sx = smooth[ia * 3] + smooth[ib * 3] + smooth[ic * 3];
      const sy = smooth[ia * 3 + 1] + smooth[ib * 3 + 1] + smooth[ic * 3 + 1];
      const sz = smooth[ia * 3 + 2] + smooth[ib * 3 + 2] + smooth[ic * 3 + 2];
      // Near-zero smooth normal means the neighbourhood is symmetric (a
      // saddle or a pinch); flipping there would just oscillate.
      if (sx * sx + sy * sy + sz * sz < 1e-8) continue;
      if (nx * sx + ny * sy + nz * sz < 0) {
        tris[t * 3 + 1] = ic;
        tris[t * 3 + 2] = ib;
        flipped++;
      }
    }
    if (flipped === 0) break;
  }
}

function triCount2(tris: number[]): number {
  return tris.length / 3;
}

export function computeNormals(verts: number[], tris: number[], vcount: number): Float32Array {
  const n = new Float32Array(vcount * 3);
  for (let t = 0; t < tris.length / 3; t++) {
    const ia = tris[t * 3] * 3;
    const ib = tris[t * 3 + 1] * 3;
    const ic = tris[t * 3 + 2] * 3;
    const e1x = verts[ib] - verts[ia];
    const e1y = verts[ib + 1] - verts[ia + 1];
    const e1z = verts[ib + 2] - verts[ia + 2];
    const e2x = verts[ic] - verts[ia];
    const e2y = verts[ic + 1] - verts[ia + 1];
    const e2z = verts[ic + 2] - verts[ia + 2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    n[ia] += nx; n[ia + 1] += ny; n[ia + 2] += nz;
    n[ib] += nx; n[ib + 1] += ny; n[ib + 2] += nz;
    n[ic] += nx; n[ic + 1] += ny; n[ic + 2] += nz;
  }
  for (let i = 0; i < vcount; i++) {
    const l = Math.hypot(n[i * 3], n[i * 3 + 1], n[i * 3 + 2]) || 1;
    n[i * 3] /= l;
    n[i * 3 + 1] /= l;
    n[i * 3 + 2] /= l;
  }
  return n;
}

/**
 * Midpoint subdivision to a triangle target. Triangles above an area threshold
 * are split, and the split is propagated across shared edges so the result has
 * no T-junctions (a T-junction would let rays leak out of the cave into the
 * BVH void, which shows up as bright speckles in the irradiance bake).
 *
 * Midpoints get one Newton step along the averaged vertex normal, which
 * restores fine rock detail at a fraction of a fine-grid SDF's cost.
 */
function subdivide(
  vertsIn: number[],
  trisIn: number[],
  featureIn: Int32Array,
  normalsIn: Float32Array,
  vcountIn: number,
  target: number,
  sdf: (x: number, y: number, z: number) => number,
): { verts: number[]; tris: number[]; triFeature: Int32Array; vcount: number } {
  let verts = vertsIn;
  let tris = trisIn;
  let triFeature = featureIn;
  let normals = normalsIn as Float32Array;
  let vcount = vcountIn;

  for (let pass = 0; pass < 3; pass++) {
    const nTri = tris.length / 3;
    if (nTri >= target * 0.92) break;
    // Split roughly a quarter of the triangles per pass; each split adds 3.
    const splitBudget = Math.max(1, Math.floor((target - nTri) / 3));
    const areas = new Float32Array(nTri);
    const order = new Uint32Array(nTri);
    for (let t = 0; t < nTri; t++) {
      const ia = tris[t * 3] * 3;
      const ib = tris[t * 3 + 1] * 3;
      const ic = tris[t * 3 + 2] * 3;
      const e1x = verts[ib] - verts[ia], e1y = verts[ib + 1] - verts[ia + 1], e1z = verts[ib + 2] - verts[ia + 2];
      const e2x = verts[ic] - verts[ia], e2y = verts[ic + 1] - verts[ia + 1], e2z = verts[ic + 2] - verts[ia + 2];
      areas[t] = Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x) * 0.5;
      order[t] = t;
    }
    order.sort((a, b) => areas[b] - areas[a]);
    const threshold = splitBudget < nTri ? areas[order[Math.min(nTri - 1, splitBudget)]] : 0;
    if (threshold <= 0) break;

    const edgeKey = (a: number, b: number) => (a < b ? a * 4_194_304 + b : b * 4_194_304 + a);
    const edgeSplit = new Set<number>();
    for (let t = 0; t < nTri; t++) {
      if (areas[t] <= threshold) continue;
      const a = tris[t * 3], b = tris[t * 3 + 1], c = tris[t * 3 + 2];
      edgeSplit.add(edgeKey(a, b));
      edgeSplit.add(edgeKey(b, c));
      edgeSplit.add(edgeKey(c, a));
    }

    const edgeMap = new Map<number, number>();
    const outVerts = verts.slice();
    let vc = vcount;
    const addEdgeVertex = (a: number, b: number): number => {
      const key = edgeKey(a, b);
      const got = edgeMap.get(key);
      if (got !== undefined) return got;
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      let x = (outVerts[lo * 3] + outVerts[hi * 3]) * 0.5;
      let y = (outVerts[lo * 3 + 1] + outVerts[hi * 3 + 1]) * 0.5;
      let z = (outVerts[lo * 3 + 2] + outVerts[hi * 3 + 2]) * 0.5;
      const nx = normals[lo * 3] + normals[hi * 3];
      const ny = normals[lo * 3 + 1] + normals[hi * 3 + 1];
      const nz = normals[lo * 3 + 2] + normals[hi * 3 + 2];
      const nl = Math.hypot(nx, ny, nz) || 1;
      const d = sdf(x, y, z);
      const step = clamp(-d, -0.35, 0.35);
      x += (nx / nl) * step;
      y += (ny / nl) * step;
      z += (nz / nl) * step;
      const vi = vc++;
      outVerts.push(x, y, z);
      edgeMap.set(key, vi);
      return vi;
    };

    const outTris: number[] = [];
    const outFeature: number[] = [];
    const emit = (a: number, b: number, c: number, f: number) => {
      outTris.push(a, b, c);
      outFeature.push(f);
    };
    for (let t = 0; t < nTri; t++) {
      const a = tris[t * 3];
      const b = tris[t * 3 + 1];
      const c = tris[t * 3 + 2];
      const f = triFeature[t];
      const sab = edgeSplit.has(edgeKey(a, b));
      const sbc = edgeSplit.has(edgeKey(b, c));
      const sca = edgeSplit.has(edgeKey(c, a));
      const n = (sab ? 1 : 0) + (sbc ? 1 : 0) + (sca ? 1 : 0);
      if (n === 0) {
        emit(a, b, c, f);
      } else if (n === 3) {
        const ab = addEdgeVertex(a, b);
        const bc = addEdgeVertex(b, c);
        const ca = addEdgeVertex(c, a);
        emit(a, ab, ca, f);
        emit(ab, b, bc, f);
        emit(ca, bc, c, f);
        emit(ab, bc, ca, f);
      } else if (n === 1) {
        // Split only the red edge.
        if (sab) {
          const ab = addEdgeVertex(a, b);
          emit(a, ab, c, f);
          emit(ab, b, c, f);
        } else if (sbc) {
          const bc = addEdgeVertex(b, c);
          emit(b, bc, a, f);
          emit(bc, c, a, f);
        } else {
          const ca = addEdgeVertex(c, a);
          emit(c, ca, b, f);
          emit(ca, a, b, f);
        }
      } else {
        // Two green edges: split the triangle into three without a T-junction.
        if (!sca) {
          const ab = addEdgeVertex(a, b);
          const bc = addEdgeVertex(b, c);
          emit(a, ab, bc, f);
          emit(a, bc, c, f);
          emit(ab, b, bc, f);
        } else if (!sab) {
          const bc = addEdgeVertex(b, c);
          const ca = addEdgeVertex(c, a);
          emit(b, bc, ca, f);
          emit(b, ca, a, f);
          emit(bc, c, ca, f);
        } else {
          const ca = addEdgeVertex(c, a);
          const ab = addEdgeVertex(a, b);
          emit(c, ca, ab, f);
          emit(c, ab, b, f);
          emit(ca, a, ab, f);
        }
      }
    }
    verts = outVerts;
    tris = outTris;
    triFeature = Int32Array.from(outFeature);
    vcount = vc;
    normals = computeNormals(verts, tris, vcount);
  }
  return { verts, tris, triFeature, vcount };
}

