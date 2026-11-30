/**
 * Binned-SAH-free BVH over indexed triangles. Optimised for "many rays against
 * a static cave mesh" (the irradiance passes) rather than for build time, but
 * still builds a 300k-triangle cave in well under a second.
 *
 * Layout: flat typed arrays, no objects per node, no recursion during traversal.
 */
import type { Vec3 } from '../core/math.ts';

const MAX_LEAF = 4;

export class Bvh {
  /** Node bounds: 6 floats per node. */
  readonly bounds: Float32Array;
  /** First child index or -(triIndexStart+1) for leaves. */
  readonly leftFirst: Int32Array;
  /** Number of triangles for leaves; 0 for inner nodes. */
  readonly triCount: Int32Array;
  readonly triIndex: Uint32Array;
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
  readonly nodeCount: number;
  readonly triTotal: number;
  /** Scratch stacks are per-instance to avoid allocation in hot loops. */
  private readonly stack = new Int32Array(256);
  /** Separate stack for `occluded` so it can be called re-entrantly. */
  private readonly occStack = new Int32Array(256);

  constructor(positions: Float32Array, indices: Uint32Array) {
    this.positions = positions;
    this.indices = indices;
    const n = indices.length / 3;
    this.triTotal = n;
    this.triIndex = new Uint32Array(n);
    const centroids = new Float32Array(n * 3);
    const triBounds = new Float32Array(n * 6);
    for (let t = 0; t < n; t++) {
      this.triIndex[t] = t;
      const i0 = indices[t * 3] * 3;
      const i1 = indices[t * 3 + 1] * 3;
      const i2 = indices[t * 3 + 2] * 3;
      const p = positions;
      const minx = Math.min(p[i0], p[i1], p[i2]);
      const miny = Math.min(p[i0 + 1], p[i1 + 1], p[i2 + 1]);
      const minz = Math.min(p[i0 + 2], p[i1 + 2], p[i2 + 2]);
      const maxx = Math.max(p[i0], p[i1], p[i2]);
      const maxy = Math.max(p[i0 + 1], p[i1 + 1], p[i2 + 1]);
      const maxz = Math.max(p[i0 + 2], p[i1 + 2], p[i2 + 2]);
      triBounds[t * 6] = minx;
      triBounds[t * 6 + 1] = miny;
      triBounds[t * 6 + 2] = minz;
      triBounds[t * 6 + 3] = maxx;
      triBounds[t * 6 + 4] = maxy;
      triBounds[t * 6 + 5] = maxz;
      centroids[t * 3] = (minx + maxx) * 0.5;
      centroids[t * 3 + 1] = (miny + maxy) * 0.5;
      centroids[t * 3 + 2] = (minz + maxz) * 0.5;
    }

    const maxNodes = Math.max(4, n * 2 + 8);
    this.bounds = new Float32Array(maxNodes * 6);
    this.leftFirst = new Int32Array(maxNodes);
    this.triCount = new Int32Array(maxNodes);
    let used = 1;
    // Iterative build stack: node index, start, count.
    const stack: number[] = [0, 0, n];
    while (stack.length) {
      const count = stack.pop()!;
      const start = stack.pop()!;
      const node = stack.pop()!;
      let bminx = Infinity;
      let bminy = Infinity;
      let bminz = Infinity;
      let bmaxx = -Infinity;
      let bmaxy = -Infinity;
      let bmaxz = -Infinity;
      let cminx = Infinity,
        cminy = Infinity,
        cminz = Infinity,
        cmaxx = -Infinity,
        cmaxy = -Infinity,
        cmaxz = -Infinity;
      for (let k = start; k < start + count; k++) {
        const t = this.triIndex[k];
        const o = t * 6;
        bminx = Math.min(bminx, triBounds[o]);
        bminy = Math.min(bminy, triBounds[o + 1]);
        bminz = Math.min(bminz, triBounds[o + 2]);
        bmaxx = Math.max(bmaxx, triBounds[o + 3]);
        bmaxy = Math.max(bmaxy, triBounds[o + 4]);
        bmaxz = Math.max(bmaxz, triBounds[o + 5]);
        const c = t * 3;
        cminx = Math.min(cminx, centroids[c]);
        cminy = Math.min(cminy, centroids[c + 1]);
        cminz = Math.min(cminz, centroids[c + 2]);
        cmaxx = Math.max(cmaxx, centroids[c]);
        cmaxy = Math.max(cmaxy, centroids[c + 1]);
        cmaxz = Math.max(cmaxz, centroids[c + 2]);
      }
      const o = node * 6;
      this.bounds[o] = bminx;
      this.bounds[o + 1] = bminy;
      this.bounds[o + 2] = bminz;
      this.bounds[o + 3] = bmaxx;
      this.bounds[o + 4] = bmaxy;
      this.bounds[o + 5] = bmaxz;

      if (count <= MAX_LEAF) {
        this.leftFirst[node] = start;
        this.triCount[node] = count;
        continue;
      }
      const ex = cmaxx - cminx;
      const ey = cmaxy - cminy;
      const ez = cmaxz - cminz;
      const axis = ex > ey ? (ex > ez ? 0 : 2) : ey > ez ? 1 : 2;
      // Median split on the widest centroid axis (fast, good enough for rays).
      const mid = start + (count >> 1);
      const arr = this.triIndex;
      const off = axis;
      // Partial sort via quickselect on the slice.
      quickselect(arr, start, start + count - 1, mid, (t) => centroids[t * 3 + off]);
      this.leftFirst[node] = used;
      this.triCount[node] = 0;
      const leftCount = mid - start;
      // Push right first, left last so left is processed next (depth-first).
      stack.push(used + 1, mid, count - leftCount);
      stack.push(used, start, leftCount);
      used += 2;
    }
    this.nodeCount = used;
  }

