import type { Vec3 } from "./types";

export const v3 = (x = 0, y = 0, z = 0): Vec3 => ({ x, y, z });
export const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
export const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
export const scale = (a: Vec3, s: number): Vec3 => ({ x: a.x * s, y: a.y * s, z: a.z * s });
export const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;
export const cross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
export const len = (a: Vec3): number => Math.hypot(a.x, a.y, a.z);
export const dist = (a: Vec3, b: Vec3): number => len(sub(a, b));
export const norm = (a: Vec3): Vec3 => {
  const l = len(a) || 1;
  return { x: a.x / l, y: a.y / l, z: a.z / l };
};
export const lerp = (a: Vec3, b: Vec3, t: number): Vec3 => ({
  x: a.x + (b.x - a.x) * t,
  y: a.y + (b.y - a.y) * t,
  z: a.z + (b.z - a.z) * t,
});
export const clone = (a: Vec3): Vec3 => ({ ...a });
export const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
export const deg2rad = (d: number): number => (d * Math.PI) / 180;
export const rad2deg = (r: number): number => (r * 180) / Math.PI;

/** 角度差（度），0-180 */
export function angleBetween(a: Vec3, b: Vec3): number {
  const c = clamp(dot(norm(a), norm(b)), -1, 1);
  return rad2deg(Math.acos(c));
}

/** 绕 Y 旋转单位向量 */
export function rotateY(a: Vec3, rad: number): Vec3 {
  const c = Math.cos(rad),
    s = Math.sin(rad);
  return { x: a.x * c + a.z * s, y: a.y, z: -a.x * s + a.z * c };
}

export function averageVec(points: Vec3[]): Vec3 {
  const s = points.reduce((acc, p) => add(acc, p), v3());
  return scale(s, 1 / Math.max(1, points.length));
}

/** 折线上按弧长等距取点 */
export function samplePolyline(points: Vec3[], spacing: number): Vec3[] {
  if (points.length < 2) return points.map(clone);
  const out: Vec3[] = [clone(points[0])];
  let carry = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i],
      b = points[i + 1];
    const seg = dist(a, b);
    let d = spacing - carry;
    while (d <= seg) {
      out.push(lerp(a, b, d / seg));
      d += spacing;
    }
    carry = seg - (d - spacing);
  }
  return out;
}

let idCounter = 0;
export function uid(prefix = "id"): string {
  idCounter++;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}${Math.floor(
    Math.random() * 1e6
  ).toString(36)}`;
}
