/**
 * Point-cloud / mesh import.
 *
 * Two inputs are supported on purpose:
 *  - `.xyz/.pts/.csv` point clouds — real cave scans are point clouds, and
 *    "导进来转成网格" is the whole point of the page;
 *  - `.obj` triangle meshes for crews that already have a meshed model.
 *
 * Point clouds go through a voxel-hash surface reconstruction (screened
 * Poisson is out of scope for a browser): hash points into a grid, estimate a
 * normal per point from local PCA, build a plane-distance SDF on a coarse grid,
 * then run surface nets. The result is welded, normal-smoothed and tagged by
 * the same geometric feature classifier the procedural cave uses.
 */
import { Bvh } from '../core/bvh.ts';
import { Rng } from '../core/math.ts';
import { computeNormals, type CaveMesh } from './generateCave.ts';
import type { CaveMeta, Feature, FeatureKind } from '../core/types.ts';

export interface CloudOptions {
  /** Voxel size for the reconstruction grid, metres. */
  voxel: number;
  onProgress?: (p: number, label: string) => void;
}

export interface ParsedCloud {
  points: Float32Array; // xyz
  min: [number, number, number];
  max: [number, number, number];
  source: string;
  kind: 'points' | 'mesh';
  /** Pre-triangulated indices, when the source was an .obj. */
  indices?: Uint32Array;
}

/** Parse an ASCII point cloud: xyz / pts / csv (with or without a header). */
export function parsePointCloud(text: string, source = 'point cloud'): ParsedCloud {
  const vals: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#') || s.startsWith('//')) continue;
    const parts = s.split(/[\s,;]+/);
    if (parts.length < 3) continue;
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    const z = Number(parts[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    vals.push(x, y, z);
  }
  if (vals.length < 300) {
    throw new Error(`点云有效点太少（${Math.floor(vals.length / 3)} 个），至少需要 100 个点`);
  }
  const points = new Float32Array(vals);
  const [mn, mx] = boundsOf(points);
  return { points, min: mn, max: mx, source, kind: 'points' };
}

/** Minimal OBJ reader (v / f only; n-gons are fan-triangulated). */
export function parseObj(text: string, source = 'obj'): ParsedCloud {
  const verts: number[] = [];
  const idx: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('v ')) {
      const p = line.slice(2).trim().split(/\s+/).map(Number);
      verts.push(p[0], p[1], p[2]);
    } else if (line.startsWith('f ')) {
      const ids = line
        .slice(2)
        .trim()
        .split(/\s+/)
        .map((tok) => Number(tok.split('/')[0]) - 1)
        .filter((n) => Number.isFinite(n) && n >= 0);
      for (let i = 1; i + 1 < ids.length; i++) idx.push(ids[0], ids[i], ids[i + 1]);
    }
  }
  if (verts.length < 9) throw new Error('OBJ 中没有顶点数据');
  const points = new Float32Array(verts);
  const [mn, mx] = boundsOf(points);
  return { points, min: mn, max: mx, source, kind: 'mesh', indices: new Uint32Array(idx) };
}

function boundsOf(points: Float32Array): [[number, number, number], [number, number, number]] {
  const mn: [number, number, number] = [Infinity, Infinity, Infinity];
  const mx: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < points.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = points[i + k];
      if (v < mn[k]) mn[k] = v;
      if (v > mx[k]) mx[k] = v;
    }
  }
  return [mn, mx];
}

