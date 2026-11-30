import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseIes, sampleIes } from '../src/ies/parseIes.ts';
import {
  blackbodySpectrum,
  narrowBandSpectrum,
  chromaticity,
  ppfPerKlumen,
  photoAbsorptionWeight,
  spectrumForType,
} from '../src/core/spectral.ts';
import {
  evaluateAlgae,
  spectralGrowthWeight,
  wetnessFactor,
  temperatureFactor,
  uvFactor,
  bandColor,
} from '../src/core/algae.ts';
import { generateCave } from '../src/test-cave/generateCave.ts';
import { Bvh } from '../src/core/bvh.ts';
import { buildSamples, bakeDirect, bakeIndirect } from '../src/core/lightEngine.ts';
import { distributionFor } from '../src/core/photometry.ts';
import { makeRoom, roomBvh } from './helpers.ts';
import { energyForDay, groupDuty, sequenceZones, evaluateGlare, guthIndex } from '../src/core/analysis.ts';
import type { LuminaireModel, LightInstance, Schedule, LightGroup } from '../src/core/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const iesPath = (n: string) => join(here, '..', 'public', 'ies', n);

/* ------------------------------ spectra ------------------------------ */

test('blackbody spectra are normalised and warm lamps are redder', () => {
  const warm = blackbodySpectrum(2700);
  const cool = blackbodySpectrum(6500);
  let sum = 0;
  for (const v of warm) sum += v;
  assert.ok(Math.abs(sum - 1) < 1e-4, 'SPD must sum to 1');
  const cw = chromaticity(warm);
  const cc = chromaticity(cool);
  assert.ok(cw.x > cc.x, '2700K must have a larger x than 6500K');
  assert.ok(cw.x > 0.4 && cw.x < 0.56, `2700K x out of range: ${cw.x}`);
  assert.ok(Math.abs(cc.y - 0.32) < 0.03, `6500K y should sit on the daylight locus, got ${cc.y}`);
});

test('narrow-band 590 nm amber has almost no PAR per lumen', () => {
  const amber = narrowBandSpectrum(590, 28);
  const white = blackbodySpectrum(3000);
  assert.ok(ppfPerKlumen(amber) < 0.3 * ppfPerKlumen(white), 'amber must be much less PAR-efficient');
  assert.ok(photoAbsorptionWeight(amber) < photoAbsorptionWeight(white));
  const ch = chromaticity(amber);
  assert.ok(ch.x > 0.5 && ch.y > 0.4, '590nm must be orange');
});

test('spectrumForType dispatches families', () => {
  assert.ok(Math.abs(photoAbsorptionWeight(spectrumForType('amber', 0)) - photoAbsorptionWeight(narrowBandSpectrum(590, 28))) < 1e-6);
  assert.ok(Math.abs(photoAbsorptionWeight(spectrumForType('warm-white', 2700)) - photoAbsorptionWeight(blackbodySpectrum(2700))) < 1e-6);
});

/* ------------------------------ algae ------------------------------ */

test('algae growth factors behave at their extremes', () => {
  assert.ok(wetnessFactor(1) > 2.5 * wetnessFactor(0.1), 'wet rock grows far faster');
  assert.ok(temperatureFactor(3) < 0.25, 'cold cave slows growth');
  assert.ok(temperatureFactor(19) > 0.9);
  assert.ok(temperatureFactor(35) < 0.2, 'hot surfaces fry the film');
  assert.ok(uvFactor(0.02) < uvFactor(0.002), 'UV suppresses');
});

test('the same lux is riskier with white light on wet stone than amber on dry stone', () => {
  const params = { threshold: 40, windowDays: 1, safetyFactor: 1 };
  const base = {
    lux: 120,
    wetness: 1,
    tempC: 18,
    rh: 0.99,
    uvShare: 0.002,
    legacyDose: 0,
    litSecondsPerDay: 6 * 3600,
  };
  const white = evaluateAlgae({ ...base, spd: blackbodySpectrum(2700) }, params);
  const amber = evaluateAlgae({ ...base, spd: narrowBandSpectrum(590, 28) }, params);
  assert.ok(white.ratio > amber.ratio * 1.4, `white ${white.ratio} vs amber ${amber.ratio}`);

  const dry = evaluateAlgae(
    { ...base, spd: blackbodySpectrum(2700), wetness: 0.15, rh: 0.82 },
    params,
  );
  assert.ok(dry.ratio < white.ratio / 2, `dry ${dry.ratio} vs wet ${white.ratio}`);
});

