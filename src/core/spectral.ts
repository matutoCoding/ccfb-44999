/**
 * Spectral engine: SPD construction from colour temperature, CIE 1931 colour
 * matching, and conversion of spectral irradiance into photobiological dose
 * (PPFD / photosynthetically active photon flux density).
 *
 * All spectra are 21 bins of 20 nm spanning 380..780 nm (bin i covers
 * 380 + 20i .. 400 + 20i nm), normalised so that the sum of bins is 1.
 */
import { clamp, erf, lerp } from './math.ts';
import type { Spectrum } from './types.ts';

export const BIN_COUNT = 21;
export const BIN_NM = 20;
export const LAMBDA_MIN = 380;

/** Chlorophyll a+b relative absorption per bin (0..1), lobes at 435/665 nm. */
const CHL_ABS = [
  0.02, 0.03, 0.05, 0.09, 0.18, 0.42, 0.85, 1.0, 0.86, 0.55, 0.32, 0.24, 0.19, 0.22, 0.3, 0.44,
  0.62, 0.9, 1.0, 0.86, 0.55,
];
/** Carotenoid absorption (blue-green bands), drives cyanobacteria / algae films. */
const CAR_ABS = [
  0.01, 0.02, 0.04, 0.1, 0.25, 0.55, 0.9, 1.0, 0.82, 0.45, 0.2, 0.1, 0.06, 0.05, 0.05, 0.06, 0.08,
  0.1, 0.1, 0.08, 0.05,
];

/** bin sample wavelengths: 380, 400 … 780 nm (21 samples). */
export const BIN_WAVELENGTHS: number[] = Array.from(
  { length: BIN_COUNT },
  (_, i) => LAMBDA_MIN + BIN_NM * i,
);

/** CIE 1931 2-degree colour matching functions at 380..780 nm, 20 nm steps. */
const CIE_X = [
  0.001368, 0.01431, 0.13438, 0.34828, 0.2908, 0.09564, 0.0049, 0.06327, 0.2904, 0.5945, 0.9163,
  1.0622, 0.85445, 0.4479, 0.1649, 0.04677, 0.011359, 0.002899, 0.00069, 0.000166, 0.000042,
];
const CIE_Y = [
  0.000039, 0.000396, 0.004, 0.023, 0.06, 0.13902, 0.323, 0.71, 0.954, 0.995, 0.87, 0.631, 0.381,
  0.175, 0.061, 0.017, 0.004102, 0.001047, 0.000249, 0.00006, 0.000015,
];
const CIE_Z = [
  0.00645, 0.06785, 0.6456, 1.74706, 1.6692, 1.0419, 0.272, 0.07825, 0.0203, 0.0049, 0.00165,
  0.0008, 0.00019, 0.00002, 0, 0, 0, 0, 0, 0, 0,
];

/** Planck spectral radiance in relative units, lambda in nm. */
function planck(lambdaNm: number, tempK: number): number {
  const lambda = lambdaNm * 1e-9;
  const c1 = 3.7417718e-16;
  const c2 = 1.4387769e-2;
  const e = Math.expm1(c2 / (lambda * tempK));
  return e <= 0 ? 0 : c1 / (Math.pow(lambda, 5) * e);
}

/**
 * Approximate CIE 1960 uv of a blackbody at T, used to build a smooth
 * isothermal line so colour temperature alone does not lump all whites
 * together spectrally (a 2700 K lamp really is more red-heavy in the
 * 620-700 nm band where chlorophyll is blind).
 */
function blackbodyUV(t: number): [number, number] {
  const t2 = t * t;
  const t3 = t2 * t;
  const x =
    t <= 4000
      ? -0.2661239e9 / t3 - 0.2343589e6 / t2 + 0.8776956e3 / t + 0.17991
      : -3.0258469e9 / t3 + 2.1070379e6 / t2 + 0.2226347e3 / t + 0.24039;
  const y =
    t <= 2222
      ? -1.1063814 * x * x * x - 1.3481102 * x * x + 2.18555832 * x - 0.20219683
      : t <= 4000
        ? -0.9549476 * x * x * x - 1.37418593 * x * x + 2.09137015 * x - 0.16748867
        : 3.081758 * x * x * x - 5.8733867 * x * x + 3.75112997 * x - 0.37001483;
  return [x, y];
}

/** Blackbody SPD sampled into bins, then the requested Duv shift (green/magenta tilt). */
export function blackbodySpectrum(cct: number, duv = 0): Spectrum {
  const raw = new Float32Array(BIN_COUNT);
  let sum = 0;
  for (let i = 0; i < BIN_COUNT; i++) {
    const v = planck(BIN_WAVELENGTHS[i], cct);
    raw[i] = v;
    sum += v;
  }
  // Duv: approximate by a linear tilt around 560 nm; positive Duv = greener
  // (cross-talk from diffuse ceiling reflectance in caves), negative = pinker.
  for (let i = 0; i < BIN_COUNT; i++) {
    const nm = BIN_WAVELENGTHS[i];
    const tilt = 1 + clamp(duv, -0.02, 0.02) * 40 * ((nm - 560) / 200);
    raw[i] = (raw[i] / sum) * Math.max(0.01, tilt);
  }
  let s2 = 0;
  for (let i = 0; i < BIN_COUNT; i++) s2 += raw[i];
  for (let i = 0; i < BIN_COUNT; i++) raw[i] /= s2;
  return raw;
}

