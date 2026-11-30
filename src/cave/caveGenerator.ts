// 程序化测试洞穴：一条弯曲管状通道，包含两段大厅、两段窄道，
// 洞壁挂钟乳石/石笋，侧壁挂石幔；输出带特征标注的网格 + 游步道 + 表面采样片
import type { CaveFeature, MeshData, SurfacePatch, Vec3 } from "../core/types";
import { Rng, ValueNoise1D } from "../core/rng";
import { add, cross, dist, norm, scale, sub, uid, v3 } from "../core/vecmath";

export interface GeneratedCave {
  mesh: MeshData;
  features: CaveFeature[];
  walkway: Vec3[];
  patches: SurfacePatch[];
  bounds: { min: Vec3; max: Vec3 };
  /** 沿洞壁的候选灯位（30-40 个） */
  lampAnchors: LampAnchor[];
}

export interface LampAnchor {
  position: Vec3;
  /** 建议照射方向（指向洞内/游步道） */
  direction: Vec3;
  mount: "wall" | "ceiling" | "ground";
  s: number;
}

interface HallZone {
  s0: number;
  s1: number;
  kind: "hall" | "narrow";
}

// 网格规模（目标 30 万面量级：rings*segments*2 + 特征体）
const RINGS = 560;
const SEGMENTS = 260;
const LENGTH = 260; // 米