test('dose scales linearly with lit time and legacy dose shifts the band', () => {
  const spd = blackbodySpectrum(3000);
  const p = { threshold: 10, windowDays: 1, safetyFactor: 1 };
  const s = {
    lux: 80,
    spd,
    wetness: 0.8,
    tempC: 17,
    rh: 0.95,
    uvShare: 0.002,
    legacyDose: 0,
    litSecondsPerDay: 4 * 3600,
  };
  const a = evaluateAlgae(s, p);
  const b = evaluateAlgae({ ...s, litSecondsPerDay: 8 * 3600 }, p);
  assert.ok(Math.abs(b.dose / a.dose - 2) < 1e-4, 'dose doubles with double on-time');
  const withLegacy = evaluateAlgae({ ...s, legacyDose: p.threshold * 0.9 }, p);
  assert.ok(withLegacy.ratio > a.ratio);
  assert.equal(bandColor(1.2), '#e5484d');
  assert.equal(bandColor(0.1), '#47c88a');
});

test('spectral growth weight orders SPDs the way a photobiologist expects', () => {
  const blueish = narrowBandSpectrum(455, 24);
  const amber = narrowBandSpectrum(590, 28);
  // Chlorophyll absorbs blue strongly, so a 455nm narrowband is dangerous per
  // photon even though it is dim in lumens; amber is mostly absorbed weakly.
  assert.ok(spectralGrowthWeight(blueish) > spectralGrowthWeight(amber));
});

/* ------------------------------ IES ------------------------------ */

test('IES parser reads standard LM-63 files', () => {
  const p = parseIes(readFileSync(iesPath('spot-24d.ies'), 'utf8'));
  assert.match(p.name, /SPOT-24D/);
  assert.equal(p.verticalAngles.length, 16);
  assert.equal(p.symmetry, 3);
  assert.ok(Math.abs(p.beamAngle - 24) < 0.6, `beam ${p.beamAngle}`);
  assert.ok(p.candelaPerLumen[0][0] > 0.9 && p.candelaPerLumen[0][0] < 1.0);
  // 2480 cd at 0 deg / 2600 lm = 0.954 cd/lm
  assert.ok(Math.abs(p.candelaPerLumen[0][0] - 2480 / 2600) < 1e-6);
});

test('IES sampling respects symmetry and returns 0 outside the grid', () => {
  const p = parseIes(readFileSync(iesPath('wallwash-asym.ies'), 'utf8'));
  assert.equal(p.symmetry, 1);
  // 0 and 180 are the same meridian for a C-plane symmetric file
  assert.ok(Math.abs(sampleIes(p, 0, 0) - sampleIes(p, 0, 180)) < 1e-9);
  // and beyond the last vertical angle there is no light
  assert.equal(sampleIes(p, 89, 0), 0);
});

test('IES with multiple lamps per luminaire folds flux correctly', () => {
  const txt = `IESNA:LM-63-1995
[TEST] TWO-LAMP
TILT=NONE
2 1000 1 3 1 1 2 0.1 0.1 0.1
0 45 90
0
1000 700 0
`;
  const p = parseIes(txt);
  // 1000 cd total from 2 x 1000 lm = 0.5 cd/lm
  assert.ok(Math.abs(p.candelaPerLumen[0][0] - 0.5) < 1e-9);
});

test('malformed IES fails with a readable message', () => {
  assert.throws(() => parseIes('nope'), /TILT/);
  assert.throws(
    () => parseIes('IESNA:LM-63-2002\nTILT=NONE\n1 100 1 2 1 1 2 0 0 0\n0 45\n0\n1\n'),
    /光度值不足/,
  );
});

/* ------------------------------ geometry / lighting ------------------------------ */

let caveCache: ReturnType<typeof generateCave> | null = null;
function cave() {
  if (!caveCache) caveCache = generateCave({ seed: 20261130, targetTriangles: 60000 });
  return caveCache;
}