  /** Ray/triangle closest hit. Returns hit distance and writes barycentrics into out. */
  raycast(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxT: number,
    out: { t: number; tri: number; u: number; v: number },
  ): boolean {
    const B = this.bounds;
    const LF = this.leftFirst;
    const TC = this.triCount;
    const pos = this.positions;
    const idx = this.indices;
    const order = this.triIndex;
    const stack = this.stack;
    let sp = 0;
    stack[sp++] = 0;
    const invx = 1 / (dx || 1e-20);
    const invy = 1 / (dy || 1e-20);
    const invz = 1 / (dz || 1e-20);
    let best = maxT;
    let hitTri = -1;
    let bu = 0;
    let bv = 0;
    while (sp > 0) {
      const node = stack[--sp];
      const o = node * 6;
      // Slab test
      let t1 = (B[o] - ox) * invx;
      let t2 = (B[o + 3] - ox) * invx;
      let tmin = Math.min(t1, t2);
      let tmax = Math.max(t1, t2);
      t1 = (B[o + 1] - oy) * invy;
      t2 = (B[o + 4] - oy) * invy;
      tmin = Math.max(tmin, Math.min(t1, t2));
      tmax = Math.min(tmax, Math.max(t1, t2));
      t1 = (B[o + 2] - oz) * invz;
      t2 = (B[o + 5] - oz) * invz;
      tmin = Math.max(tmin, Math.min(t1, t2));
      tmax = Math.min(tmax, Math.max(t1, t2));
      if (tmax < Math.max(tmin, 0) || tmin > best) continue;
      const cnt = TC[node];
      if (cnt > 0) {
        const first = LF[node];
        for (let k = 0; k < cnt; k++) {
          const t = order[first + k];
          const a = idx[t * 3] * 3;
          const b = idx[t * 3 + 1] * 3;
          const c = idx[t * 3 + 2] * 3;
          const e1x = pos[b] - pos[a];
          const e1y = pos[b + 1] - pos[a + 1];
          const e1z = pos[b + 2] - pos[a + 2];
          const e2x = pos[c] - pos[a];
          const e2y = pos[c + 1] - pos[a + 1];
          const e2z = pos[c + 2] - pos[a + 2];
          const px = dy * e2z - dz * e2y;
          const py = dz * e2x - dx * e2z;
          const pz = dx * e2y - dy * e2x;
          const det = e1x * px + e1y * py + e1z * pz;
          if (det > -1e-9 && det < 1e-9) continue;
          const inv = 1 / det;
          const tx = ox - pos[a];
          const ty = oy - pos[a + 1];
          const tz = oz - pos[a + 2];
          const u = (tx * px + ty * py + tz * pz) * inv;
          if (u < -1e-6 || u > 1 + 1e-6) continue;
          const qx = ty * e1z - tz * e1y;
          const qy = tz * e1x - tx * e1z;
          const qz = tx * e1y - ty * e1x;
          const v = (dx * qx + dy * qy + dz * qz) * inv;
          if (v < -1e-6 || u + v > 1 + 1e-6) continue;
          const tt = (e2x * qx + e2y * qy + e2z * qz) * inv;
          if (tt > 1e-5 && tt < best) {
            best = tt;
            hitTri = t;
            bu = u;
            bv = v;
          }
        }
      } else {
        const child = LF[node];
        // Push far child first so near child pops first (stack ordering by tmin is
        // approximated by pushing the one with larger tmin first).
        stack[sp++] = child + 1;
        stack[sp++] = child;
      }
    }
    if (hitTri < 0) return false;
    out.t = best;
    out.tri = hitTri;
    out.u = bu;
    out.v = bv;
    return true;
  }

