/**
 * Calculation worker.
 *
 * Protocol: postMessage({id, op, payload}) → postMessage({id, ok, result|error}).
 * All heavy work (cave generation, BVH, photon bake, algae/glare sweeps) lives
 * here so the main thread only ever uploads finished vertex colours.
 *
 * The worker keeps the previous bake in memory, so the hot paths are:
 *  - `recompute` with only schedule/level changes → matrix arithmetic, ~10 ms;
 *  - `rebakeLamp` after a fixture move → a few thousand shadow rays, ~5-15 ms;
 *  - `rebakeAll` after a model or spectrum edit → seconds on a 300k cave.
 */
import { Bvh } from '../core/bvh.ts';
import { generateCave, type CaveMesh } from '../test-cave/generateCave.ts';
import { parsePointCloud, parseObj, reconstructMesh, type ParsedCloud } from '../test-cave/importCloud.ts';
import {
  bakeDirect,
  bakeIndirect,
  buildSamples,
  combine,
  type BakeLamp,
  type SurfaceSamples,
} from '../core/lightEngine.ts';
import { distributionFor } from '../core/photometry.ts';
import {
  aggregateByFeature,
  energyForDay,
  evaluateAlgaeAll,
  evaluateGlare,
  sequenceZones,
  spectrumInfoFor,
  type AlgaeSampleResult,
  type FeatureAlgae,
  type GlareViewpoint,
  type LampGlareInput,
} from '../core/analysis.ts';
import type {
  AlgaeSettings,
  CableRun,
  CaveMeta,
  Feature,
  LightInstance,
  LightGroup,
  LuminaireModel,
  Schedule,
  TourWave,
  Zone,
} from '../core/types.ts';

export interface ScenePayload {
  seed: number;
  targetTriangles: number;
  /** Target size of the analysis point cloud. */
  sampleTarget?: number;
}

export interface AnalyzePayload {
  models: LuminaireModel[];
  lights: LightInstance[];
  groups: LightGroup[];
  zones: Zone[];
  waves: TourWave[];
  schedule: Schedule;
  algae: AlgaeSettings;
  cave: { tempC: number; rh: number };
  /** Only recompute these lamp indices (incremental fixture move). */
  dirtyLamps?: number[];
  /** Skip the direct re-shoot entirely (schedule-only change). */
  reuseDirect?: boolean;
  /** Sample count target for the surface cloud. */
  sampleTarget?: number;
}

export interface AnalyzeResult {
  samples: {
    count: number;
    pos: Float32Array;
    feature: Uint16Array;
  };
  /** Per-sample time-averaged illuminance, lux. */
  lux: Float32Array;
  /** Per-sample algae ratio (dose / threshold, incl. legacy). */
  ratio: Float32Array;
  band: Uint8Array;
  /** Blend SPD, flat 21 per sample (kept for attribution tooltips). */
  spd: Float32Array;
  features: FeatureAlgae[];
  glare: GlareViewpoint[];
  energy: { kwh: number; baselineKwh: number };
  zoneTiming: { zoneId: string; litMinutes: number; onWindows: { wave: number; startMin: number; endMin: number }[] }[];
  timings: { directMs: number; indirectMs: number; analyzeMs: number; totalMs: number };
  lampsBaked: number;
}

interface WorkerState {
  cave: CaveMesh | null;
  bvh: Bvh | null;
  samples: SurfaceSamples | null;
  direct: Float32Array | null;
  indirect: Float32Array | null;
  lampSignature: string[];
  sceneKey: string;
}

/** Imported geometry overrides the procedural cave until it is cleared. */
let importedCloud: ParsedCloud | null = null;
let importedVoxel = 0.55;

const state: WorkerState = {
  cave: null,
  bvh: null,
  samples: null,
  direct: null,
  indirect: null,
  lampSignature: [],
  sceneKey: '',
};

const postProgress = (msg: unknown): void => {
  if (typeof self !== 'undefined' && typeof (self as unknown as Worker).postMessage === 'function') {
    (self as unknown as Worker).postMessage(msg);
  }
};

