/**
 * Light transport for cave lighting analysis.
 *
 * Two solvers, because two very different questions are being asked:
 *
 *  - **Direct** (per lamp, per surface patch) is analytic:
 *        E = I(θ) · cosθ_surface / d²  × visibility
 *    where I(θ) is the luminaire's candela distribution. No noise, crisp
 *    shadows, and one shadow ray per (lamp, patch) that actually falls inside
 *    the beam cone. A move of one fixture re-shoots only that fixture — a few
 *    thousand rays, single-digit milliseconds.
 *
 *  - **Indirect** (one diffuse bounce) uses a photon map, because a low-frequency
 *    term wants smoothing rather than sharpness. Photons carry the emitting
 *    lamp and its spectrum, so bounced light is coloured correctly: the 590 nm
 *    amber wash that bounces off the ceiling is still 590 nm when it lands on
 *    an algae-prone flowstone.
 *
 * Both write into a per-lamp contribution matrix `contrib[lamp*S + sample]`
 * (lux at that patch with that lamp at level 1). Everything downstream — algae
 * dose, glare, walkthrough exposure, energy — is then linear algebra on that
 * matrix, which is what lets the UI recompute instantly when a schedule slot
 * or dim level changes.
 */
import { Bvh } from './bvh.ts';
import { clamp, Rng } from './math.ts';
import type { Distribution } from './photometry.ts';
import type { CaveMesh } from '../test-cave/generateCave.ts';

export interface SurfaceSamples {
  count: number;
  pos: Float32Array; // 3 per sample
  nrm: Float32Array; // 3 per sample
  feature: Uint16Array;
  wetness: Float32Array;
  /** Approximate sample footprint, m². */
  area: Float32Array;
}

/** Stratified area-weighted samples over the cave surface. */
export function buildSamples(mesh: CaveMesh, target: number, seed = 7): SurfaceSamples {
  const I = mesh.indices;
  const P = mesh.positions;
  const nt = I.length / 3;
  const cdf = new Float64Array(nt);
  let total = 0;
  for (let t = 0; t < nt; t++) {
    total += triArea(P, I[t * 3], I[t * 3 + 1], I[t * 3 + 2]);
    cdf[t] = total;
  }
  const n = Math.min(target, nt);
  const pos = new Float32Array(n * 3);
  const nrm = new Float32Array(n * 3);
  const feature = new Uint16Array(n);
  const wetness = new Float32Array(n);
  const area = new Float32Array(n);
  const rng = new Rng(seed);
  const stride = total / n;
  for (let i = 0; i < n; i++) {
    const aim = (i + rng.next()) * stride;
    let lo = 0;
    let hi = nt - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] < aim) lo = mid + 1;
      else hi = mid;
    }
    const ia = I[lo * 3];
    const ib = I[lo * 3 + 1];
    const ic = I[lo * 3 + 2];
    let u = rng.next();
    let v = rng.next();
    if (u + v > 1) {
      u = 1 - u;
      v = 1 - v;
    }
    const w = 1 - u - v;
    pos[i * 3] = P[ia * 3] * w + P[ib * 3] * u + P[ic * 3] * v;
    pos[i * 3 + 1] = P[ia * 3 + 1] * w + P[ib * 3 + 1] * u + P[ic * 3 + 1] * v;
    pos[i * 3 + 2] = P[ia * 3 + 2] * w + P[ib * 3 + 2] * u + P[ic * 3 + 2] * v;
    const e1x = P[ib * 3] - P[ia * 3], e1y = P[ib * 3 + 1] - P[ia * 3 + 1], e1z = P[ib * 3 + 2] - P[ia * 3 + 2];
    const e2x = P[ic * 3] - P[ia * 3], e2y = P[ic * 3 + 1] - P[ia * 3 + 1], e2z = P[ic * 3 + 2] - P[ia * 3 + 2];
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nrm[i * 3] = nx / nl;
    nrm[i * 3 + 1] = ny / nl;
    nrm[i * 3 + 2] = nz / nl;
    feature[i] = mesh.triFeature[lo];
    wetness[i] = (mesh.vertWetness[ia] + mesh.vertWetness[ib] + mesh.vertWetness[ic]) / 3;
    area[i] = stride;
  }
  return { count: n, pos, nrm, feature, wetness, area };
}

