/** Analytic test scenes so the physics tests do not depend on cave geometry. */
import { Bvh } from '../src/core/bvh.ts';
import type { CaveMesh } from '../src/test-cave/generateCave.ts';
import type { CaveMeta, Feature } from '../src/core/types.ts';

/**
 * Inward-facing box room: 20 × 8 × 20 m, floor at y=0. Normals point into the
 * room, so a lamp above the floor lights the floor and the walls.
 */
export function makeRoom(w = 20, h = 8, d = 20): CaveMesh {
  const v: number[] = [];
  const idx: number[] = [];
  const triFeature: number[] = [];
  const features: Feature[] = [
    { id: 1, kind: 'floor', name: 'floor', triCount: 0, color: [0.3, 0.3, 0.3], wetness: 0.2 },
    { id: 2, kind: 'wall', name: 'wall', triCount: 0, color: [0.3, 0.3, 0.3], wetness: 0.2 },
    { id: 3, kind: 'ceiling', name: 'ceiling', triCount: 0, color: [0.3, 0.3, 0.3], wetness: 0.2 },
  ];
  const quad = (a: number[], b: number[], c: number[], d2: number[], fid: number) => {
    const base = v.length / 3;
    for (const p of [a, b, c, d2]) v.push(p[0], p[1], p[2]);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    triFeature.push(fid, fid);
  };
  // floor (normal +y), wound CCW seen from above
  quad([0, 0, 0], [0, 0, d], [w, 0, d], [w, 0, 0], 1);
  // ceiling (normal -y)
  quad([0, h, 0], [w, h, 0], [w, h, d], [0, h, d], 3);
  // walls
  quad([0, 0, 0], [w, 0, 0], [w, h, 0], [0, h, 0], 2);
  quad([w, 0, 0], [w, 0, d], [w, h, d], [w, h, 0], 2);
  quad([w, 0, d], [0, 0, d], [0, h, d], [w, h, d], 2);
  quad([0, 0, d], [0, 0, 0], [0, h, 0], [0, h, d], 2);

  // subdivide the floor into a grid so samples can land near any point
  const positions = new Float32Array(v);
  const indices = new Uint32Array(idx);
  const normal = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3;
    const b = indices[t + 1] * 3;
    const c = indices[t + 2] * 3;
    const e1 = [positions[b] - positions[a], positions[b + 1] - positions[a + 1], positions[b + 2] - positions[a + 2]];
    const e2 = [positions[c] - positions[a], positions[c + 1] - positions[a + 1], positions[c + 2] - positions[a + 2]];
    const n = [
      e1[1] * e2[2] - e1[2] * e2[1],
      e1[2] * e2[0] - e1[0] * e2[2],
      e1[0] * e2[1] - e1[1] * e2[0],
    ];
    for (const vi of [a, b, c]) {
      normal[vi] += n[0];
      normal[vi + 1] += n[1];
      normal[vi + 2] += n[2];
    }
  }
  for (let i = 0; i < normal.length; i += 3) {
    const l = Math.hypot(normal[i], normal[i + 1], normal[i + 2]) || 1;
    normal[i] /= l;
    normal[i + 1] /= l;
    normal[i + 2] /= l;
  }
  for (const f of features) f.triCount = 0;
  for (const f of triFeature) features[f - 1].triCount++;

  const meta: CaveMeta = {
    min: [0, 0, 0],
    max: [w, h, d],
    path: [[w / 2, 0, 2], [w / 2, 0, d - 2]],
    viewpoints: [{ pos: [w / 2, 1.6, 2], look: [0, 0, 1], name: 'vp' }],
    sockets: [],
    triangles: indices.length / 3,
    vertices: positions.length / 3,
  };
  return {
    positions,
    normals: normal,
    indices,
    triFeature: new Int32Array(triFeature),
    vertFeature: new Uint16Array(positions.length / 3),
    vertWetness: new Float32Array(positions.length / 3).fill(0.2),
    features,
    meta,
  };
}

export function roomBvh(room = makeRoom()): Bvh {
  return new Bvh(room.positions, room.indices);
}