function ensureScene(scene: ScenePayload, sampleTarget: number): CaveMesh {
  const key = `${scene.seed}:${scene.targetTriangles}:${sampleTarget}:${importedCloud ? importedCloud.source + importedCloud.points.length : 'proc'}`;
  if (state.cave && state.sceneKey === key) return state.cave;
  const t0 = performance.now();
  const cave = importedCloud
    ? reconstructMesh(importedCloud, {
        voxel: importedVoxel,
        onProgress: (pr, label) =>
          postProgress({ type: 'progress', phase: label, progress: pr }),
      })
    : generateCave({ seed: scene.seed, targetTriangles: scene.targetTriangles });
  state.bvh = new Bvh(cave.positions, cave.indices);
  state.samples = buildSamples(cave, sampleTarget);
  state.cave = cave;
  state.direct = null;
  state.indirect = null;
  state.lampSignature = [];
  state.sceneKey = key;
  postProgress({ type: 'progress', phase: 'scene', ms: performance.now() - t0, triangles: cave.meta.triangles });
  return cave;
}

function lampFor(l: LightInstance, model: LuminaireModel | undefined, areaLamps: Map<string, BakeLamp>): BakeLamp {
  void areaLamps;
  const dist = model ? distributionFor(model) : distributionFor({
    id: 'fallback', name: 'fallback', manufacturer: '', beamAngle: 40, fieldAngle: 70,
    cct: 3000, lumens: 1000, watts: 10, duv: 0, spectralType: 'warm-white',
  });
  return {
    id: l.id,
    pos: l.pos,
    dir: l.dir,
    lumens: model?.lumens ?? 1000,
    level: l.level,
    distrib: dist,
    coneHalfAngle: Math.max(dist.halfAngle * 1.6, 0.18),
    enabled: l.enabled,
  };
}

/** Signature of everything that invalidates a lamp's direct column. */
function signatureOf(l: LightInstance, m: LuminaireModel | undefined, groups: LightGroup[]): string {
  const g = groups.find((x) => x.id === l.groupId);
  return [
    l.id, l.modelId, l.pos.join(','), l.dir.map((v) => v.toFixed(4)).join(','),
    l.level, l.enabled ? 1 : 0, m?.beamAngle, m?.fieldAngle, m?.lumens, m?.cct,
    l.spectrumOverride ?? '', l.cctOverride ?? '', g?.id ?? '',
  ].join('|');
}