function triArea(P: Float32Array, a: number, b: number, c: number): number {
  const e1x = P[b * 3] - P[a * 3], e1y = P[b * 3 + 1] - P[a * 3 + 1], e1z = P[b * 3 + 2] - P[a * 3 + 2];
  const e2x = P[c * 3] - P[a * 3], e2y = P[c * 3 + 1] - P[a * 3 + 1], e2z = P[c * 3 + 2] - P[a * 3 + 2];
  return 0.5 * Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x);
}

export interface BakeLamp {
  id: string;
  pos: [number, number, number];
  dir: [number, number, number];
  lumens: number;
  level: number;
  distrib: Distribution;
  /** Half-angle of the emission cone used for the cheap cone test, radians. */
  coneHalfAngle: number;
  enabled: boolean;
}

/**
 * Squared minimum distance used by the direct solver, metres² (≈0.5 m).
 * A real luminaire has a 10-20 cm aperture and its own housing, so a patch
 * 10 cm from the lens must not read 30 000 lx.
 */
const NEAR_FIELD = 0.25;

export interface DirectResult {
  /** lux per lamp per sample, with lamp at `lumens * level`. */
  contrib: Float32Array;
  rays: number;
  occluded: number;
}

/**
 * Analytic direct irradiance with shadow rays.
 *
 * If `lampIndices` is given, only those columns are recomputed; pass the
 * previous array to keep the others.
 */
export function bakeDirect(
  bvh: Bvh,
  samples: SurfaceSamples,
  lamps: BakeLamp[],
  lampIndices?: number[],
  out?: Float32Array,
  /** Skip the visibility ray for samples this far outside the beam (0 = exact cone). */
  coneMargin = 0.08,
): DirectResult {
  const S = samples.count;
  const L = lamps.length;
  const contrib = out ?? new Float32Array(L * S);
  const P = samples.pos;
  const N = samples.nrm;
  const hit = { t: 0, tri: 0, u: 0, v: 0 };
  let rays = 0;
  let occluded = 0;
  const list = lampIndices ?? lamps.map((_, i) => i);
  for (const li of list) {
    const lamp = lamps[li];
    const base = li * S;
    contrib.fill(0, base, base + S);
    if (!lamp.enabled || lamp.lumens <= 0 || lamp.level <= 0) continue;
    const [lx, ly, lz] = lamp.pos;
    const [ax, ay, az] = lamp.dir;
    const flux = lamp.lumens * lamp.level;
    const cosCone = Math.cos(Math.min(Math.PI * 0.499, lamp.coneHalfAngle + coneMargin));
    for (let s = 0; s < S; s++) {
      const sx = P[s * 3];
      const sy = P[s * 3 + 1];
      const sz = P[s * 3 + 2];
      let dx = lx - sx;
      let dy = ly - sy;
      let dz = lz - sz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < 1e-6) continue;
      // Cheap beam-cone rejection BEFORE the sqrt: compare d² against the
      // cone's squared cosine. Most patches in a cave are far outside every
      // beam, so this culls the bulk of the work.
      const dotRaw = -(dx * ax + dy * ay + dz * az);
      if (dotRaw <= 0) continue;
      if (dotRaw * dotRaw < cosCone * cosCone * d2) continue;
      const d = Math.sqrt(d2);
      dx /= d;
      dy /= d;
      dz /= d;
      const cosBeam = dotRaw / d;
      if (cosBeam < cosCone) continue;
      const cosSurf = N[s * 3] * dx + N[s * 3 + 1] * dy + N[s * 3 + 2] * dz;
      if (cosSurf <= 0) continue;
      const theta = Math.acos(clamp(cosBeam, -1, 1));
      // distribution.at() is relative (1.0 on axis); cdPerLumen scales it to
      // real candela so the lux numbers mean something.
      const I = distAt(lamp.distrib, theta) * lamp.distrib.cdPerLumen;
      if (I <= 1e-12) continue;
      // Shadow ray from the patch toward the lamp.
      rays++;
      if (bvh.occluded(sx + N[s * 3] * 0.02, sy + N[s * 3 + 1] * 0.02, sz + N[s * 3 + 2] * 0.02, dx, dy, dz, d - 0.04)) {
        occluded++;
        continue;
      }
      // Near-field floor: a real luminaire has a 10-20 cm aperture and its own
      // housing, so a patch 10 cm from the lens is not lit to 30 000 lx. The
      // clamp stays well inside the beam's useful throw, where inverse-square
      // dominates, and prevents meaningless hot pixels at the mounting point.
      const dEff2 = Math.max(d2, NEAR_FIELD);
      contrib[base + s] = (flux * I * cosSurf) / dEff2;
    }
  }
  return { contrib, rays, occluded };
}