/** Narrow-band colour LED (architectural amber / teal / UV-trap) as a Gaussian SPD. */
export function narrowBandSpectrum(peakNm: number, fwhmNm: number): Spectrum {
  const s = new Float32Array(BIN_COUNT);
  let sum = 0;
  const sigma = fwhmNm / 2.3548;
  for (let i = 0; i < BIN_COUNT; i++) {
    const d = (BIN_WAVELENGTHS[i] - peakNm) / sigma;
    const v = Math.exp(-0.5 * d * d);
    s[i] = v;
    sum += v;
  }
  for (let i = 0; i < BIN_COUNT; i++) s[i] /= sum;
  return s;
}

/** Spectral type -> spectrum. */
export function spectrumForType(type: string, cct: number, duv = 0): Spectrum {
  switch (type) {
    case 'amber':
      return narrowBandSpectrum(590, 28);
    case 'gobo-teal':
      return narrowBandSpectrum(500, 34);
    case 'uv-trap':
      return narrowBandSpectrum(455, 24);
    case 'cool-white':
      return blackbodySpectrum(clamp(cct, 5000, 10000), duv);
    case 'neutral-white':
      return blackbodySpectrum(clamp(cct, 3300, 5300), duv);
    case 'warm-white':
    default:
      return blackbodySpectrum(clamp(cct, 1800, 3600), duv);
  }
}

/** CIE xy chromaticity of an SPD. */
export function chromaticity(spd: Spectrum): { x: number; y: number } {
  let X = 0;
  let Y = 0;
  let Z = 0;
  for (let i = 0; i < BIN_COUNT; i++) {
    X += spd[i] * CIE_X[i];
    Y += spd[i] * CIE_Y[i];
    Z += spd[i] * CIE_Z[i];
  }
  const s = X + Y + Z || 1;
  return { x: X / s, y: Y / s };
}

/** xyY -> linear sRGB (Rec.709) for previews of lamp colour. */
export function xyToSrgb(x: number, y: number, Y = 1): [number, number, number] {
  const yy = Math.max(1e-6, y);
  const X = (x / yy) * Y;
  const Z = ((1 - x - y) / yy) * Y;
  let r = 3.2406 * X - 1.5372 * Y - 0.4986 * Z;
  let g = -0.9689 * X + 1.8758 * Y + 0.0415 * Z;
  let b = 0.0557 * X - 0.204 * Y + 1.057 * Z;
  const enc = (c: number) => {
    const v = clamp(c, 0, 1);
    return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  };
  r = enc(r);
  g = enc(g);
  b = enc(b);
  const m = Math.max(r, g, b, 1e-6);
  return [r / m, g / m, b / m];
}

/** SPD -> human-facing label like "暖白 2700K". */
export function spectrumLabel(type: string, cct: number): string {
  if (type === 'amber') return '琥珀窄带 590nm';
  if (type === 'gobo-teal') return '青蓝窄带 500nm';
  if (type === 'uv-trap') return '诱藻紫 455nm';
  if (type === 'cool-white') return `冷白 ${Math.round(cct)}K`;
  if (type === 'neutral-white') return `自然白 ${Math.round(cct)}K`;
  return `暖白 ${Math.round(cct)}K`;
}
/** Mean photosynthetic absorption weight, shared by the algae model. */
export function photoAbsorptionWeight(spd: Spectrum): number {
  let w = 0;
  for (let i = 0; i < BIN_COUNT; i++) {
    const a = 0.5 * CHL_ABS[i] + 0.5 * CAR_ABS[i];
    w += spd[i] * a;
  }
  return w;
}

/**
 * PPF per lumen of an SPD, µmol·s⁻¹·klm⁻¹.
 *
 * Photon flux per watt of radiometric power at wavelength λ (nm) is
 * λ / (h·c·N_A) = λ_m · 8.3592e3 µmol/J. Dividing by the luminous efficacy of
 * the SPD (lm/W) gives µmol/s per lumen.
 */
export function ppfPerKlumen(spd: Spectrum): number {
  let photons = 0;
  let lumens = 0;
  for (let i = 0; i < BIN_COUNT; i++) {
    const nm = BIN_WAVELENGTHS[i];
    const q = nm * 8.3592e-3; // µmol photons per joule (λ[nm]·8.3592e-3)
    photons += spd[i] * q;
    lumens += spd[i] * CIE_Y[i] * 683;
  }
  return (photons / (lumens || 1)) * 1000;
}

/** Rough UV-B/C share modelled for each lamp family. */
export function uvShareForType(type: string): number {
  if (type === 'uv-trap') return 0.02;
  return 0.002;
}

export { lerp, erf };