export function analyze(p: AnalyzePayload, scene: ScenePayload): AnalyzeResult {
  const t0 = performance.now();
  const cave = ensureScene(scene, p.sampleTarget ?? 18000);
  const samples = state.samples!;
  const bvh = state.bvh!;
  const S = samples.count;

  const modelById = new Map(p.models.map((m) => [m.id, m]));
  const lamps = p.lights.map((l) => lampFor(l, modelById.get(l.modelId), new Map()));
  const sigs = p.lights.map((l) => signatureOf(l, modelById.get(l.modelId), p.groups));

  if (!state.direct || state.direct.length !== lamps.length * S) {
    state.direct = new Float32Array(lamps.length * S);
    state.lampSignature = sigs.map(() => '');
  }
  const dirty: number[] = [];
  for (let i = 0; i < lamps.length; i++) {
    if (p.dirtyLamps) {
      if (p.dirtyLamps.includes(i)) dirty.push(i);
    } else if (!p.reuseDirect && state.lampSignature[i] !== sigs[i]) {
      dirty.push(i);
    }
  }
  const tDirect = performance.now();
  if (dirty.length) {
    bakeDirect(bvh, samples, lamps, dirty, state.direct);
    for (const i of dirty) state.lampSignature[i] = sigs[i];
  }
  const directMs = performance.now() - tDirect;

  // Indirect is only re-run when the lamp set changes materially.
  const tInd = performance.now();
  if (!state.indirect || state.indirect.length !== lamps.length * S || dirty.length > 2) {
    const ind = bakeIndirect(bvh, samples, lamps, lamps.length > 24 ? 260 : 520, 19, 0.32, 1.5);
    state.indirect = ind.indirect;
  }
  const indirectMs = performance.now() - tInd;

  // ---- schedule: per-lamp level and on-time ----
  const tA = performance.now();
  const levelForLamp = new Float32Array(lamps.length);
  const onSecForLamp = new Float32Array(lamps.length);
  const sch = p.schedule;
  const openSec = Math.max(60, (sch.closeMinute - sch.openMinute) * 60);
  for (let i = 0; i < p.lights.length; i++) {
    const l = p.lights[i];
    let on = 0;
    let weighted = 0;
    for (const slot of sch.slots) {
      if (slot.groupId !== '*' && slot.groupId !== l.groupId) continue;
      const a = Math.max(sch.openMinute, Math.min(slot.start, slot.end));
      const b = Math.min(sch.closeMinute, Math.max(slot.start, slot.end));
      if (b > a) {
        on += (b - a) * 60;
        weighted += (b - a) * 60 * slot.level;
      }
    }
    const meanLevel = on > 0 ? weighted / on : 0;
    levelForLamp[i] = l.enabled ? l.level * meanLevel : 0;
    onSecForLamp[i] = l.enabled ? on : 0;
  }
  void openSec;

  const lampSpectra = p.lights.map((l) => spectrumInfoFor(modelById.get(l.modelId)!, l));
  const legacy = new Float32Array(S);
  // Legacy accumulation is stored per feature; spread it over each feature's samples.
  const featLegacy = new Map<number, number>();
  for (const f of cave.features) featLegacy.set(f.id, f.legacyDose ?? 0);
  for (let s = 0; s < S; s++) legacy[s] = featLegacy.get(samples.feature[s]) ?? 0;

  const algaeParams = {
    threshold: p.algae.threshold,
    windowDays: p.algae.photoPeriodHours > 0 ? 1 : 1,
    safetyFactor: p.algae.safetyFactor,
  };
  const algae = evaluateAlgaeAll(
    samples,
    state.direct,
    state.indirect ?? new Float32Array(0),
    lampSpectra,
    levelForLamp,
    onSecForLamp,
    algaeParams,
    p.cave,
    legacy,
  );

  // Total lux per sample (for the lighting view and the summary cards).
  const weights = new Float32Array(lamps.length);
  for (let i = 0; i < lamps.length; i++) weights[i] = levelForLamp[i];
  const perLampLux = new Float32Array(S);
  combine(state.direct, S, lamps.length, weights);
  if (state.indirect) {
    for (let i = 0; i < lamps.length; i++) {
      if (!weights[i]) continue;
      for (let s = 0; s < S; s++) perLampLux[s] += state.indirect[i * S + s] * weights[i];
    }
  }

  const featureAgg = aggregateByFeature(samples, algae, cave.features);

  // ---- glare ----
  const glareLamps: LampGlareInput[] = p.lights.map((l) => {
    const m = modelById.get(l.modelId);
    const dist = m ? distributionFor(m) : distributionFor({
      id: 'f', name: 'f', manufacturer: '', beamAngle: 40, fieldAngle: 70, cct: 3000,
      lumens: 1000, watts: 10, duv: 0, spectralType: 'warm-white',
    });
    // Aperture area from the model's beam angle is not physical; use a typical
    // 90 mm floodlight face, scaled a bit by wattage.
    const aperture = 0.006 + Math.min(0.02, (m?.watts ?? 10) * 0.00055);
    const intensity = (m?.lumens ?? 1000) * l.level * dist.cdPerLumen;
    // Mounting type drives how much emitter the visitor can see:
    //  - clip    : face visible, only the beam's own falloff helps
    //  - ground  : louvred uplight, cut off below ~45° elevation
    //  - hide    : tucked behind rock, mostly occluded
    //  - recessed: a narrow slot in the wall
    // Clip-on fixtures in a show cave are always fitted with a honeycomb
    // louvre or snoot; the demo project models that. A bare emitter is a
    // deliberate choice the designer can still make by editing the mount.
    const mount = l.mount;
    const shieldingFactor = mount === 'hide' ? 0.06 : mount === 'recessed' ? 0.18 : mount === 'ground' ? 0.12 : 0.3;
    const shieldingAngle = mount === 'ground' ? 40 : mount === 'hide' ? 70 : mount === 'recessed' ? 55 : 120;
    return {
      id: l.id,
      label: l.label,
      pos: l.pos,
      dir: l.dir,
      intensity,
      aperture,
      distrib: dist,
      enabled: l.enabled && levelForLamp[p.lights.indexOf(l)] > 0,
      shieldingFactor,
      shieldingAngle,
    };
  });
  // Background adaptation luminance: mean illuminance over the rock, converted
  // to cd/m² with a 0.25 albedo. Use the *mean*, not the median — a cave is
  // mostly unlit and the median is 0.1 lx, which divides UGR straight to the
  // top of the scale.
  let luxSum = 0;
  for (let s = 0; s < S; s++) luxSum += perLampLux[s];
  const meanLux = luxSum / Math.max(1, S);
  const bg = Math.max(0.05, (meanLux * 0.25) / Math.PI);
  // Visibility: a shadow ray from the eye to the luminaire, offset off the
  // fixture's own housing so it does not self-occlude.
  const bvhRef = state.bvh!;
  const vpEyes = (cave.meta as CaveMeta).viewpoints.map((v) => v.pos);
  const visible = (from: [number, number, number], to: [number, number, number]): boolean => {
    let dx = to[0] - from[0];
    let dy = to[1] - from[1];
    let dz = to[2] - from[2];
    const d = Math.hypot(dx, dy, dz);
    if (d < 0.3) return true;
    dx /= d;
    dy /= d;
    dz /= d;
    return !bvhRef.occluded(from[0], from[1], from[2], dx, dy, dz, Math.max(0.1, d - 0.25));
  };
  void vpEyes;
  const glare = evaluateGlare(cave.meta as CaveMeta, glareLamps, bg, 1, visible);

  const energy = energyForDay(sch, p.lights, modelById, p.groups);
  const zoneTiming = sequenceZones(p.zones, p.waves, cave.meta as CaveMeta, sch);

  const analyzeMs = performance.now() - tA;
  return {
    samples: { count: S, pos: samples.pos, feature: samples.feature },
    lux: perLampLux,
    ratio: algae.ratio,
    band: algae.band,
    // Only ship the SPD blend when the caller asked for attribution: it is
    // 21 floats × 20 000 samples on every recompute otherwise.
    spd: p.sampleTarget && p.sampleTarget < 0 ? algae.spd : new Float32Array(0),
    features: featureAgg,
    glare,
    energy: { kwh: energy.kwh, baselineKwh: energy.baselineKwh },
    zoneTiming: zoneTiming.map((z) => ({ zoneId: z.zoneId, litMinutes: z.litMinutes, onWindows: z.onWindows })),
    timings: {
      directMs,
      indirectMs,
      analyzeMs,
      totalMs: performance.now() - t0,
    },
    lampsBaked: dirty.length,
  };
}