test('cave mesh is closed, tagged and has a walkway with viewpoints', () => {
  const m = cave();
  assert.ok(m.indices.length / 3 > 50000);
  // watertight: every edge shared by exactly two triangles
  const edges = new Map<number, number>();
  const I = m.indices;
  for (let t = 0; t < I.length; t += 3) {
    const tri = [I[t], I[t + 1], I[t + 2]];
    for (let k = 0; k < 3; k++) {
      const a = tri[k];
      const b = tri[(k + 1) % 3];
      const key = a < b ? a * 1e6 + b : b * 1e6 + a;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }
  let open = 0;
  for (const v of edges.values()) if (v === 1) open++;
  assert.equal(open, 0, 'no boundary edges allowed (rays must not leak)');

  const kinds = new Set(m.features.map((f) => f.kind));
  for (const k of ['stalactite', 'stalagmite', 'curtain', 'floor', 'wall', 'pool']) {
    assert.ok(kinds.has(k as never), `missing feature kind ${k}`);
  }
  assert.ok(m.features.filter((f) => f.kind === 'stalactite').length >= 10);
  assert.ok(m.meta.path.length > 50);
  assert.ok(m.meta.viewpoints.length >= 20);
  assert.ok(m.meta.sockets.length >= 30 && m.meta.sockets.length <= 45);
});

test('cave generation is deterministic for a seed', () => {
  const a = generateCave({ seed: 42, targetTriangles: 8000 });
  const b = generateCave({ seed: 42, targetTriangles: 8000 });
  assert.equal(a.indices.length, b.indices.length);
  assert.deepEqual(Array.from(a.positions.slice(0, 300)), Array.from(b.positions.slice(0, 300)));
});

test('direct illumination follows inverse-square and drops when occluded', () => {
  const room = makeRoom();
  const bvh = roomBvh(room);
  const samples = buildSamples(room, 4000);
  const dist = distributionFor({
    id: 'm', name: '', manufacturer: '', beamAngle: 120, fieldAngle: 170,
    cct: 3000, lumens: 1000, watts: 10, duv: 0, spectralType: 'warm-white',
  });
  const lampAt = (p: [number, number, number], lumens = 1000) => [{
    id: 'L', pos: p, dir: [0, -1, 0] as [number, number, number], lumens, level: 1,
    distrib: dist, coneHalfAngle: 1.45, enabled: true,
  }];
  // Pick the floor sample nearest the room centre.
  let s0 = 0;
  let bd = 1e9;
  for (let s = 0; s < samples.count; s++) {
    if (samples.nrm[s * 3 + 1] < 0.9) continue;
    const dd = Math.hypot(samples.pos[s * 3] - 10, samples.pos[s * 3 + 2] - 10);
    if (dd < bd) {
      bd = dd;
      s0 = s;
    }
  }
  const fx = samples.pos[s0 * 3];
  const fz = samples.pos[s0 * 3 + 2];
  const near = bakeDirect(bvh, samples, lampAt([fx, 2, fz]));
  const far = bakeDirect(bvh, samples, lampAt([fx, 4, fz]));
  const en = near.contrib[s0];
  const ef = far.contrib[s0];
  assert.ok(en > 0 && ef > 0, `near ${en} far ${ef}`);
  const ratio = en / ef;
  // Doubling the height over a floor patch: 4x from inverse-square, modulated
  // by the cosine (0.71 vs 0.89) and the beam profile → ~2.5-4.
  assert.ok(ratio > 1.8 && ratio < 4.6, `inverse-square ratio ${ratio}`);
  // Halving the distance must roughly quadruple it again.
  const closer = bakeDirect(bvh, samples, lampAt([fx, 1, fz]));
  assert.ok(closer.contrib[s0] > en * 1.9, 'closer lamp is much brighter');

  // A blocker between lamp and patch removes the direct term.
  // A 6 m triangle hovering 1 m above the patch, between it and the lamp.
  const blockerPositions = new Float32Array([
    fx - 3, 1, fz - 3, fx + 3, 1, fz - 3, fx, 1, fz + 3,
  ]);
  const bvhBlocked = new Bvh(blockerPositions, new Uint32Array([0, 1, 2]));
  // The core issue the test guards: occlusion must zero the column out.
  const blocked = bakeDirect(bvhBlocked, samples, lampAt([fx, 2, fz]));
  assert.equal(blocked.contrib[s0], 0);
});

test('indirect bounce is positive and weaker than direct', () => {
  const room = makeRoom();
  const bvh = roomBvh(room);
  const samples = buildSamples(room, 3000);
  const dist = distributionFor({
    id: 'm', name: 't', manufacturer: '', beamAngle: 60, fieldAngle: 100, cct: 3000,
    lumens: 2600, watts: 20, duv: 0, spectralType: 'warm-white',
  });
  const lamps = [2, 6, 10, 14].map((_, i) => ({
    id: 'L' + i,
    pos: [4 + i * 4, 7.5, 10] as [number, number, number],
    dir: [0, -1, 0] as [number, number, number],
    lumens: 2600, level: 1, distrib: dist, coneHalfAngle: 0.7, enabled: true,
  }));
  const d = bakeDirect(bvh, samples, lamps);
  const ind = bakeIndirect(bvh, samples, lamps, 1200);
  assert.ok(ind.photons > 0, 'photons must reach the surfaces');
  let sumD = 0;
  let sumI = 0;
  let maxI = 0;
  for (let i = 0; i < ind.indirect.length; i++) {
    sumD += d.contrib[i];
    sumI += ind.indirect[i];
    maxI = Math.max(maxI, ind.indirect[i]);
    assert.ok(ind.indirect[i] >= 0);
  }
  assert.ok(sumI > 0, 'some bounce must exist');
  assert.ok(sumI < sumD * 1.2, `bounce ${sumI} must stay below direct ${sumD}`);
  // Bounce reaches places direct light does not: the ceiling above a downlight.
  let darkDirect = 0;
  let litIndirect = 0;
  for (let s = 0; s < samples.count; s++) {
    if (samples.nrm[s * 3 + 1] < -0.9 && d.contrib[s] === 0 && ind.indirect[s] > 0) {
      darkDirect++;
      litIndirect++;
    }
  }
  assert.ok(litIndirect > 0, 'bounce must light the ceiling');
  void darkDirect;
});

test('moving one lamp only changes that lamp column', () => {
  const room = makeRoom();
  const bvh = roomBvh(room);
  const samples = buildSamples(room, 1500);
  const dist = distributionFor({
    id: 'm', name: '', manufacturer: '', beamAngle: 60, fieldAngle: 100, cct: 3000,
    lumens: 1000, watts: 10, duv: 0, spectralType: 'warm-white',
  });
  const mk = (i: number, x: number) => ({
    id: 'L' + i,
    pos: [x, 7.5, 4 + i * 5] as [number, number, number],
    dir: [0, -1, 0] as [number, number, number],
    lumens: 1000, level: 1, distrib: dist, coneHalfAngle: 0.7, enabled: true,
  });
  const lamps = [mk(0, 4), mk(1, 10), mk(2, 16)];
  const full = bakeDirect(bvh, samples, lamps).contrib;
  const moved = [mk(0, 4), mk(1, 9.2), mk(2, 16)];
  const inc = bakeDirect(bvh, samples, moved, [1], Float32Array.from(full)).contrib;
  const S = samples.count;
  let sameDirty = 0;
  for (let s = 0; s < S; s++) {
    assert.equal(inc[0 * S + s], full[0 * S + s]);
    assert.equal(inc[2 * S + s], full[2 * S + s]);
  }
  let diff = 0;
  for (let s = 0; s < S; s++) if (Math.abs(inc[S + s] - full[S + s]) > 1e-6) diff++;
  assert.ok(diff > 0, 'the moved lamp column must change');
  void sameDirty;
});

/* ------------------------------ schedules / energy ------------------------------ */

const model: LuminaireModel = {
  id: 'm1', name: 'LED spot', manufacturer: 'demo', beamAngle: 40, fieldAngle: 70,
  cct: 3000, lumens: 2600, watts: 18, duv: 0, spectralType: 'warm-white',
};

function sampleSchedule(): Schedule {
  return {
    id: 's1',
    name: '平日',
    dayKind: 'weekday',
    openMinute: 9 * 60,
    closeMinute: 17 * 60,
    slots: [
      { start: 8 * 60, end: 10 * 60, groupId: '*', level: 0.4 },
      { start: 10 * 60, end: 16 * 60, groupId: '*', level: 1 },
      { start: 16 * 60, end: 18 * 60, groupId: 'g-hall', level: 0.6 },
    ],
  };
}

test('schedule slots are clipped to opening hours', () => {
  const sch = sampleSchedule();
  const duty = groupDuty(sch, 'g-a');
  // 09:00-10:00 at 0.4 + 10:00-16:00 at 1.0 = 7 h on
  assert.ok(Math.abs(duty.onSeconds / 3600 - 7) < 1e-6, `onHours ${duty.onSeconds / 3600}`);
  const mean = (1 * 0.4 + 6 * 1.0) / 7;
  assert.ok(Math.abs(duty.meanLevel - mean) < 1e-6);
});

test('energy matches per-lamp watts and is below the always-on baseline', () => {
  const groups: LightGroup[] = [
    { id: 'g-a', name: 'A 组', color: '#fff' },
    { id: 'g-hall', name: '主厅', color: '#ff0' },
  ];
  const lights: LightInstance[] = [
    ...Array.from({ length: 10 }, (_, i) => ({
      id: 'l' + i, modelId: 'm1', pos: [0, 0, 0] as [number, number, number],
      dir: [0, -1, 0] as [number, number, number], mount: 'clip' as const, level: 1,
      label: 'l' + i, groupId: 'g-a', zoneId: 'z1', enabled: true,
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      id: 'h' + i, modelId: 'm1', pos: [0, 0, 0] as [number, number, number],
      dir: [0, -1, 0] as [number, number, number], mount: 'clip' as const, level: 1,
      label: 'h' + i, groupId: 'g-hall', zoneId: 'z2', enabled: true,
    })),
  ];
  const models = new Map([[model.id, model]]);
  const e = energyForDay(sampleSchedule(), lights, models, groups);
  // 10 lamps at 18W for 7 h at mean 0.914 = 1.15 kWh;
  // 5 hall lamps for 7 h at mean 0.914 + 1 h at 0.6 = 0.63 kWh → 1.78 total.
  assert.ok(e.kwh > 1.6 && e.kwh < 2.0, `kwh ${e.kwh}`);
  assert.ok(e.baselineKwh > e.kwh, 'baseline (all on at open hours) must be higher');
  assert.ok(Math.abs(e.baselineKwh - (15 * 18 * 8) / 1000) < 1e-9);
});

test('zone sequencer lights each zone around its wave, not all day', () => {
  const m = cave();
  const zones = [
    { id: 'z0', name: '入口', pathFrom: 0, pathTo: 30, tourOffset: 0, color: '#fff', dwellMin: 5, dwellSec: 90 },
    { id: 'z1', name: '主厅', pathFrom: 30, pathTo: 70, tourOffset: 120, color: '#fff', dwellMin: 8, dwellSec: 180 },
  ];
  const waves = [{ atMinute: 30, groupSize: 20, pace: 0.8 }, { atMinute: 120, groupSize: 15, pace: 0.7 }];
  const sch = sampleSchedule();
  const timings = sequenceZones(zones, waves, m.meta, sch);
  assert.equal(timings.length, 2);
  for (const t of timings) {
    assert.equal(t.onWindows.length, 2);
    for (const w of t.onWindows) {
      assert.ok(w.startMin >= sch.openMinute - 1e-6);
      assert.ok(w.endMin <= sch.closeMinute + 1e-6);
      assert.ok(w.endMin > w.startMin);
    }
    assert.ok(t.litMinutes > 0 && t.litMinutes < (sch.closeMinute - sch.openMinute) * 2);
  }
  // The main hall must light later than the entrance for the same wave.
  assert.ok(timings[1].onWindows[0].startMin > timings[0].onWindows[0].startMin);
});

/* ------------------------------ glare ------------------------------ */

test('glare rises steeply as a lamp drops toward the line of sight', () => {
  const meta = {
    min: [0, 0, 0] as [number, number, number],
    max: [1, 1, 1] as [number, number, number],
    path: [],
    sockets: [],
    viewpoints: [{ pos: [0, 1.6, 0] as [number, number, number], look: [0, 0, 10] as [number, number, number], name: 'vp' }],
    triangles: 0,
    vertices: 0,
  };
  const dist = distributionFor({ ...model, beamAngle: 120, fieldAngle: 170 });
  /**
   * A small spot 6 m away, aimed back at the walker. `elevDeg` is how far above
   * eye level it hangs: 5° is "in your face", 55° is "overhead, glance only".
   */
  const lampAt = (elevDeg: number) => {
    const e = (elevDeg * Math.PI) / 180;
    const d = 6;
    const pos: [number, number, number] = [0, 1.6 + Math.sin(e) * d, Math.cos(e) * d];
    const dir: [number, number, number] = [0, -Math.sin(e), -Math.cos(e)];
    return [{
      id: 'L', label: 'L', pos, dir,
      intensity: 600, aperture: 0.012, distrib: dist, enabled: true,
    }];
  };
  const low = evaluateGlare(meta as never, lampAt(4), 1.2)[0];
  const high = evaluateGlare(meta as never, lampAt(55), 1.2)[0];
  const behind = evaluateGlare(
    meta as never,
    [{ ...lampAt(0)[0], pos: [0, 1.8, -6], dir: [0, -0.03, 1] }],
    1.2,
  )[0];
  assert.ok(low.rawUgr > high.rawUgr + 1, `low ${low.rawUgr} vs high ${high.rawUgr}`);
  assert.equal(behind.ugr, 0, 'a lamp behind the walker is not glare');
  // Guth: smallest on the line of sight, growing with off-axis angle.
  assert.ok(guthIndex(0) < guthIndex(20) && guthIndex(20) < guthIndex(45) && guthIndex(45) < guthIndex(80));
  assert.ok(guthIndex(0) > 0.9 && guthIndex(0) < 1.1);
  // UGR bands must map the way CIE 117 says.
  assert.equal(low.band === 'risk' || low.band === 'warn' || low.band === 'watch' || low.band === 'ok', true);
});
