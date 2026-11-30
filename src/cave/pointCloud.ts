// 点云 → 网格：支持 XYZ/PLY 文本点云导入，体素标量场 + Marching Cubes 重建
// 景区扫描点云通常只覆盖洞壁表面，这里用“点占体素 + 距离膨胀”构造隐式面
import type { MeshData, Vec3 } from "../core/types";
import { Rng } from "../core/rng";
import { v3 } from "../core/vecmath";

export interface PointCloud {
  points: Vec3[];
  /** 可选强度/颜色，预留 */
  intensity?: number[];
  bounds: { min: Vec3; max: Vec3 };
}

/** 解析简单文本点云：每行 "x y z"（.xyz）或 PLY ascii 的 vertex 段 */
export function parsePointCloud(text: string, fileName: string): PointCloud {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let startIdx = 0;
  if (fileName.toLowerCase().endsWith(".ply")) {
    const headerEnd = lines.findIndex((l) => l.trim() === "end_header");
    if (headerEnd < 0) throw new Error("PLY 缺少 end_header");
    startIdx = headerEnd + 1;
  }
  const points: Vec3[] = [];
  for (let i = startIdx; i < lines.length; i++) {
    const parts = lines[i].trim().split(/[\s,]+/).map(Number);
    if (parts.length < 3 || parts.some(Number.isNaN)) continue;
    points.push(v3(parts[0], parts[1], parts[2]));
  }
  if (points.length < 50) throw new Error("有效点不足 50 个，无法重建网格");
  const bounds = boundsOf(points);
  return { points, bounds };
}

function boundsOf(points: Vec3[]): { min: Vec3; max: Vec3 } {
  const min = v3(Infinity, Infinity, Infinity);
  const max = v3(-Infinity, -Infinity, -Infinity);
  for (const p of points) {
    min.x = Math.min(min.x, p.x);
    min.y = Math.min(min.y, p.y);
    min.z = Math.min(min.z, p.z);
    max.x = Math.max(max.x, p.x);
    max.y = Math.max(max.y, p.y);
    max.z = Math.max(max.z, p.z);
  }
  return { min, max };
}

// ---- Marching Cubes 查找表（标准 256 项边表 + 三角表）----
import { EDGE_TABLE, TRI_TABLE } from "./mcTables";

const EDGE_CONNECT: [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 0],
  [4, 5], [5, 6], [6, 7], [7, 4],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

export interface ReconstructOptions {
  /** 体素网格每轴最大分辨率 */
  resolution?: number;
  /** 表面外扩体素数（洞壁厚度感） */
  padding?: number;
  onProgress?: (done: number, total: number) => void;
}