/** Pick a reconstruction voxel from the cloud's own spacing (≈ 2× mean NN). */
function guessVoxel(cloud: ParsedCloud): number {
  const P = cloud.points;
  const span = Math.max(cloud.max[0] - cloud.min[0], cloud.max[1] - cloud.min[1], cloud.max[2] - cloud.min[2]);
  const n = P.length / 3;
  // For a surface scan, points ≈ area / spacing²; assume the cave wraps a
  // tube of length ≈ span, so spacing ≈ sqrt(area / n).
  const areaGuess = Math.max(20, span * span * 0.55);
  return Math.max(0.2, Math.sqrt(areaGuess / Math.max(1, n)) * 2.2);
}

function medianOf(arr: Float32Array, n: number): number {
  const sample: number[] = [];
  const step = Math.max(1, Math.floor(n / 1500));
  for (let i = 0; i < n; i += step) sample.push(arr[i]);
  sample.sort((a, b) => a - b);
  return sample[Math.floor(sample.length / 2)] ?? 0;
}

/** Cave generation only, transferred as typed arrays. */
export function buildScene(scene: ScenePayload): {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  vertFeature: Uint16Array;
  triFeature: Int32Array;
  vertWetness: Float32Array;
  features: Feature[];
  meta: CaveMeta;
  samples: { count: number; pos: Float32Array; nrm: Float32Array; feature: Uint16Array; wetness: Float32Array; area: Float32Array };
} {
  const cave = ensureScene(scene, scene.sampleTarget ?? 18000);
  const s = state.samples!;
  return {
    positions: cave.positions,
    normals: cave.normals,
    indices: cave.indices,
    vertFeature: cave.vertFeature,
    triFeature: cave.triFeature,
    vertWetness: cave.vertWetness,
    features: cave.features,
    meta: cave.meta,
    samples: {
      count: s.count,
      pos: s.pos,
      nrm: s.nrm,
      feature: s.feature,
      wetness: s.wetness,
      area: s.area,
    },
  };
}