export function generateCave(seed = 20260001): GeneratedCave {
  const rng = new Rng(seed);
  const noise = new ValueNoise1D(new Rng(seed + 1), 128);
  const noise2 = new ValueNoise1D(new Rng(seed + 2), 96);

  // ---- 1. 中心线（XZ 平面弯曲）----
  const centerline: Vec3[] = [];
  for (let i = 0; i <= RINGS; i++) {
    const s = i / RINGS;
    const x = (s - 0.5) * LENGTH;
    const z = Math.sin(s * Math.PI * 3.2) * 14 + Math.sin(s * Math.PI * 7.1) * 5;
    const y = Math.sin(s * Math.PI * 2.3) * 1.2 + noise.fbm(s * 6, 3) * 1.6;
    centerline.push(v3(x, y, z));
  }

  // ---- 2. 大厅 / 窄道分区 ----
  const zones: HallZone[] = [
    { s0: 0.0, s1: 0.12, kind: "narrow" },
    { s0: 0.12, s1: 0.34, kind: "hall" },
    { s0: 0.34, s1: 0.5, kind: "narrow" },
    { s0: 0.5, s1: 0.72, kind: "hall" },
    { s0: 0.72, s1: 0.86, kind: "narrow" },
    { s0: 0.86, s1: 1.0, kind: "hall" },
  ];
  const zoneAt = (s: number): HallZone => zones.find((z) => s >= z.s0 && s <= z.s1) ?? zones[0];

  // ---- 3. 每个环的截面帧（切线/法向/副法向）与半径 ----
  const frames: { center: Vec3; tangent: Vec3; side: Vec3; up: Vec3; rx: number; ry: number }[] = [];
  for (let i = 0; i <= RINGS; i++) {
    const s = i / RINGS;
    const c = centerline[i];
    const t = norm(sub(centerline[Math.min(RINGS, i + 1)], centerline[Math.max(0, i - 1)]));
    const up0 = v3(0, 1, 0);
    const side = norm(cross(up0, t));
    const up = norm(cross(t, side));
    const zone = zoneAt(s);
    const base = zone.kind === "hall" ? 7.2 : zone.kind === "narrow" ? 3.4 : 5;
    const envelope = Math.sin(Math.PI * s) * 0.6 + 0.8; // 两端略收
    const wobble = 0.85 + noise.fbm(s * 12, 4) * 0.35;
    const rx = base * envelope * wobble;
    const ry = base * 0.72 * envelope * (0.9 + noise2.fbm(s * 10, 3) * 0.25);
    frames.push({ center: c, tangent: t, side, up, rx, ry });
  }

  // ---- 4. 主体管壁网格 ----
  const positions: number[] = [];
  const normals: number[] = [];
  const featureTags: string[] = [];
  const indices: number[] = [];
  const ringVertex = (i: number, j: number) => i * SEGMENTS + (j % SEGMENTS);

  // 局部凹凸（钟乳石根部等），key=`ring:seg`
  const dents = new Map<string, { dir: Vec3; depth: number; spread: number }>();

  const features: CaveFeature[] = [];
  const featureRegions: { id: string; ring0: number; ring1: number; seg0: number; seg1: number }[] = [];

  // 先确定特征位置，再在管壁上压凹
  const featureCount = { stalactite: 16, stalagmite: 12, curtain: 6 };
  let fIdx = 0;
  const placeFeature = (type: CaveFeature["type"]) => {
    const ring = rng.int(12, RINGS - 12);
    const s = ring / RINGS;
    const fr = frames[ring];
    let seg: number, dir: Vec3, name: string;
    if (type === "stalactite") {
      seg = SEGMENTS / 2 + rng.int(-6, 6); // 顶部
      dir = scale(fr.up, -1);
      name = `钟乳石 ${++fIdx}`;
    } else if (type === "stalagmite") {
      seg = rng.int(SEGMENTS / 2 - 10, SEGMENTS / 2 + 10); // 底部偏中
      dir = fr.up;
      name = `石笋 ${++fIdx}`;
    } else {
      seg = rng.int(2, SEGMENTS - 2); // 侧壁
      const a = (seg / SEGMENTS) * Math.PI * 2;
      dir = norm(add(scale(fr.side, Math.cos(a)), scale(fr.up, Math.sin(a))));
      name = `石幔 ${++fIdx}`;
    }
    const id = uid("feat");
    const radius = type === "curtain" ? rng.range(2.2, 3.4) : rng.range(1.2, 2.2);
    features.push({
      id,
      type,
      name,
      center: add(fr.center, add(scale(fr.side, Math.cos((seg / SEGMENTS) * Math.PI * 2) * fr.rx), scale(fr.up, Math.sin((seg / SEGMENTS) * Math.PI * 2) * fr.ry))),
      radius,
      note: zoneAt(s).kind === "hall" ? "位于大厅" : "位于窄道",
    });
    const ringSpan = Math.max(2, Math.round((radius / LENGTH) * RINGS * 1.6));
    featureRegions.push({
      id,
      ring0: ring - ringSpan,
      ring1: ring + ringSpan,
      seg0: seg - 6,
      seg1: seg + 6,
    });
    dents.set(`${ring}:${seg}`, { dir, depth: rng.range(0.4, 1.1), spread: 5 });
    return { ring, seg, dir, id, s };
  };

  const placed: { type: CaveFeature["type"]; ring: number; seg: number; dir: Vec3; id: string }[] = [];
  (["stalactite", "stalagmite", "curtain"] as const).forEach((type) => {
    for (let k = 0; k < featureCount[type]; k++) placed.push({ type, ...placeFeature(type) });
  });

  const tagAt = (ring: number, seg: number): string => {
    for (const r of featureRegions) {
      if (ring >= r.ring0 && ring <= r.ring1 && seg >= r.seg0 && seg <= r.seg1) return r.id;
    }
    return "";
  };

  for (let i = 0; i <= RINGS; i++) {
    const fr = frames[i];
    for (let j = 0; j < SEGMENTS; j++) {
      const a = (j / SEGMENTS) * Math.PI * 2;
      const ca = Math.cos(a),
        sa = Math.sin(a);
      let radial = norm(add(scale(fr.side, ca), scale(fr.up, sa)));
      // 高频不规则噪声
      const n =
        (noise.fbm(i * 0.11 + j * 0.37, 4) - 0.5) * 0.9 +
        (noise2.fbm(i * 0.23 - j * 0.19, 3) - 0.5) * 0.5;
      let rx = fr.rx * (1 + n * 0.12);
      let ry = fr.ry * (1 + n * 0.14);

      // 局部压凹
      for (const [key, dent] of dents) {
        const [dr, ds] = key.split(":").map(Number);
        const dRing = i - dr;
        let dSeg = Math.abs(j - ds);
        dSeg = Math.min(dSeg, SEGMENTS - dSeg);
        const d2 = dRing * dRing + dSeg * dSeg;
        const fall = Math.exp(-d2 / (2 * dent.spread * dent.spread));
        if (fall > 0.02) {
          const shrink = 1 - dent.depth * fall * 0.12;
          rx *= shrink;
          ry *= shrink;
          radial = norm(add(radial, scale(dent.dir, -fall * 0.25)));
        }
      }

      const pos = add(fr.center, add(scale(fr.side, ca * rx), scale(fr.up, sa * ry)));
      positions.push(pos.x, pos.y, pos.z);
      normals.push(radial.x, radial.y, radial.z);
      featureTags.push(tagAt(i, j));
    }
  }

  for (let i = 0; i < RINGS; i++) {
    for (let j = 0; j < SEGMENTS; j++) {
      const a = ringVertex(i, j);
      const b = ringVertex(i, j + 1);
      const c = ringVertex(i + 1, j);
      const d = ringVertex(i + 1, j + 1);
      indices.push(a, c, b, b, c, d);
    }
  }

  // ---- 5. 钟乳石/石笋锥体、石幔波纹片 ----
  for (const f of placed) {
    const fr = frames[f.ring];
    const a = (f.seg / SEGMENTS) * Math.PI * 2;
    const wallPos = add(
      fr.center,
      add(scale(fr.side, Math.cos(a) * fr.rx), scale(fr.up, Math.sin(a) * fr.ry))
    );
    const inward = scale(f.dir, -1); // 指向洞内
    const feature = features.find((x) => x.id === f.id)!;
    if (f.type === "curtain") {
      appendCurtain(positions, normals, featureTags, indices, feature.id, wallPos, inward, fr, rng);
    } else {
      const length = rng.range(1.2, 3.2);
      const width = rng.range(0.25, 0.7);
      appendCone(positions, normals, featureTags, indices, feature.id, wallPos, inward, length, width, rng);
      feature.center = lerp3(wallPos, add(wallPos, scale(inward, length)), 0.5);
    }
  }

  // ---- 6. 封口 ----
  capEnd(frames[0], true, positions, normals, featureTags, indices, ringVertex);
  capEnd(frames[RINGS], false, positions, normals, featureTags, indices, ringVertex);

  // ---- 7. 游步道（贴地面的中心线）----
  const walkway: Vec3[] = [];
  for (let i = 0; i <= RINGS; i += 4) {
    const fr = frames[i];
    walkway.push(add(fr.center, scale(fr.up, -fr.ry * 0.82)));
  }

  // ---- 8. 表面采样片（沿管壁稀疏取点，约 700 片）----
  const patches = samplePatches(frames, positions, featureTags);

  // ---- 9. 灯位锚点 ----
  const lampAnchors = buildAnchors(frames);

  const bounds = computeBounds(positions);

  return {
    mesh: {
      positions: new Float32Array(positions),
      indices: new Uint32Array(indices),
      normals: new Float32Array(normals),
      featureTags,
    },
    features,
    walkway,
    patches,
    bounds,
    lampAnchors,
  };
}