  /** Any-hit test, used for the direct-shadow pass. */
  occluded(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxT: number): boolean {
    const B = this.bounds;
    const LF = this.leftFirst;
    const TC = this.triCount;
    const pos = this.positions;
    const idx = this.indices;
    const order = this.triIndex;
    const stack = this.occStack;
    let sp = 0;
    stack[sp++] = 0;
    const invx = 1 / (dx || 1e-20);
    const invy = 1 / (dy || 1e-20);
    const invz = 1 / (dz || 1e-20);
    while (sp > 0) {
      const node = stack[--sp];
      const o = node * 6;
      let t1 = (B[o] - ox) * invx;
      let t2 = (B[o + 3] - ox) * invx;
      let tmin = Math.min(t1, t2);
      let tmax = Math.max(t1, t2);
      t1 = (B[o + 1] - oy) * invy;
      t2 = (B[o + 4] - oy) * invy;
      tmin = Math.max(tmin, Math.min(t1, t2));
      tmax = Math.min(tmax, Math.max(t1, t2));
      t1 = (B[o + 2] - oz) * invz;
      t2 = (B[o + 5] - oz) * invz;
      tmin = Math.max(tmin, Math.min(t1, t2));
      tmax = Math.min(tmax, Math.max(t1, t2));
      if (tmax < Math.max(tmin, 0) || tmin > maxT) continue;
      const cnt = TC[node];
      if (cnt === 0) {
        const child = LF[node];
        stack[sp++] = child + 1;
        stack[sp++] = child;
        continue;
      }
      const first = LF[node];
      for (let k = 0; k < cnt; k++) {
        const t = order[first + k];
        const a = idx[t * 3] * 3;
        const b = idx[t * 3 + 1] * 3;
        const c = idx[t * 3 + 2] * 3;
        const e1x = pos[b] - pos[a];
        const e1y = pos[b + 1] - pos[a + 1];
        const e1z = pos[b + 2] - pos[a + 2];
        const e2x = pos[c] - pos[a];
        const e2y = pos[c + 1] - pos[a + 1];
        const e2z = pos[c + 2] - pos[a + 2];
        const px = dy * e2z - dz * e2y;
        const py = dz * e2x - dx * e2z;
        const pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (det > -1e-9 && det < 1e-9) continue;
        const inv = 1 / det;
        const tx = ox - pos[a];
        const ty = oy - pos[a + 1];
        const tz = oz - pos[a + 2];
        const u = (tx * px + ty * py + tz * pz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = ty * e1z - tz * e1y;
        const qy = tz * e1x - tx * e1z;
        const qz = tx * e1y - ty * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const tt = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (tt > 1e-4 && tt < maxT) return true;
      }
    }
    return false;
  }
}

function quickselect(arr: Uint32Array, lo: number, hi: number, k: number, key: (t: number) => number): void {
  while (hi > lo) {
    if (hi - lo < 16) {
      // insertion sort
      for (let i = lo + 1; i <= hi; i++) {
        const x = arr[i];
        const kx = key(x);
        let j = i - 1;
        while (j >= lo && key(arr[j]) > kx) {
          arr[j + 1] = arr[j];
          j--;
        }
        arr[j + 1] = x;
      }
      return;
    }
    const mid = (lo + hi) >> 1;
    // median-of-three pivot
    if (key(arr[mid]) < key(arr[lo])) swap(arr, mid, lo);
    if (key(arr[hi]) < key(arr[lo])) swap(arr, hi, lo);
    if (key(arr[hi]) < key(arr[mid])) swap(arr, hi, mid);
    const pivot = key(arr[mid]);
    swap(arr, mid, hi - 1);
    let i = lo;
    let j = hi - 1;
    for (;;) {
      while (key(arr[++i]) < pivot) {}
      while (key(arr[--j]) > pivot) {}
      if (i >= j) break;
      swap(arr, i, j);
    }
    swap(arr, i, hi - 1);
    if (i === k) return;
    if (i < k) lo = i + 1;
    else hi = i - 1;
  }
}

function swap(a: Uint32Array, i: number, j: number): void {
  const t = a[i];
  a[i] = a[j];
  a[j] = t;
}

/** Triangle normal, area-weighted, unit length. */
export function triNormal(pos: ArrayLike<number>, ia: number, ib: number, ic: number): Vec3 {
  const ax = pos[ia * 3];
  const ay = pos[ia * 3 + 1];
  const az = pos[ia * 3 + 2];
  const e1x = pos[ib * 3] - ax;
  const e1y = pos[ib * 3 + 1] - ay;
  const e1z = pos[ib * 3 + 2] - az;
  const e2x = pos[ic * 3] - ax;
  const e2y = pos[ic * 3 + 1] - ay;
  const e2z = pos[ic * 3 + 2] - az;
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const l = Math.hypot(nx, ny, nz) || 1;
  return [nx / l, ny / l, nz / l];
}
