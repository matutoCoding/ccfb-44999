/**
 * Photometry: turning a luminaire model into a candela-per-lumen function,
 * with IES support and an analytic spot fallback.
 */
import { parseIes, sampleIes, type IesPhotometry } from '../ies/parseIes.ts';
import { clamp, rad } from './math.ts';
import type { LuminaireModel } from './types.ts';

const iesCache = new Map<string, IesPhotometry | null>();

export function iesFor(model: LuminaireModel): IesPhotometry | null {
  if (!model.ies?.text) return null;
  const key = model.id + ':' + model.ies.text.length + ':' + model.ies.text.slice(0, 64);
  if (iesCache.has(key)) return iesCache.get(key)!;
  let parsed: IesPhotometry | null = null;
  try {
    parsed = parseIes(model.ies.text, model.ies.name);
  } catch {
    parsed = null;
  }
  iesCache.set(key, parsed);
  return parsed;
}

/**
 * Relative intensity at an off-axis angle, normalised so the integral over the
 * hemisphere equals 1 (i.e. multiply by lumens to get candela).
 */
export interface Distribution {
  /**
   * Relative luminous intensity at off-axis angle theta (radians), 1.0 on
   * axis. NOT divided by the hemisphere integral — callers that need
   * irradiance multiply by the luminaire's luminous intensity (cd), and
   * callers that need luminance read `peakLuminance` directly.
   */
  at(theta: number): number;
  /** candela per lumen, peak on axis (I_max / Φ). */
  cdPerLumen: number;
  kind: 'ies' | 'spot' | 'wide';
  /** Half-angle at 50 % peak in radians, for glints and UI. */
  halfAngle: number;
}

function integrate(peak: (t: number) => number, halfAngle: number): number {
  // ∫ f(θ) cos? We want ∫ f dΩ = 2π ∫ f(θ) sinθ dθ, then normalise by peak.
  const N = 128;
  let sum = 0;
  for (let i = 0; i < N; i++) {
    const t = ((i + 0.5) / N) * (Math.PI / 2);
    sum += peak(t) * Math.sin(t) * (Math.PI / 2 / N);
  }
  return 2 * Math.PI * sum;
}

export function distributionFor(model: LuminaireModel): Distribution {
  const ies = iesFor(model);
  if (ies) {
    const peakCd = Math.max(1e-9, ies.maxCandela);
    // cd/lm on axis; the profile is kept relative so `at(0) === 1`.
    return {
      kind: 'ies',
      cdPerLumen: peakCd,
      halfAngle: rad(Math.max(2, ies.beamAngle) / 2),
      at: (theta: number) =>
        clamp(sampleIes(ies, Math.abs((theta * 180) / Math.PI), 0) / peakCd, 0, 1),
    };
  }
  const half = Math.max(0.06, rad(model.beamAngle) / 2); // FWHM half-angle
  // Gaussian in angle with FWHM = beamAngle, cut at fieldAngle.
  const field = Math.max(half, rad(model.fieldAngle || model.beamAngle * 1.6) / 2);
  const sigma = half / Math.sqrt(2 * Math.LN2);
  const raw = (t: number) => {
    const g = Math.exp(-0.5 * (t / sigma) * (t / sigma));
    return t <= field ? g : g * Math.exp(-Math.pow((t - field) / (0.5 * field), 2));
  };
  // Peak candela per lumen = 1 / ∫profile dΩ  (energy conservation).
  const norm = integrate(raw, field);
  return { kind: 'spot', halfAngle: half, cdPerLumen: 1 / norm, at: (t: number) => raw(Math.abs(t)) };
}

/**
 * Peak luminous intensity of a fixture at a given drive level, candela.
 * `lumens` is the model's rated flux and `level` its dim setting.
 */
export function peakIntensity(model: LuminaireModel, lumens: number, level = 1): number {
  return lumens * level * distributionFor(model).cdPerLumen;
}

/** Derived electrical/optical summary for the lamp library card. */
export interface ModelSummary {
  efficacy: number; // lm/W
  peakIntensity: number; // cd
  peakLuminance: number; // cd/m² assuming a 60 mm aperture
  beamAngle: number;
  /** PPF per klm (umol/s per klm) — how "algae-friendly" the spectrum is. */
  ppfPerKlm: number;
}
