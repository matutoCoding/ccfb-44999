/**
 * Algae risk model.
 *
 * A patch accumulates a photobiological dose from whatever light reaches it
 * while the visitor lamps are on. We evaluate, in order:
 *
 *  1. illuminance-weighted spectral irradiance on the patch (lux + SPD),
 *  2. the photosynthetic photon flux density (PPFD, µmol·m⁻²·s⁻¹) implied by
 *     that lux and that SPD,
 *  3. a growth multiplier from spectrum, wetness, temperature, humidity and
 *     short-wave exposure,
 *  4. accumulated dose over the evaluation window, plus whatever the surface
 *     already carries from previous seasons.
 *
 * The growth model is deliberately explicit: every factor is exposed with
 * its neutral value (1.0), so the UI can say *why* a patch is red instead of
 * only that it is red. That is the part the maintenance crews act on.
 */
import { clamp } from './math.ts';
import { photoAbsorptionWeight, ppfPerKlumen } from './spectral.ts';
import type { Spectrum } from './types.ts';

export interface AlgaeSurface {
  /** Time-averaged illuminance on the patch, lux. */
  lux: number;
  /** Normalised SPD of the light landing on the patch. */
  spd: Spectrum;
  /** 0..1 surface wetness (dripping tips = 1). */
  wetness: number;
  /** Surface temperature, °C. */
  tempC: number;
  /** Relative humidity 0..1 (dripping tips ≈ 0.99). */
  rh: number;
  /** Short-wave (UV-B/C) share of the irradiance, sterilising. */
  uvShare: number;
  /** Already-accumulated dose before this design, mol/m². */
  legacyDose: number;
  /** Seconds per day the patch is lit (duty cycle from the schedule). */
  litSecondsPerDay: number;
}

export interface AlgaeParams {
  /** Threshold above which a patch is flagged, mol photons/m² per window. */
  threshold: number;
  /** Evaluation window length, days (dose accumulates over windows). */
  windowDays: number;
  /** Safety factor applied to the computed growth (design margin). */
  safetyFactor: number;
}

export interface AlgaeResult {
  /** Modelled dose over one evaluation window, mol/m². */
  dose: number;
  /** Dose including legacy accumulation, mol/m². */
  totalDose: number;
  /** Fraction of the threshold. Risk band uses this. */
  ratio: number;
  band: 'clear' | 'watch' | 'warn' | 'risk';
  /** PPFD used, µmol/m²/s. */
  ppfd: number;
  /** Growth-rate multiplier actually used, for the "why" tooltip. */
  growth: number;
  /** Per-factor contributions (each 1.0 = neutral), so the UI can explain. */
  factors: { spectrum: number; wetness: number; temperature: number; humidity: number; uv: number };
}

/** 21 bins at 380..780 nm, 20 nm apart. Chlorophyll-a+b absorption. */
const CHL_ABS = [
  0.02, 0.05, 0.18, 0.85, 0.86, 0.32, 0.19, 0.3, 0.62, 1.0, 0.55, 0.24, 0.22, 0.44, 0.9, 0.86,
  0.45, 0.2, 0.1, 0.05, 0.02,
];
/** Carotenoid absorption (blue-green bands); drives cyanobacteria films. */
const CAR_ABS = [
  0.01, 0.04, 0.25, 0.9, 0.82, 0.2, 0.06, 0.05, 0.08, 0.1, 0.1, 0.1, 0.22, 0.4, 0.5, 0.3, 0.14,
  0.06, 0.03, 0.02, 0.01,
];

/** Mean photosynthetic absorption of an SPD (normalised SPD → 0..1). */
export function spectralGrowthWeight(spd: Spectrum): number {
  let w = 0;
  for (let i = 0; i < spd.length; i++) {
    w += spd[i] * (0.5 * CHL_ABS[i] + 0.5 * CAR_ABS[i]);
  }
  return w;
}