function distAt(d: Distribution, theta: number): number {
  return d.at(theta);
}

/* ------------------------------------------------------------------ */
/* Indirect: one diffuse bounce via a photon map                       */
/* ------------------------------------------------------------------ */

export interface Cascade {
  /** Per sample, per lamp indirect illuminance (lux), same layout as direct. */
  indirect: Float32Array;
  photons: number;
  /** Mean albedo actually transported, for the UI's energy note. */
  albedoUsed: number;
}

/**
 * One-bounce photon map. Photons leave each lamp, hit rock, and scatter
 * diffusely with the patch albedo; the gather uses a wide kernel because the
 * bounce term is low-frequency by nature.
 */
export function bakeIndirect(
  bvh: Bvh,
  samples: SurfaceSamples,
  lamps: BakeLamp[],
  perLamp = 900,
  seed = 19,
  albedo = 0.3,
  radius = 1.4,
): Cascade {
  const S = samples.count;
  const L = lamps.length;
  const indirect = new Float32Array(L * S);
  const rng = new Rng(seed);
  const hit = { t: 0, tri: 0, u: 0, v: 0 };
  const P = bvh.positions;
  const I = bvh.indices;

  // Photon buffers (capped generously; 40 lamps × 900 × 2 ≈ 72k).
  const cap = lamps.length * perLamp * 2 + 64;
  const px = new Float32Array(cap);
  const py = new Float32Array(cap);
  const pz = new Float32Array(cap);
  const pl = new Uint16Array(cap);
  const pf = new Float32Array(cap);
  let pc = 0;

  for (let li = 0; li < L; li++) {
    const lamp = lamps[li];
    if (!lamp.enabled || lamp.lumens <= 0 || lamp.level <= 0) continue;
    const [lx, ly, lz] = lamp.pos;
    const [ax, ay, az] = lamp.dir;
    // Orthonormal basis
    let ux = 0, uy = 1, uz = 0;
    if (Math.abs(ay) > 0.9) {
      ux = 1;
      uy = 0;
    }
    let rx = uy * az - uz * ay;
    let ry = uz * ax - ux * az;
    let rz = ux * ay - uy * ax;
    const rl = Math.hypot(rx, ry, rz) || 1;
    rx /= rl; ry /= rl; rz /= rl;
    const vx = ay * rz - az * ry;
    const vy = az * rx - ax * rz;
    const vz = ax * ry - ay * rx;
    const fluxPer = (lamp.lumens * lamp.level * albedo) / perLamp;
    for (let k = 0; k < perLamp; k++) {
      // Sample the emission cone; rejection-sample the distribution shape.
      let theta = 0;
      for (let tries = 0; tries < 6; tries++) {
        const u = rng.next();
        const c = 1 - u * (1 - Math.cos(lamp.coneHalfAngle));
        theta = Math.acos(c);
        if (distAt(lamp.distrib, theta) > rng.next() * lamp.distrib.at(0)) break;
      }
      const phi = rng.next() * Math.PI * 2;
      const st = Math.sin(theta);
      const ct = Math.cos(theta);
      const cp = Math.cos(phi);
      const sp = Math.sin(phi);
      const dx = ax * ct + (rx * cp + vx * sp) * st;
      const dy = ay * ct + (ry * cp + vy * sp) * st;
      const dz = az * ct + (rz * cp + vz * sp) * st;
      if (!bvh.raycast(lx + dx * 0.06, ly + dy * 0.06, lz + dz * 0.06, dx, dy, dz, 150, hit)) continue;
      const hx = lx + dx * (hit.t + 0.06);
      const hy = ly + dy * (hit.t + 0.06);
      const hz = lz + dz * (hit.t + 0.06);
      const a = I[hit.tri * 3] * 3;
      const b = I[hit.tri * 3 + 1] * 3;
      const c = I[hit.tri * 3 + 2] * 3;
      const e1x = P[b] - P[a], e1y = P[b + 1] - P[a + 1], e1z = P[b + 2] - P[a + 2];
      const e2x = P[c] - P[a], e2y = P[c + 1] - P[a + 1], e2z = P[c + 2] - P[a + 2];
      let nx = e1y * e2z - e1z * e2y;
      let ny = e1z * e2x - e1x * e2z;
      let nz = e1x * e2y - e1y * e2x;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      if (nx * dx + ny * dy + nz * dz > 0) {
        nx = -nx; ny = -ny; nz = -nz;
      }
      // Cosine-weighted re-emission (diffuse).
      const r1 = rng.next();
      const r2 = rng.next();
      const rad = Math.sqrt(r1);
      const ang = r2 * Math.PI * 2;
      let tx = Math.abs(nx) > 0.9 ? 0 : 1;
      let ty = Math.abs(nx) > 0.9 ? 1 : 0;
      let tz = 0;
      let bx = ny * tz - nz * ty;
      let by = nz * tx - nx * tz;
      let bz = nx * ty - ny * tx;
      const bl = Math.hypot(bx, by, bz) || 1;
      bx /= bl; by /= bl; bz /= bl;
      const cx2 = ny * bz - nz * by;
      const cy2 = nz * bx - nx * bz;
      const cz2 = nx * by - ny * bx;
      const cosT = rad;
      const sinT = Math.sqrt(Math.max(0, 1 - r1));
      let bdx = bx * Math.cos(ang) * sinT + cx2 * Math.sin(ang) * sinT + nx * cosT;
      let bdy = by * Math.cos(ang) * sinT + cy2 * Math.sin(ang) * sinT + ny * cosT;
      let bdz = bz * Math.cos(ang) * sinT + cz2 * Math.sin(ang) * sinT + nz * cosT;
      const bl2 = Math.hypot(bdx, bdy, bdz) || 1;
      bdx /= bl2; bdy /= bl2; bdz /= bl2;
      if (!bvh.raycast(hx + nx * 0.03, hy + ny * 0.03, hz + nz * 0.03, bdx, bdy, bdz, 150, hit)) continue;
      const gx = hx + nx * 0.03 + bdx * hit.t;
      const gy = hy + ny * 0.03 + bdy * hit.t;
      const gz = hz + nz * 0.03 + bdz * hit.t;
      if (pc >= cap) continue;
      px[pc] = gx;
      py[pc] = gy;
      pz[pc] = gz;
      pl[pc] = li;
      pf[pc] = fluxPer;
      pc++;
    }
  }

  // Gather with a wide kernel using a uniform hash grid.
  const cell = radius;
  const inv = 1 / cell;
  const grid = new Map<string, number[]>();
  for (let i = 0; i < pc; i++) {
    const key = `${Math.floor(px[i] * inv)},${Math.floor(py[i] * inv)},${Math.floor(pz[i] * inv)}`;
    let arr = grid.get(key);
    if (!arr) {
      arr = [];
      grid.set(key, arr);
    }
    arr.push(i);
  }
  const r2 = radius * radius;
  // Disc kernel with a rim taper; normalised so ∫ over area = 1.
  const kNorm = 2 / (Math.PI * r2);
  for (let s = 0; s < S; s++) {
    const sx = samples.pos[s * 3];
    const sy = samples.pos[s * 3 + 1];
    const sz = samples.pos[s * 3 + 2];
    const snx = samples.nrm[s * 3];
    const sny = samples.nrm[s * 3 + 1];
    const snz = samples.nrm[s * 3 + 2];
    const cx = Math.floor(sx * inv);
    const cy = Math.floor(sy * inv);
    const cz = Math.floor(sz * inv);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const arr = grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (!arr) continue;
          for (const pi of arr) {
            const qx = px[pi] - sx;
            const qy = py[pi] - sy;
            const qz = pz[pi] - sz;
            const dd = qx * qx + qy * qy + qz * qz;
            if (dd > r2) continue;
            const fall = 1 - dd / r2;
            indirect[pl[pi] * S + s] += pf[pi] * fall * kNorm;
          }
        }
      }
    }
    void snx;
    void sny;
    void snz;
  }
  return { indirect, photons: pc, albedoUsed: albedo };
}

/** Sum a per-lamp matrix into per-sample values with per-lamp levels. */
export function combine(matrix: Float32Array, S: number, L: number, weights: Float32Array | number[]): Float32Array {
  const out = new Float32Array(S);
  for (let l = 0; l < L; l++) {
    const w = weights[l];
    if (!w) continue;
    const base = l * S;
    for (let s = 0; s < S; s++) out[s] += matrix[base + s] * w;
  }
  return out;
}