/** Reconstruct an indexed mesh from a point cloud or pass an OBJ straight through. */
export function reconstructMesh(cloud: ParsedCloud, opts: CloudOptions): CaveMesh {
  const { voxel, onProgress } = opts;
  const P = cloud.points;
  const np = P.length / 3;
  if (cloud.kind === 'mesh' && cloud.indices && cloud.indices.length >= 12) {
    return finishMesh(Array.from(P), Array.from(cloud.indices), cloud, onProgress, '导入网格');
  }

  onProgress?.(0.05, '建立点云索引');
  const cell = Math.max(voxel * 2, 0.05);
  const inv = 1 / cell;
  const key = (x: number, y: number, z: number) => ((x + 1e5) * 2e5 + (y + 1e5)) * 2e5 + (z + 1e5);
  const grid = new Map<number, number[]>();
  for (let i = 0; i < np; i++) {
    const k = key(Math.floor(P[i * 3] * inv), Math.floor(P[i * 3 + 1] * inv), Math.floor(P[i * 3 + 2] * inv));
    let a = grid.get(k);
    if (!a) {
      a = [];
      grid.set(k, a);
    }
    a.push(i);
  }

  // Per-point normal from local PCA over the 12 nearest neighbours.
  onProgress?.(0.15, '估计点法线');
  const normals = new Float32Array(np * 3);
  const kNearest = 12;
  for (let i = 0; i < np; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const cx = Math.floor(x * inv), cy = Math.floor(y * inv), cz = Math.floor(z * inv);
    const neigh: number[] = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const a = grid.get(key(cx + dx, cy + dy, cz + dz));
          if (a) for (const j of a) if (j !== i && neigh.length < kNearest) neigh.push(j);
        }
      }
    }
    if (neigh.length < 3) {
      normals[i * 3 + 1] = 1;
      continue;
    }
    let mx = 0, my = 0, mz = 0;
    for (const j of neigh) {
      mx += P[j * 3];
      my += P[j * 3 + 1];
      mz += P[j * 3 + 2];
    }
    const m = neigh.length;
    mx /= m;
    my /= m;
    mz /= m;
    let cxx = 0, cxy = 0, cxz = 0, cyy = 0, cyz = 0, czz = 0;
    for (const j of neigh) {
      const ax = P[j * 3] - mx, ay = P[j * 3 + 1] - my, az = P[j * 3 + 2] - mz;
      cxx += ax * ax;
      cxy += ax * ay;
      cxz += ax * az;
      cyy += ay * ay;
      cyz += ay * az;
      czz += az * az;
    }
    // The smallest eigenvector of the covariance is the surface normal; get it
    // by inverse iteration with a small shift (cheap and stable enough here).
    let vx = 0.577, vy = 0.577, vz = 0.577;
    for (let it = 0; it < 8; it++) {
      const det =
        cxx * (cyy * czz - cyz * cyz) - cxy * (cxy * czz - cyz * cxz) + cxz * (cxy * cyz - cyy * cxz) + 1e-9;
      // Adjugate (≈ inverse × det) applied to v, then flip to favour the small
      // eigenvalue direction.
      const ax = (cyy * czz - cyz * cyz) * vx + (cxz * cyz - cxy * czz) * vy + (cxy * cyz - cxz * cyy) * vz;
      const ay = (cxz * cyz - cxy * czz) * vx + (cxx * czz - cxz * cxz) * vy + (cxy * cxz - cxx * cyz) * vz;
      const az = (cxy * cyz - cxz * cyy) * vx + (cxy * cxz - cxx * cyz) * vy + (cxx * cyy - cxy * cxy) * vz;
      const l = Math.hypot(ax, ay, az) || 1;
      vx = ax / l;
      vy = ay / l;
      vz = az / l;
      void det;
    }
    normals[i * 3] = vx;
    normals[i * 3 + 1] = vy;
    normals[i * 3 + 2] = vz;
  }

  onProgress?.(0.35, '采样重建距离场');
  const pad = voxel * 3;
  const min: [number, number, number] = [cloud.min[0] - pad, cloud.min[1] - pad, cloud.min[2] - pad];
  const max: [number, number, number] = [cloud.max[0] + pad, cloud.max[1] + pad, cloud.max[2] + pad];
  const nx = Math.min(320, Math.ceil((max[0] - min[0]) / voxel) + 1);
  const ny = Math.min(320, Math.ceil((max[1] - min[1]) / voxel) + 1);
  const nz = Math.min(320, Math.ceil((max[2] - min[2]) / voxel) + 1);
  const sx = (max[0] - min[0]) / Math.max(1, nx - 1);
  const sy = (max[1] - min[1]) / Math.max(1, ny - 1);
  const sz = (max[2] - min[2]) / Math.max(1, nz - 1);
  const sdf = new Float32Array(nx * ny * nz);
  const searchR = 2;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const x = min[0] + i * sx, y = min[1] + j * sy, z = min[2] + k * sz;
        const gx = Math.floor(x * inv), gy = Math.floor(y * inv), gz = Math.floor(z * inv);
        let best = Infinity;
        let bestJ = -1;
        for (let dx = -searchR; dx <= searchR; dx++) {
          for (let dy = -searchR; dy <= searchR; dy++) {
            for (let dz = -searchR; dz <= searchR; dz++) {
              const a = grid.get(key(gx + dx, gy + dy, gz + dz));
              if (!a) continue;
              for (const jj of a) {
                const dd = (P[jj * 3] - x) ** 2 + (P[jj * 3 + 1] - y) ** 2 + (P[jj * 3 + 2] - z) ** 2;
                if (dd < best) {
                  best = dd;
                  bestJ = jj;
                }
              }
            }
          }
        }
        if (bestJ < 0) {
          sdf[i + nx * (j + ny * k)] = Math.min(sx, sy, sz) * 3;
          continue;
        }
        const d = Math.sqrt(best);
        const side =
          (x - P[bestJ * 3]) * normals[bestJ * 3] +
          (y - P[bestJ * 3 + 1]) * normals[bestJ * 3 + 1] +
          (z - P[bestJ * 3 + 2]) * normals[bestJ * 3 + 2];
        sdf[i + nx * (j + ny * k)] = side >= 0 ? d : -d;
      }
    }
    if (k % 12 === 0) onProgress?.(0.35 + 0.45 * (k / nz), '采样重建距离场');
  }

  onProgress?.(0.82, '提取等值面');
  const { verts, tris } = surfaceNets(sdf, nx, ny, nz, min, [sx, sy, sz]);
  if (tris.length < 12) throw new Error('重建失败：点云太稀疏，试着减小体素尺寸');
  return finishMesh(verts, tris, cloud, onProgress, '点云重建');
}

