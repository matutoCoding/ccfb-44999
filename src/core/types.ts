/** Domain model shared by UI, rendering and the calc worker. */
import type { Vec3 } from './math.ts';

export type FeatureKind =
  | 'floor'
  | 'wall'
  | 'ceiling'
  | 'stalactite'
  | 'stalagmite'
  | 'column'
  | 'curtain'
  | 'flowstone'
  | 'pool'
  | 'boulder'
  | 'walkway';

/** A tagged patch of the cave mesh (stalactite, stalagmite, curtain, ...). */
export interface Feature {
  id: number;
  kind: FeatureKind;
  name: string;
  /** Triangles carrying this tag; filled in when the tagged mesh is built. */
  triCount: number;
  /** Rock albedo (linear-ish sRGB 0..1). */
  color: [number, number, number];
  /** Dose already accumulated during previous lighting seasons, mol/m². */
  legacyDose?: number;
  /** Area-weighted centre of the tagged triangles (used for aiming). */
  centroid?: Vec3;
  /** 0..1 wetness of the surface; 1 = dripping. */
  wetness: number;
}

export type SpectralBin = number; // 380..780nm in 20nm steps -> 21 bins

/** Normalised irradiance spectrum, 21 bins of 20 nm from 380 to 780 nm. */
export type Spectrum = Float32Array;

export interface LuminaireModel {
  id: string;
  name: string;
  manufacturer: string;
  /** Beam angle (full-angle at 50 % peak, degrees) used for the photometric falloff. */
  beamAngle: number;
  fieldAngle: number;
  /** Correlated colour temperature, Kelvin. */
  cct: number;
  /** Nominal luminous flux, lumens. */
  lumens: number;
  /** Electrical power, watts. */
  watts: number;
  /** Duv offset from the blackbody locus; negative = magenta, positive = green. */
  duv: number;
  /** Spectral shape family; mapped to a spectrum by `spectrumFor`. */
  spectralType: 'warm-white' | 'neutral-white' | 'cool-white' | 'amber' | 'gobo-teal' | 'uv-trap';
  /** IES file text if the model was imported from an IES photometry file. */
  ies?: { text: string; name: string };
  notes?: string;
}

export type MountType = 'clip' | 'hide' | 'recessed' | 'ground';

export interface LightInstance {
  id: string;
  modelId: string;
  pos: Vec3;
  /** Direction of the beam axis (unit). */
  dir: Vec3;
  mount: MountType;
  /** Dimming 0..1. */
  level: number;
  /** Beam-angle multiplier for this instance (1 = as catalogued). */
  aimSpread?: number;
  label: string;
  groupId: string;
  /** Wire run id this fixture is fed from (visualises cable tray paths). */
  runId?: string;
  enabled: boolean;
  /** Zone the fixture belongs to; drives the tour sequencer. */
  zoneId: string;
  /** Preferred colour-temperature override; undefined = model CCT. */
  cctOverride?: number;
  /** Preferred spectrum family override; undefined = model spectralType. */
  spectrumOverride?: LuminaireModel['spectralType'];
}

export interface LightGroup {
  id: string;
  name: string;
  /** Zones are shown in schedule editor; lights inherit zone via group. */
  color: string;
}

export interface CableRun {
  id: string;
  name: string;
  /** Poly-line in world space; rendered as a cable tray. */
  points: Vec3[];
  /** Height of the tray above the sampled floor. */
  lift: number;
  visible: boolean;
}

export type DayKind = 'weekday' | 'weekend' | 'holiday';

/** A single contiguous "on" window inside the daily open hours. */
export interface ScheduleSlot {
  /** Minutes from midnight. */
  start: number;
  end: number;
  /** Group key; '*' means all groups. */
  groupId: string;
  /** Relative dim level during this slot (0..1). */
  level: number;
}

export interface Schedule {
  id: string;
  name: string;
  dayKind: DayKind;
  openMinute: number;
  closeMinute: number;
  slots: ScheduleSlot[];
}

/** A visitor zone lit as one choreographed sequence around the walkway. */
export interface Zone {
  id: string;
  name: string;
  /** Node range (inclusive) along the walkway polyline. */
  pathFrom: number;
  pathTo: number;
  /** Sequential reveal offset, seconds from tour start. */
  tourOffset: number;
  color: string;
  /** Minimum and typical dwell time a tour group spends here. */
  dwellMin: number;
  dwellSec: number;
}

/** One tourist arrival wave; used to compute on-time and energy. */
export interface TourWave {
  /** Minutes from opening. */
  atMinute: number;
  groupSize: number;
  /** Walking speed m/s; slower groups hold the lamps on longer. */
  pace: number;
}

export interface PhotometricSettings {
  /** Reflectance of wet limestone, 0..1. */
  rockReflectance: number;
  /** Atmosphere extinction per metre (cave mist). */
  hazeDensity: number;
  /** Fraction of incident light on wet rock that sprays back as veiling glare. */
  wetGloss: number;
}

export interface AlgaeSettings {
  /**
   * Daily dose that counts as the risk threshold, mol photons / m² / day
   * (400-700 nm). 0.35 is roughly the point where a visible green film starts
   * on wet limestone under continuous display lighting; 0.2 is the figure
   * show caves use when they want headroom.
   */
  threshold: number;
  /** Hours per day the visitor lamps are on, taken from schedule. */
  photoPeriodHours: number;
  /** Worst-case safety factor applied on top of computed dose. */
  safetyFactor: number;
  /** Reference surface temperature at which growth rate = 1. */
  refTempC: number;
}

export interface ProjectData {
  id?: number;
  name: string;
  createdAt: number;
  updatedAt: number;
  caveSeed: number;
  models: LuminaireModel[];
  lights: LightInstance[];
  groups: LightGroup[];
  zones: Zone[];
  waves: TourWave[];
  runs: CableRun[];
  schedules: Schedule[];
  activeScheduleId: string;
  photometry: PhotometricSettings;
  algae: AlgaeSettings;
  inspections: InspectionRecord[];
}

export type InspectionFault = 'none' | 'dead' | 'dirty' | 'algae' | 'aim' | 'cable';

export interface InspectionPhoto {
  id: string;
  name: string;
  /** data-url; kept small (resized before store). */
  dataUrl: string;
  takenAt: number;
  note: string;
}

export interface InspectionRecord {
  id: string;
  lightId: string;
  at: number;
  inspector: string;
  fault: InspectionFault;
  note: string;
  /** Measured illuminance at the aim spot, lx (optional). */
  measuredLux?: number;
  photos: InspectionPhoto[];
}

export interface CaveMeta {
  /** World-space bounding box. */
  min: Vec3;
  max: Vec3;
  /** Visitor walkway as a closed-ish poly-line. */
  path: Vec3[];
  /** Visitor sample points with facing direction. */
  viewpoints: { pos: Vec3; look: Vec3; name: string }[];
  /** Pre-surveyed fixture mounts on rock / floor (used by the auto-layout tool). */
  sockets: { pos: Vec3; normal: Vec3; mount: string }[];
  /** Number of triangles in the rendered cave. */
  triangles: number;
  /** Number of vertices. */
  vertices: number;
}

export const GROUPS_FALLBACK = 'g-all';
