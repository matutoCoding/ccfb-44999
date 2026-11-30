/**
 * Analysis layer: everything that turns the light contribution matrix into
 * something a designer or a maintenance crew acts on.
 *
 *  - algae dose per surface patch and per tagged feature (the priority)
 *  - direct-glare screening along the visitor walkway (UGR, CIE 112)
 *  - on-time scheduling for the visitor-wave sequencer, and the energy bill
 *
 * Everything here is linear in the contribution matrix, so a schedule edit is
 * matrix arithmetic and a fixture move only invalidates one column.
 */
import {
  bandColor,
  evaluateAlgae,
  type AlgaeParams,
  type AlgaeResult,
} from './algae.ts';
import { clamp } from './math.ts';
import { combine, type SurfaceSamples } from './lightEngine.ts';
import type { Distribution } from './photometry.ts';
import { spectrumForType, ppfPerKlumen, uvShareForType } from './spectral.ts';
import type {
  CaveMeta,
  Feature,
  LightInstance,
  LightGroup,
  LuminaireModel,
  Schedule,
  Spectrum,
  TourWave,
  Zone,
} from './types.ts';

const BIN_COUNT = 21;

/* ------------------------------------------------------------------ */
/* Schedules                                                          */
/* ------------------------------------------------------------------ */

export interface SlotWindow {
  startMin: number;
  endMin: number;
  level: number;
}

/** On-windows for one group on one day, clipped to the opening hours. */
export function groupWindows(schedule: Schedule, groupId: string): SlotWindow[] {
  const out: SlotWindow[] = [];
  for (const s of schedule.slots) {
    if (s.groupId !== '*' && s.groupId !== groupId) continue;
    const a = Math.max(schedule.openMinute, Math.min(s.start, s.end));
    const b = Math.min(schedule.closeMinute, Math.max(s.start, s.end));
    if (b > a) out.push({ startMin: a, endMin: b, level: clamp(s.level, 0, 1) });
  }
  return out.sort((x, y) => x.startMin - y.startMin);
}

/** Seconds lit per day and time-averaged level for one group. */
export function groupDuty(schedule: Schedule, groupId: string): { onSeconds: number; meanLevel: number } {
  const w = groupWindows(schedule, groupId);
  let sec = 0;
  let lvl = 0;
  for (const x of w) {
    const d = (x.endMin - x.startMin) * 60;
    sec += d;
    lvl += d * x.level;
  }
  return { onSeconds: sec, meanLevel: sec > 0 ? lvl / sec : 0 };
}

/** Total energy for the day, kWh, from per-lamp on-time × watts. */
export function energyForDay(
  schedule: Schedule,
  lights: LightInstance[],
  models: Map<string, LuminaireModel>,
  groups: LightGroup[],
): { kwh: number; baselineKwh: number; onHours: number[] } {
  let kwh = 0;
  let baseline = 0;
  const onHours: number[] = [];
  const openHours = (schedule.closeMinute - schedule.openMinute) / 60;
  for (const l of lights) {
    const m = models.get(l.modelId);
    if (!m || !l.enabled) {
      onHours.push(0);
      continue;
    }
    const duty = groupDuty(schedule, l.groupId);
    const h = (duty.onSeconds / 3600) * duty.meanLevel * l.level;
    onHours.push(h);
    kwh += (m.watts * h) / 1000;
    baseline += (m.watts * openHours * l.level) / 1000;
  }
  return { kwh, baselineKwh: baseline, onHours };
}

/* ------------------------------------------------------------------ */
/* Visitor waves: zone-sequenced lighting                              */
/* ------------------------------------------------------------------ */

export interface ZoneTiming {
  zoneId: string;
  /** Minutes from opening at which the zone switches on, per wave. */
  onWindows: { wave: number; startMin: number; endMin: number }[];
  /** Total minutes lit per day across all waves. */
  litMinutes: number;
}

/**
 * A wave enters at `atMinute` and walks the cave at `pace` m/s; a zone lights
 * `tourOffset` seconds before the group's estimated arrival and stays on for
 * its dwell time plus the walk-through time of its path span.
 */