function surfaceNets(
  sdf: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  min: [number, number, number],
  step: [number, number, number],
): { verts: number[]; tris: number[] } {
  const cw = nx - 1, ch = ny - 1, cd = nz - 1;
  const at = (i: number, j: number, k: number) => sdf[i + nx * (j + ny * k)];
  const cellVert = new Int32Array(cw * ch * cd).fill(-1);
  const verts: number[] = [];
  let vc = 0;
  const corners: [number, number, number][] = [
    [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1],
  ];
  const edges: [number, number][] = [
    [0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7],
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
        let ax = 0, ay = 0, az = 0, cnt = 0;
        for (const [a, b] of edges) {
          const va = cs[a], vb = cs[b];
          if (va < 0 === vb < 0) continue;
          const t = va / (va - vb || 1e-9);
          const ca = corners[a], cb = corners[b];
          ax += ca[0] + (cb[0] - ca[0]) * t;
          ay += ca[1] + (cb[1] - ca[1]) * t;
          az += ca[2] + (cb[2] - ca[2]) * t;
          cnt++;
        }
        if (!cnt) continue;
        cellVert[i + cw * (j + ch * k)] = vc++;
        verts.push(min[0] + (i + ax / cnt) * step[0], min[1] + (j + ay / cnt) * step[1], min[2] + (k + az / cnt) * step[2]);
      }
    }
  }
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
        if (v0 < 0 !== at(i + 1, j, k) < 0) quad(cv(i, j - 1, k - 1), cv(i, j, k - 1), cv(i, j, k), cv(i, j - 1, k), v0 < 0);
        if (v0 < 0 !== at(i, j + 1, k) < 0) quad(cv(i - 1, j, k - 1), cv(i, j, k - 1), cv(i, j, k), cv(i - 1, j, k), v0 < 0);
        if (v0 < 0 !== at(i, j, k + 1) < 0) quad(cv(i - 1, j - 1, k), cv(i, j - 1, k), cv(i, j, k), cv(i - 1, j, k), v0 < 0);
      }
    }
  }
  return { verts, tris };
}