export function setSceneMetadata(p: { runs: CableRun[] }): void {
  void p;
}

export interface ImportPayload {
  /** File text (xyz / pts / csv / obj). */
  text: string;
  name: string;
  voxel?: number;
}

export interface ImportResult {
  triangles: number;
  vertices: number;
  features: Feature[];
  points: number;
  source: string;
  pathPoints: number;
  viewpoints: number;
  sockets: number;
  /** Full geometry, so the caller can render it without a second rebuild. */
  mesh: {
    positions: Float32Array;
    normals: Float32Array;
    indices: Uint32Array;
    vertFeature: Uint16Array;
    triFeature: Int32Array;
    vertWetness: Float32Array;
    features: Feature[];
    meta: CaveMeta;
  };
  samples: SurfaceSamples;
}

interface Msg {
  id: number;
  op: 'buildScene' | 'analyze' | 'import' | 'clearImport';
  scene: ScenePayload;
  payload: unknown;
}

// Guarded so the pure functions above can be exercised from tests/Node.
if (typeof self !== 'undefined' && typeof (self as unknown as Worker).postMessage === 'function') {
self.onmessage = (ev: MessageEvent<Msg>) => {
  const msg = ev.data;
  try {
    if (msg.op === 'buildScene') {
      const res = buildScene(msg.scene);
      // Deliberately NOT transferring: the BVH and surface-sample cloud in this
      // worker are backed by these same buffers, and a transfer would detach
      // them here, silently turning every later raycast into NaN.
      (self as unknown as Worker).postMessage({ id: msg.id, ok: true, result: res });
      return;
    }
    if (msg.op === 'import') {
      const p = msg.payload as ImportPayload;
      const isObj = /\.obj$/i.test(p.name) || /^v\s/m.test(p.text.slice(0, 4000));
      const cloud = isObj ? parseObj(p.text, p.name) : parsePointCloud(p.text, p.name);
      importedCloud = cloud;
      importedVoxel = p.voxel ?? Math.max(0.25, Math.min(1.2, guessVoxel(cloud)));
      // Rebuild the scene now so the caller sees the reconstructed mesh stats.
      state.sceneKey = '';
      const cave = ensureScene(msg.scene, msg.scene.sampleTarget ?? 20000);
      const smp = state.samples!;
      const res: ImportResult = {
        triangles: cave.meta.triangles,
        vertices: cave.meta.vertices,
        features: cave.features,
        points: cloud.points.length / 3,
        source: cloud.source,
        pathPoints: cave.meta.path.length,
        viewpoints: cave.meta.viewpoints.length,
        sockets: cave.meta.sockets.length,
        mesh: {
          positions: cave.positions,
          normals: cave.normals,
          indices: cave.indices,
          vertFeature: cave.vertFeature,
          triFeature: cave.triFeature,
          vertWetness: cave.vertWetness,
          features: cave.features,
          meta: cave.meta,
        },
        samples: smp,
      };
      (self as unknown as Worker).postMessage({ id: msg.id, ok: true, result: res });
      return;
    }
    if (msg.op === 'clearImport') {
      importedCloud = null;
      state.sceneKey = '';
      (self as unknown as Worker).postMessage({ id: msg.id, ok: true, result: true });
      return;
    }
    if (msg.op === 'analyze') {
      const res = analyze(msg.payload as AnalyzePayload, msg.scene);
      (self as unknown as Worker).postMessage({ id: msg.id, ok: true, result: res });
      return;
    }
    throw new Error('unknown op ' + (msg as Msg).op);
  } catch (e) {
    (self as unknown as Worker).postMessage({ id: msg.id, ok: false, error: (e as Error).message });
  }
};
}