/** Neutral reference: a 3000 K blackbody. */
export const SPECTRUM_FACTOR_REF = 0.72;

/**
 * Water films conduct nutrients, so a wet surface supports roughly 3× the
 * same dose as a dry one. Quadratic because colonisation needs a continuous
 * film, not just dampness.
 */
export function wetnessFactor(wetness: number): number {
  const w = clamp(wetness, 0, 1);
  return 0.55 + 2.45 * w * w;
}

/** Temperature response, optimum ≈ 20 °C, near-zero below 6 °C / above 32 °C. */
export function temperatureFactor(tempC: number): number {
  const rise = 1 / (1 + Math.exp(-(tempC - 10) / 1.9));
  const fall = 1 / (1 + Math.exp((tempC - 29) / 2.4));
  const norm = (1 / (1 + Math.exp(-(19 - 10) / 1.9))) * (1 / (1 + Math.exp((19 - 29) / 2.4)));
  return (rise * fall) / norm;
}

/** Humidity above 85 % starts feeding a biofilm. */
export function humidityFactor(rh: number): number {
  return 0.7 + 0.55 * clamp((rh - 0.8) / 0.2, 0, 1);
}

/** Short-wave (UV-B/C) light keeps surfaces bare; 2 % UV is already a strong brake. */
export function uvFactor(uvShare: number): number {
  return clamp(1 - 8 * clamp(uvShare, 0, 0.1), 0.1, 1);
}

/** PPFD (µmol·m⁻²·s⁻¹) from illuminance and spectrum. */
export function ppfdFromLux(lux: number, spd: Spectrum): number {
  return (lux * ppfPerKlumen(spd)) / 1000;
}

export function evaluateAlgae(s: AlgaeSurface, p: AlgaeParams): AlgaeResult {
  const spectrum = spectralGrowthWeight(s.spd) / SPECTRUM_FACTOR_REF;
  const wet = wetnessFactor(s.wetness);
  const temperature = temperatureFactor(s.tempC);
  const humidity = humidityFactor(s.rh);
  const uv = uvFactor(s.uvShare);
  const growth = spectrum * wet * temperature * humidity * uv * p.safetyFactor;

  const ppfd = ppfdFromLux(s.lux, s.spd);
  // µmol/m²/s → mol/m² over the lit seconds of the window.
  const litSeconds = s.litSecondsPerDay * p.windowDays;
  const dose = (ppfd * growth * litSeconds) / 1e6;
  const totalDose = dose + s.legacyDose;
  const ratio = totalDose / Math.max(1e-9, p.threshold);
  const band: AlgaeResult['band'] =
    ratio >= 1 ? 'risk' : ratio >= 0.7 ? 'warn' : ratio >= 0.4 ? 'watch' : 'clear';
  return {
    dose,
    totalDose,
    ratio,
    band,
    ppfd,
    growth,
    factors: { spectrum, wetness: wet, temperature, humidity, uv },
  };
}

/** Human label for a band. */
export function bandLabel(b: AlgaeResult['band']): string {
  return b === 'risk' ? '超标' : b === 'warn' ? '预警' : b === 'watch' ? '关注' : '安全';
}

/** CSS colour for a risk ratio. */
export function bandColor(ratio: number): string {
  if (ratio >= 1) return '#e5484d';
  if (ratio >= 0.7) return '#f5a524';
  if (ratio >= 0.4) return '#e8d44d';
  return '#47c88a';
}

/** Rough spectral identity for the "which lamp caused it" attribution. */
export function dominantBand(spd: Spectrum): string {
  let best = 0;
  let bestV = 0;
  const centres = [390, 410, 430, 450, 470, 490, 510, 530, 550, 570, 590, 610, 630, 650, 670, 690, 710, 730, 750, 770, 790];
  for (let i = 0; i < spd.length; i++) {
    if (spd[i] > bestV) {
      bestV = spd[i];
      best = centres[i];
    }
  }
  return `${best} nm`;
}

export { photoAbsorptionWeight };