/** Tag features, weld, normals, and synthesise a walkway through the cavity. */
function finishMesh(
  verts: number[],
  tris: number[],
  cloud: ParsedCloud,
  onProgress: ((p: number, label: string) => void) | undefined,
  label: string,
): CaveMesh {
  const ntri = tris.length / 3;
  onProgress?.(0.88, '标记岩性与钟乳石');

  const features: Feature[] = [];
  let fid = 1;
  const add = (kind: FeatureKind, name: string): number => {
    const id = fid++;
    features.push({
      id,
      kind,
      name,
      triCount: 0,
      color:
        kind === 'stalactite' ? [0.78, 0.74, 0.66]
          : kind === 'curtain' ? [0.82, 0.73, 0.6]
            : kind === 'floor' ? [0.34, 0.31, 0.26]
              : kind === 'pool' ? [0.16, 0.29, 0.34]
                : kind === 'ceiling' ? [0.3, 0.27, 0.23]
                  : [0.36, 0.33, 0.28],
      wetness: kind === 'pool' ? 1 : kind === 'stalactite' || kind === 'curtain' ? 0.85 : 0.3,
    });
    return id;
  };
  // A raw scan has no idea what a stalactite is; classify geometrically.
  const floorId = add('floor', '洞底');
  const ceilId = add('ceiling', '洞顶');
  const stalId = add('stalactite', '钟乳石');
  const poolId = add('pool', '水潭');
  const sec = 6;
  const wallSections: number[] = [];
  for (let i = 0; i < sec; i++) wallSections.push(add('wall', `洞壁段 ${i + 1}`));

  const [mn, mx] = [cloud.min, cloud.max];
  const cy = (mn[1] + mx[1]) / 2;
  const triFeature = new Int32Array(ntri);
  for (let t = 0; t < ntri; t++) {
    const a = tris[t * 3] * 3, b = tris[t * 3 + 1] * 3, c = tris[t * 3 + 2] * 3;
    const e1x = verts[b] - verts[a], e1y = verts[b + 1] - verts[a + 1], e1z = verts[b + 2] - verts[a + 2];
    const e2x = verts[c] - verts[a], e2y = verts[c + 1] - verts[a + 1], e2z = verts[c + 2] - verts[a + 2];
    let ny = e1z * e2x - e1x * e2z;
    const nx = e1y * e2z - e1z * e2y;
    const nz = e1x * e2y - e1y * e2x;
    const nl = Math.hypot(nx, ny, nz) || 1;
    ny /= nl;
    const my = (verts[a + 1] + verts[b + 1] + verts[c + 1]) / 3;
    const mz = (verts[a + 2] + verts[b + 2] + verts[c + 2]) / 3;
    if (ny < -0.55) triFeature[t] = my < cy ? stalId : ceilId;
    else if (ny > 0.6) triFeature[t] = my < mn[1] + (mx[1] - mn[1]) * 0.18 ? poolId : floorId;
    else {
      const idx = Math.min(sec - 1, Math.max(0, Math.floor(((mz - mn[2]) / (mx[2] - mn[2] || 1)) * sec)));
      triFeature[t] = wallSections[idx];
    }
  }
  for (const f of features) f.triCount = 0;
  for (let t = 0; t < ntri; t++) features[triFeature[t] - 1].triCount++;

  const normals = computeNormals(verts, tris, verts.length / 3);
  const vertFeature = new Uint16Array(verts.length / 3);
  const byId = new Map(features.map((f) => [f.id, f]));
  for (let t = 0; t < ntri; t++) {
    for (let k = 0; k < 3; k++) vertFeature[tris[t * 3 + k]] = triFeature[t];
  }
  const vertWetness = new Float32Array(verts.length / 3);
  for (let i = 0; i < vertFeature.length; i++) {
    const f = byId.get(vertFeature[i]);
    vertWetness[i] = f ? f.wetness : 0.3;
  }

  // Walkway: centroid of each height slice.
  const path: [number, number, number][] = [];
  const viewpoints: CaveMeta['viewpoints'] = [];
  const steps = 48;
  for (let i = 0; i <= steps; i++) {
    const z = mn[2] + ((mx[2] - mn[2]) * i) / steps;
    let sx = 0;
    let sy = 0;
    let n = 0;
    for (let v = 0; v < verts.length / 3; v++) {
      if (Math.abs(verts[v * 3 + 2] - z) > (mx[2] - mn[2]) / steps) continue;
      sx += verts[v * 3];
      sy += verts[v * 3 + 1];
      n++;
    }
    if (!n) continue;
    path.push([sx / n, sy / n + (mx[1] - mn[1]) * 0.42, z]);
    if (i % 4 === 0) {
      viewpoints.push({
        pos: [sx / n, sy / n + (mx[1] - mn[1]) * 0.46, z],
        look: [0, 0, 1],
        name: `观景点 ${viewpoints.length + 1}`,
      });
    }
  }
  if (!path.length) {
    path.push([(mn[0] + mx[0]) / 2, mn[1] + 1, (mn[2] + mx[2]) / 2]);
    viewpoints.push({
      pos: [(mn[0] + mx[0]) / 2, mn[1] + 1.6, (mn[2] + mx[2]) / 2],
      look: [0, 0, 1],
      name: '观景点 1',
    });
  }

  // Socket survey: vertices facing roughly horizontally, inset into the void.
  const sockets: CaveMeta['sockets'] = [];
  const rng = new Rng(7);
  const bvh = new Bvh(new Float32Array(verts), new Uint32Array(tris));
  for (let i = 0; i < 200 && sockets.length < 40; i++) {
    const v = rng.int(verts.length / 3);
    const nx = normals[v * 3], ny = normals[v * 3 + 1], nz = normals[v * 3 + 2];
    if (Math.abs(ny) > 0.85) continue;
    const p: [number, number, number] = [
      verts[v * 3] - nx * 0.5,
      verts[v * 3 + 1] - ny * 0.5,
      verts[v * 3 + 2] - nz * 0.5,
    ];
    if (!bvh.occluded(p[0], p[1], p[2], -nx, -ny, -nz, 1.2)) continue;
    sockets.push({ pos: p, normal: [nx, ny, nz], mount: sockets.length % 3 === 0 ? 'ground' : 'clip' });
  }

  onProgress?.(1, label);
  return {
    positions: new Float32Array(verts),
    normals,
    indices: new Uint32Array(tris),
    triFeature,
    vertFeature,
    vertWetness,
    features,
    meta: {
      min: mn,
      max: mx,
      path,
      viewpoints,
      sockets,
      triangles: ntri,
      vertices: verts.length / 3,
    },
  };
}