/** 点云重建为封闭网格 */
export function reconstructMesh(pc: PointCloud, opts: ReconstructOptions = {}): MeshData {
  const res = opts.resolution ?? 96;
  const padding = opts.padding ?? 2;
  const { min, max } = pc.bounds;
  const extent = v3(max.x - min.x, max.y - min.y, max.z - min.z);
  const cell = Math.max(extent.x, extent.y, extent.z) / res;
  const nx = Math.ceil(extent.x / cell) + padding * 2 + 1;
  const ny = Math.ceil(extent.y / cell) + padding * 2 + 1;
  const nz = Math.ceil(extent.z / cell) + padding * 2 + 1;

  // 标量场：点占格记为 -1（实体），其余 0，再做距离膨胀
  const field = new Float32Array(nx * ny * nz);
  const idx = (x: number, y: number, z: number) => x + y * nx + z * nx * ny;
  for (const p of pc.points) {
    const gx = Math.round((p.x - min.x) / cell) + padding;
    const gy = Math.round((p.y - min.y) / cell) + padding;
    const gz = Math.round((p.z - min.z) / cell) + padding;
    if (gx >= 0 && gx < nx && gy >= 0 && gy < ny && gz >= 0 && gz < nz) field[idx(gx, gy, gz)] = -1;
  }

  // 3 轮切比雪夫膨胀，让孤立点连成面
  for (let pass = 0; pass < 3; pass++) {
    const snapshot = Float32Array.from(field);
    for (let z = 1; z < nz - 1; z++)
      for (let y = 1; y < ny - 1; y++)
        for (let x = 1; x < nx - 1; x++) {
          if (snapshot[idx(x, y, z)] === 0) {
            let solid = false;
            outer: for (let dz = -1; dz <= 1; dz++)
              for (let dy = -1; dy <= 1; dy++)
                for (let dx = -1; dx <= 1; dx++) {
                  if (snapshot[idx(x + dx, y + dy, z + dz)] === -1) {
                    solid = true;
                    break outer;
                  }
                }
            if (solid) field[idx(x, y, z)] = -0.5;
          }
        }
    opts.onProgress?.(pass + 1, 6);
  }

  // Marching Cubes
  const positions: number[] = [];
  const indices: number[] = [];
  const normals: number[] = [];
  const tags: string[] = [];
  const cornerCache = new Map<string, number>();

  const cornerPos = (cx: number, cy: number, cz: number, corner: number): Vec3 => {
    const bits = [
      [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
      [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1],
    ][corner];
    return v3(
      min.x + (cx + bits[0] - padding) * cell,
      min.y + (cy + bits[1] - padding) * cell,
      min.z + (cz + bits[2] - padding) * cell
    );
  };

  let cells = 0;
  const totalCells = (nx - 1) * (ny - 1) * (nz - 1);
  for (let z = 0; z < nz - 1; z++) {
    for (let y = 0; y < ny - 1; y++) {
      for (let x = 0; x < nx - 1; x++) {
        const vals = Array.from({ length: 8 }, (_, c) => {
          const bits = [
            [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
            [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1],
          ][c];
          return field[idx(x + bits[0], y + bits[1], z + bits[2])];
        });
        let cubeIndex = 0;
        for (let c = 0; c < 8; c++) if (vals[c] < 0) cubeIndex |= 1 << c;
        const edges = EDGE_TABLE[cubeIndex];
        if (edges === 0) continue;

        const edgeVertex = (edge: number): number => {
          const key = `${x}:${y}:${z}:${edge}`;
          const cached = cornerCache.get(key);
          if (cached !== undefined) return cached;
          const [a, b] = EDGE_CONNECT[edge];
          const pa = cornerPos(x, y, z, a);
          const pb = cornerPos(x, y, z, b);
          const va = vals[a],
            vb = vals[b];
          const t = va === vb ? 0.5 : (-va) / (vb - va);
          const vi = positions.length / 3;
          positions.push(pa.x + (pb.x - pa.x) * t, pa.y + (pb.y - pa.y) * t, pa.z + (pb.z - pa.z) * t);
          normals.push(0, 0, 0);
          tags.push("");
          cornerCache.set(key, vi);
          return vi;
        };

        const tri = TRI_TABLE[cubeIndex];
        for (let e = 0; tri[e] !== -1; e += 3) {
          indices.push(edgeVertex(tri[e]), edgeVertex(tri[e + 1]), edgeVertex(tri[e + 2]));
        }
        cells++;
        if (cells % 20000 === 0) opts.onProgress?.(3 + Math.floor((cells / totalCells) * 3), 6);
      }
    }
  }

  // 法线由三角面平均计算
  computeVertexNormals(positions, indices, normals);
  return {
    positions: new Float32Array(positions),
    indices: new Uint32Array(indices),
    normals: new Float32Array(normals),
    featureTags: tags,
  };
}

export function computeVertexNormals(positions: number[], indices: number[], out: number[]): void {
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3,
      ib = indices[i + 1] * 3,
      ic = indices[i + 2] * 3;
    const ax = positions[ia],
      ay = positions[ia + 1],
      az = positions[ia + 2];
    const ux = positions[ib] - ax,
      uy = positions[ib + 1] - ay,
      uz = positions[ib + 2] - az;
    const vx = positions[ic] - ax,
      vy = positions[ic + 1] - ay,
      vz = positions[ic + 2] - az;
    const nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx;
    for (const vi of [ia, ib, ic]) {
      out[vi] += nx;
      out[vi + 1] += ny;
      out[vi + 2] += nz;
    }
  }
  for (let i = 0; i < out.length; i += 3) {
    const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
    out[i] /= l;
    out[i + 1] /= l;
    out[i + 2] /= l;
  }
}

/** 生成一份演示用随机点云（在没有真实扫描文件时测试导入链路） */
export function demoPointCloud(seed = 7, count = 40000): PointCloud {
  const rng = new Rng(seed);
  const points: Vec3[] = [];
  for (let i = 0; i < count; i++) {
    const t = rng.next();
    const x = (t - 0.5) * 120;
    const r = 4 + Math.sin(t * Math.PI * 4) * 1.5 + rng.range(-0.4, 0.4);
    const a = rng.next() * Math.PI * 2;
    points.push(v3(x, Math.cos(a) * r * 0.8, Math.sin(a) * r + Math.sin(t * 9) * 3));
  }
  return { points, bounds: boundsOf(points) };
}