function appendCone(
  positions: number[],
  normals: number[],
  tags: string[],
  indices: number[],
  tag: string,
  base: Vec3,
  dir: Vec3,
  length: number,
  width: number,
  rng: Rng
): void {
  const slices = 14;
  const ref = Math.abs(dir.y) > 0.9 ? v3(1, 0, 0) : v3(0, 1, 0);
  const u = norm(cross(dir, ref));
  const v = norm(cross(u, dir));
  const start = positions.length / 3;
  // 根部环 + 尖端 + 中段环（做出不规则感）
  const rings = 3;
  for (let r = 0; r <= rings; r++) {
    const t = r / rings;
    const center = add(base, scale(dir, length * t));
    const rad = width * (1 - t) * (1 + (rng.range(-0.15, 0.15) || 0));
    for (let j = 0; j < slices; j++) {
      const a = (j / slices) * Math.PI * 2;
      const p = add(center, add(scale(u, Math.cos(a) * rad), scale(v, Math.sin(a) * rad)));
      positions.push(p.x, p.y, p.z);
      const n = norm(add(scale(dir, -0.4), add(scale(u, Math.cos(a)), scale(v, Math.sin(a)))));
      normals.push(n.x, n.y, n.z);
      tags.push(tag);
    }
  }
  const tip = positions.length / 3;
  const tipPos = add(base, scale(dir, length));
  positions.push(tipPos.x, tipPos.y, tipPos.z);
  normals.push(dir.x, dir.y, dir.z);
  tags.push(tag);

  for (let r = 0; r < rings; r++) {
    for (let j = 0; j < slices; j++) {
      const a = start + r * slices + j;
      const b = start + r * slices + ((j + 1) % slices);
      const c = start + (r + 1) * slices + j;
      const d = start + (r + 1) * slices + ((j + 1) % slices);
      indices.push(a, b, c, b, d, c);
    }
  }
  const lastRing = start + rings * slices;
  for (let j = 0; j < slices; j++) {
    indices.push(lastRing + j, lastRing + ((j + 1) % slices), tip);
  }
}

function appendCurtain(
  positions: number[],
  normals: number[],
  tags: string[],
  indices: number[],
  tag: string,
  wallPos: Vec3,
  inward: Vec3,
  frame: { tangent: Vec3; up: Vec3; side: Vec3 },
  rng: Rng
): void {
  const cols = 14,
    rows = 10;
  const width = rng.range(2.4, 4);
  const drop = rng.range(2.2, 4.2);
  const u = frame.tangent;
  const start = positions.length / 3;
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const cu = (c / cols - 0.5) * width;
      const cv = (r / rows) * drop;
      const wave = Math.sin(c * 1.3 + r * 0.7) * 0.22 * (r / rows);
      const p = add(add(wallPos, add(scale(u, cu), scale(frame.up, -cv))), scale(inward, wave + 0.15));
      positions.push(p.x, p.y, p.z);
      const n = norm(add(inward, scale(frame.up, -0.2)));
      normals.push(n.x, n.y, n.z);
      tags.push(tag);
    }
  }
  const idx = (r: number, c: number) => start + r * (cols + 1) + c;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      indices.push(idx(r, c), idx(r + 1, c), idx(r, c + 1));
      indices.push(idx(r, c + 1), idx(r + 1, c), idx(r + 1, c + 1));
    }
  }
}