export function sequenceZones(
  zones: Zone[],
  waves: TourWave[],
  meta: CaveMeta,
  schedule: Schedule,
): ZoneTiming[] {
  const pathLen: number[] = [0];
  for (let i = 1; i < meta.path.length; i++) {
    const a = meta.path[i - 1];
    const b = meta.path[i];
    pathLen.push(pathLen[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
  }
  const totalLen = pathLen[pathLen.length - 1] || 1;
  return zones.map((z) => {
    const span = Math.max(1, z.pathTo - z.pathFrom);
    const metres = totalLen * (span / Math.max(1, meta.path.length - 1));
    const onWindows: ZoneTiming['onWindows'] = [];
    waves.forEach((w, wi) => {
      const walkSec = (totalLen / Math.max(0.2, w.pace)) * (z.pathFrom / Math.max(1, meta.path.length - 1));
      const arriveMin = schedule.openMinute + w.atMinute + walkSec / 60 + z.tourOffset / 60;
      const throughSec = metres / Math.max(0.2, w.pace) + z.dwellSec + z.dwellMin * 60;
      onWindows.push({
        wave: wi,
        startMin: arriveMin,
        endMin: Math.min(schedule.closeMinute, arriveMin + throughSec / 60),
      });
    });
    // Merge overlapping windows to get true lit minutes.
    const sorted = onWindows.slice().sort((a, b) => a.startMin - b.startMin);
    let lit = 0;
    let curS = -Infinity;
    let curE = -Infinity;
    for (const w of sorted) {
      if (w.startMin > curE) {
        if (curE > curS) lit += curE - curS;
        curS = w.startMin;
        curE = w.endMin;
      } else {
        curE = Math.max(curE, w.endMin);
      }
    }
    if (curE > curS) lit += curE - curS;
    return { zoneId: z.id, onWindows, litMinutes: lit };
  });
}

/* ------------------------------------------------------------------ */
/* Algae                                                              */
/* ------------------------------------------------------------------ */

export interface LampSpectrumInfo {
  spd: Spectrum;
  ppfPerKlm: number;
  uvShare: number;
}

export function spectrumInfoFor(model: LuminaireModel, light?: LightInstance): LampSpectrumInfo {
  const type = light?.spectrumOverride ?? model.spectralType;
  const cct = light?.cctOverride ?? model.cct;
  const spd = spectrumForType(type, cct, model.duv);
  return { spd, ppfPerKlm: ppfPerKlumen(spd), uvShare: uvShareForType(type) };
}

export interface AlgaeSampleResult {
  /** Dose over the evaluation window, mol/m². */
  dose: Float32Array;
  /** dose / threshold (including legacy). */
  ratio: Float32Array;
  band: Uint8Array; // 0 clear, 1 watch, 2 warn, 3 risk
  /** Time-averaged illuminance, lux. */
  lux: Float32Array;
  /** Blend SPD per sample (flat, 21 per sample). */
  spd: Float32Array;
  litSecondsPerDay: number;
}

/**
 * Per-sample algae evaluation.
 *
 * `levelForLamp[l]` folds the dim level and the schedule's on-time into one
 * multiplier; `onSecondsForLamp[l]` is how long that lamp is actually lit.
 * Dose is accumulated per lamp (each with its own SPD) so an amber wash and a
 * cool white wash on the same patch combine the way physics says they should,
 * not as if they shared a spectrum.
 */
export function evaluateAlgaeAll(
  samples: SurfaceSamples,
  direct: Float32Array,
  indirect: Float32Array,
  lampSpectra: LampSpectrumInfo[],
  levelForLamp: Float32Array,
  onSecondsForLamp: Float32Array,
  params: AlgaeParams,
  temps: { tempC: number; rh: number },
  legacyBySample: Float32Array,
): AlgaeSampleResult {
  const S = samples.count;
  const L = lampSpectra.length;
  const dose = new Float32Array(S);
  const ratio = new Float32Array(S);
  const band = new Uint8Array(S);
  const lux = new Float32Array(S);
  const spd = new Float32Array(S * BIN_COUNT);
  const windowSec = params.windowDays * 86400;

  // Dose is summed per lamp; the blended SPD is the on-time-weighted mixture.
  const weightSum = new Float32Array(S);
  for (let l = 0; l < L; l++) {
    const lv = levelForLamp[l];
    if (lv <= 0) continue;
    const info = lampSpectra[l];
    const onSec = onSecondsForLamp[l];
    const base = l * S;
    const iBase = (indirect.length ? l : -1) * S;
    for (let s = 0; s < S; s++) {
      const e = (direct[base + s] + (iBase >= 0 ? indirect[iBase + s] : 0)) * lv;
      if (e <= 0) continue;
      lux[s] += e * (onSec / windowSec);
      // PPFD per lux for this lamp's SPD; dose over its own on-time.
      const ppfd = (e * info.ppfPerKlm) / 1000;
      dose[s] += (ppfd * onSec) / 1e6;
      const w = e * onSec;
      weightSum[s] += w;
      for (let b = 0; b < BIN_COUNT; b++) spd[s * BIN_COUNT + b] += info.spd[b] * w;
    }
  }
  const tmp = new Float32Array(BIN_COUNT);
  for (let s = 0; s < S; s++) {
    const ws = weightSum[s] || 1;
    for (let b = 0; b < BIN_COUNT; b++) tmp[b] = spd[s * BIN_COUNT + b] / ws;
    // Growth factors from the patch's own condition.
    const wet = samples.wetness[s];
    // Dripping stalactites are the coldest surfaces in a show cave.
    const tempC = temps.tempC - 1.5 + 2.5 * (1 - wet);
    const rh = clamp(temps.rh + 0.06 * wet, 0, 1);
    // UV share: mix by on-time-weighted lamp UV.
    let uv = 0;
    let uvW = 0;
    for (let l = 0; l < L; l++) {
      const lv = levelForLamp[l];
      if (lv <= 0) continue;
      const w = (direct[l * S + s] + (indirect.length ? indirect[l * S + s] : 0)) * lv * onSecondsForLamp[l];
      uv += lampSpectra[l].uvShare * w;
      uvW += w;
    }
    const res: AlgaeResult = evaluateAlgae(
      {
        lux: lux[s],
        spd: tmp,
        wetness: wet,
        tempC,
        rh,
        uvShare: uvW > 0 ? uv / uvW : 0.002,
        legacyDose: legacyBySample[s],
        litSecondsPerDay: litSecondsFrom(lampSpectra.length, levelForLamp, onSecondsForLamp, windowSec),
      },
      params,
    );
    dose[s] = res.totalDose;
    ratio[s] = res.ratio;
    band[s] = res.band === 'risk' ? 3 : res.band === 'warn' ? 2 : res.band === 'watch' ? 1 : 0;
  }
  return { dose, ratio, band, lux, spd, litSecondsPerDay: 0 };
}

function litSecondsFrom(L: number, levels: Float32Array, onSec: Float32Array, windowSec: number): number {
  let m = 0;
  for (let l = 0; l < L; l++) if (levels[l] > 0) m = Math.max(m, onSec[l]);
  void windowSec;
  return m;
}

/** Area-weighted per-feature algae summary, worst patch included. */
export interface FeatureAlgae {
  featureId: number;
  kind: string;
  name: string;
  meanRatio: number;
  maxRatio: number;
  /** Sample count that is above threshold. */
  overCount: number;
  sampleCount: number;
  meanDose: number;
  meanLux: number;
  band: 0 | 1 | 2 | 3;
  color: string;
}

export function aggregateByFeature(
  samples: SurfaceSamples,
  result: AlgaeSampleResult,
  features: Feature[],
): FeatureAlgae[] {
  const map = new Map<number, { a: number; r: number; mx: number; over: number; n: number; dose: number; lux: number }>();
  for (let s = 0; s < samples.count; s++) {
    const f = samples.feature[s];
    let e = map.get(f);
    if (!e) {
      e = { a: 0, r: 0, mx: 0, over: 0, n: 0, dose: 0, lux: 0 };
      map.set(f, e);
    }
    const area = samples.area[s];
    e.a += area;
    e.r += result.ratio[s] * area;
    e.dose += result.dose[s] * area;
    e.lux += result.lux[s] * area;
    e.mx = Math.max(e.mx, result.ratio[s]);
    if (result.ratio[s] >= 1) e.over++;
    e.n++;
  }
  const out: FeatureAlgae[] = [];
  for (const [fid, e] of map) {
    const f = features.find((x) => x.id === fid);
    if (!f) continue;
    const mean = e.r / (e.a || 1);
    out.push({
      featureId: fid,
      kind: f.kind,
      name: f.name,
      meanRatio: mean,
      maxRatio: e.mx,
      overCount: e.over,
      sampleCount: e.n,
      meanDose: e.dose / (e.a || 1),
      meanLux: e.lux / (e.a || 1),
      band: (mean >= 1 ? 3 : mean >= 0.7 ? 2 : mean >= 0.4 ? 1 : 0) as 0 | 1 | 2 | 3,
      color: bandColor(mean),
    });
  }
  return out.sort((a, b) => b.maxRatio - a.maxRatio);
}

/* ------------------------------------------------------------------ */
/* Glare                                                              */
/* ------------------------------------------------------------------ */

export interface GlareLamp {
  lightId: string;
  label: string;
  /** World position, so the caller can draw or re-check the source. */
  pos: [number, number, number];
  /** Angle from the view axis, degrees. */
  angleDeg: number;
  /** Luminaire luminance, cd/m². */
  luminance: number;
  /** Solid angle, sr. */
  solidAngle: number;
  visible: boolean;
  /** Contribution to UGR. */
  contribution: number;
}

export interface GlareViewpoint {
  viewpoint: string;
  /** UGR value clamped to the published 10..30 scale; <16 imperceptible, >22 intolerable. */
  ugr: number;
  /** Unclamped UGR — a bare LED spot viewed on axis really does exceed 30. */
  rawUgr: number;
  band: 'ok' | 'watch' | 'warn' | 'risk';
  /** Background luminance, cd/m². */
  background: number;
  lamps: GlareLamp[];
}

export interface LampGlareInput {
  id: string;
  label: string;
  pos: [number, number, number];
  /** Beam axis, unit. */
  dir: [number, number, number];
  /** Peak intensity, cd, at the given level. */
  intensity: number;
  /** Emitting aperture area, m². */
  aperture: number;
  distrib: Distribution;
  enabled: boolean;
  /**
   * How much of the bare emitter the visitor can actually see, 0..1.
   *
   * This is the design lever the brief cares about: a clip-on fixture shows
   * its face (1.0), an emitter recessed into the rock or hidden behind a
   * stalactite shows a fraction of it. Without this term every fixture in the
   * cave glare-bombs every viewpoint and the UGR page says nothing useful.
   */
  shieldingFactor?: number;
  /**
   * Shielding (cut-off) half-angle in degrees, measured from the beam axis.
   * Beyond it the aperture is occluded by the housing, so the visitor cannot
   * see the emitter at all.
   */
  shieldingAngle?: number;
}

/**
 * UGR per CIE 117 for a walker at each viewpoint.
 *
 *   UGR = 8·log10( 0.25/L_b · Σ (L²·ω / p²) )
 *
 * p is the Guth position index, which pushes fixtures near the line of sight
 * up sharply — exactly the "看过去有没有直射眩光" question, since a lamp dead
 * ahead is far worse than the same lamp off to the side.
 */
export function evaluateGlare(
  meta: CaveMeta,
  lamps: LampGlareInput[],
  /** Background (adaptation) luminance from the *view*, cd/m². */
  backgroundLuminance: number,
  apertureLuminanceScale = 1,
  /** Optional visibility test (one shadow ray per candidate). */
  visible?: (from: [number, number, number], to: [number, number, number]) => boolean,
): GlareViewpoint[] {
  const out: GlareViewpoint[] = [];
  for (const vp of meta.viewpoints) {
    const [ex, ey, ez] = vp.pos;
    const [lx, ly, lz] = vp.look;
    const vl = Math.hypot(lx, ly, lz) || 1;
    const vx = lx / vl;
    const vy = ly / vl;
    const vz = lz / vl;
    const lampResults: GlareLamp[] = [];
    let sum = 0;
    for (const lamp of lamps) {
      if (!lamp.enabled) continue;
      const dx = lamp.pos[0] - ex;
      const dy = lamp.pos[1] - ey;
      const dz = lamp.pos[2] - ez;
      const d = Math.hypot(dx, dy, dz);
      if (d < 0.25) continue;
      const ux = dx / d;
      const uy = dy / d;
      const uz = dz / d;
      const cosA = ux * vx + uy * vy + uz * vz;
      // Only lamps in the forward hemisphere matter. A lamp behind the walker
      // cannot glare, and counting it is how every UGR value ended up pinned
      // at the top of the scale.
      if (cosA <= 0) continue;
      if (visible && !visible([ex, ey, ez], lamp.pos)) continue;
      const angleDeg = (Math.acos(clamp(cosA, -1, 1)) * 180) / Math.PI;
      const p = guthIndex(angleDeg);

      // Luminous intensity *toward the eye*. `u` points from the eye to the
      // lamp, while `lamp.dir` is the beam's outgoing axis (lamp → scene).
      // A lamp aimed at the walker therefore has u·dir = −1, so the intensity
      // in the viewer's direction is evaluated at θ = acos(−u·dir).
      const cosAxisToEye = clamp(-(ux * lamp.dir[0] + uy * lamp.dir[1] + uz * lamp.dir[2]), -1, 1);
      const theta = Math.acos(cosAxisToEye);
      // Behind the shield the housing hides the emitter: no direct view, no
      // glare, however bright the source inside.
      const shield = lamp.shieldingAngle ?? 180;
      if (shield < 179.5 && theta * (180 / Math.PI) > shield) continue;
      // Shielding reduces the *visible area* (the housing covers part of the
      // emitter), not the luminous intensity: hiding 94 % of an aperture
      // leaves its luminance exactly where it was, which is why a well-hidden
      // lamp can still be a glare source if any of it peeks out. Physically
      // the luminance stays constant while the solid angle shrinks.
      const shieldFactor = lamp.shieldingFactor ?? 1;
      const intensity = lamp.intensity * lamp.distrib.at(theta) * apertureLuminanceScale;
      if (intensity < 1e-3) continue;

      // Apparent aperture: the emitting face is perpendicular to the beam
      // axis, foreshortened by how obliquely the walker sees it, and reduced
      // by whatever the housing hides.
      const face = Math.max(0.06, cosAxisToEye);
      // Full aperture luminance: a partially hidden emitter keeps its
      // luminance (cd/m² is independent of how much of it you can see).
      const L = intensity / Math.max(1e-4, lamp.aperture * face);
      // Only the visible part contributes solid angle, so a shield cuts the
      // source's *size* while leaving its luminance alone — which is what the
      // numbers in CIE 117 expect.
      const omega = (lamp.aperture * face * shieldFactor) / (d * d);

      // CIE 117 form:
      //   UGR = 8·log10( 0.25 / L_b · Σ(L²·ω / p²) )
      //
      // A 4200 lm spot in a 0.012 m² face is ~600 000 cd/m² — physically right
      // for a bare LED, and exactly why a cave with exposed sources blows the
      // scale. The design lever is aperture luminance, so we do NOT soften
      // that: a 30 here means "the visitor sees the emitter", which is the
      // finding the page is supposed to surface.
      // Sources below ~1 cd/m² background make the formula meaningless; the
      // clamp keeps a dark cave from reporting UGR 80 for a correctly-shielded
      // fixture.
      const contribution = Math.min(4e7, (L * L * omega) / (p * p));
      sum += contribution;
      lampResults.push({
        lightId: lamp.id,
        label: lamp.label,
        pos: lamp.pos,
        angleDeg,
        luminance: L,
        solidAngle: omega,
        visible: true,
        contribution,
      });
    }
    const bg = Math.max(0.02, backgroundLuminance);
    // No glare source in view: UGR is zero by definition (no source term).
    const raw = sum > 0 ? 8 * Math.log10((0.25 * sum) / bg) : 0;
    // CIE publishes the scale from 10 to 30; below 10 is "imperceptible".
    // Values above 30 are real (a bare emitter at 5 m genuinely exceeds it),
    // so the raw number is reported and the band is derived from it.
    const ugr = clamp(raw, 0, 30);
    const band: GlareViewpoint['band'] = ugr >= 22 ? 'risk' : ugr >= 19 ? 'warn' : ugr >= 16 ? 'watch' : 'ok';
    lampResults.sort((a, b) => b.contribution - a.contribution);
    out.push({ viewpoint: vp.name, ugr, rawUgr: raw, band, background: bg, lamps: lampResults });
  }
  return out;
}

/**
 * Guth position index (CIE 117 / Guth), normalised to p = 1 on the line of
 * sight. It grows sharply as the source moves off-axis, which is why the UGR
 * sum divides by p²: a lamp dead ahead in a cave passage is far more
 * discomforting than the same lamp seen at 45°.
 */
const GUTH_ANGLE = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90];
const GUTH_P = [1.0, 1.08, 1.2, 1.32, 1.48, 1.66, 1.87, 2.12, 2.42, 2.77, 3.2, 3.74, 4.4, 5.24, 6.3, 7.7, 9.6, 12.2, 16.0];

export function guthIndex(angleDeg: number): number {
  const a = clamp(angleDeg, 0, 90);
  for (let i = 1; i < GUTH_ANGLE.length; i++) {
    if (a <= GUTH_ANGLE[i]) {
      const a0 = GUTH_ANGLE[i - 1];
      const a1 = GUTH_ANGLE[i];
      const k = (a - a0) / (a1 - a0 || 1);
      return GUTH_P[i - 1] + (GUTH_P[i] - GUTH_P[i - 1]) * k;
    }
  }
  return GUTH_P[GUTH_P.length - 1];
}

/* ------------------------------------------------------------------ */
/* Walkthrough exposure                                                */
/* ------------------------------------------------------------------ */

export interface WalkthroughSample {
  /** Distance along the path, metres. */
  s: number;
  /** Illuminance on a vertical surface facing the view direction, lux. */
  lux: number;
  /** Fraction of the view that is "lit" (above 20 % of local peak). */
  litFraction: number;
}

/**
 * Simple eye-level illuminance along the walkway. Used for the "walk it once"
 * page: where the path goes dark, and where the lamps blow out.
 */
export function walkthrough(
  meta: CaveMeta,
  lamps: LampGlareInput[],
  maxLux: number,
): WalkthroughSample[] {
  const out: WalkthroughSample[] = [];
  let s = 0;
  for (let i = 0; i < meta.path.length; i++) {
    if (i > 0) {
      const a = meta.path[i - 1];
      const b = meta.path[i];
      s += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
    const p = meta.path[i];
    const eye: [number, number, number] = [p[0], p[1] + 1.55, p[2]];
    const next = meta.path[Math.min(meta.path.length - 1, i + 1)] ?? p;
    const dx = next[0] - p[0];
    const dz = next[2] - p[2];
    const dl = Math.hypot(dx, dz) || 1;
    const vx = dx / dl;
    const vz = dz / dl;
    let lux = 0;
    for (const lamp of lamps) {
      if (!lamp.enabled) continue;
      const ax = lamp.pos[0] - eye[0];
      const ay = lamp.pos[1] - eye[1];
      const az = lamp.pos[2] - eye[2];
      const d = Math.hypot(ax, ay, az);
      if (d < 0.3) continue;
      const cosSurf = Math.abs((ax / d) * vx + (az / d) * vz); // facing the walker
      const theta = Math.acos(clamp((ax * lamp.dir[0] + ay * lamp.dir[1] + az * lamp.dir[2]) / -d, -1, 1));
      const I = lamp.distrib ? lamp.intensity * (lamp.distrib.at(theta) / Math.max(1e-9, lamp.distrib.at(0))) : lamp.intensity;
      lux += (I * Math.max(0.12, cosSurf)) / (d * d);
    }
    out.push({ s, lux, litFraction: clamp(lux / Math.max(1, maxLux), 0, 1) });
  }
  return out;
}