function capEnd(
  fr: { center: Vec3; tangent: Vec3; side: Vec3; up: Vec3; rx: number; ry: number },
  front: boolean,
  positions: number[],
  normals: number[],
  tags: string[],
  indices: number[],
  ringVertex: (i: number, j: number) => number
): void {
  const centerIdx = positions.length / 3;
  positions.push(fr.center.x, fr.center.y, fr.center.z);
  const n = scale(fr.tangent, front ? -1 : 1);
  normals.push(n.x, n.y, n.z);
  tags.push("");
  const ring = front ? 0 : RINGS;
  for (let j = 0; j < SEGMENTS; j++) {
    const a = ringVertex(ring, j);
    const b = ringVertex(ring, j + 1);
    if (front) indices.push(centerIdx, b, a);
    else indices.push(centerIdx, a, b);
  }
}

function samplePatches(
  frames: { center: Vec3; tangent: Vec3; up: Vec3; side: Vec3; rx: number; ry: number }[],
  positions: number[],
  tags: string[]
): SurfacePatch[] {
  const patches: SurfacePatch[] = [];
  const ringStep = 8;
  const segStep = 14;
  let id = 0;
  for (let i = 6; i < frames.length - 6; i += ringStep) {
    for (let j = 0; j < SEGMENTS; j += segStep) {
      const vi = (i * SEGMENTS + j) * 3;
      const center = v3(positions[vi], positions[vi + 1], positions[vi + 2]);
      // 用法线缓冲（管壁阶段写入的径向法线）
      const fr = frames[i];
      const a = (j / SEGMENTS) * Math.PI * 2;
      const nn = norm(add(scale(fr.side, Math.cos(a)), scale(fr.up, Math.sin(a))));
      const area = ((2 * Math.PI * fr.rx) / SEGMENTS) * segStep * (LENGTH / RINGS) * ringStep * 0.9;
      patches.push({ id: id++, center, normal: nn, area, featureId: tags[i * SEGMENTS + j] || undefined });
    }
  }
  return patches;
}

function buildAnchors(
  frames: { center: Vec3; tangent: Vec3; up: Vec3; side: Vec3; rx: number; ry: number }[]
): LampAnchor[] {
  const anchors: LampAnchor[] = [];
  const step = Math.floor(RINGS / 36);
  for (let i = step; i < RINGS - step; i += step) {
    const fr = frames[i];
    // 交替：洞壁左右、顶部、地面
    const mode = anchors.length % 4;
    if (mode === 0 || mode === 1) {
      const sign = mode === 0 ? 1 : -1;
      const pos = add(fr.center, scale(fr.side, sign * fr.rx * 0.92));
      anchors.push({ position: pos, direction: norm(scale(fr.side, -sign)), mount: "wall", s: i / RINGS });
    } else if (mode === 2) {
      const pos = add(fr.center, scale(fr.up, fr.ry * 0.9));
      anchors.push({ position: pos, direction: scale(fr.up, -1), mount: "ceiling", s: i / RINGS });
    } else {
      const pos = add(fr.center, scale(fr.up, -fr.ry * 0.86));
      anchors.push({ position: pos, direction: scale(fr.up, 1), mount: "ground", s: i / RINGS });
    }
  }
  return anchors;
}

function computeBounds(positions: number[]): { min: Vec3; max: Vec3 } {
  const min = v3(Infinity, Infinity, Infinity);
  const max = v3(-Infinity, -Infinity, -Infinity);
  for (let i = 0; i < positions.length; i += 3) {
    min.x = Math.min(min.x, positions[i]);
    min.y = Math.min(min.y, positions[i + 1]);
    min.z = Math.min(min.z, positions[i + 2]);
    max.x = Math.max(max.x, positions[i]);
    max.y = Math.max(max.y, positions[i + 1]);
    max.z = Math.max(max.z, positions[i + 2]);
  }
  return { min, max };
}

function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return add(a, scale(sub(b, a), t));
}

export function triangleCountOf(mesh: MeshData): number {
  return mesh.indices.length / 3;
}

export function nearestWalkwayPoint(walkway: Vec3[], p: Vec3): { point: Vec3; index: number; distance: number } {
  let best = 0,
    bd = Infinity;
  walkway.forEach((w, i) => {
    const d = dist(w, p);
    if (d < bd) {
      bd = d;
      best = i;
    }
  });
  return { point: walkway[best], index: best, distance: bd };
}
