/** Demo project: lamp library, zones, schedule and 38 fixtures in the test cave. */
import type {
  AlgaeSettings,
  CableRun,
  LightGroup,
  LightInstance,
  LuminaireModel,
  PhotometricSettings,
  ProjectData,
  Schedule,
  TourWave,
  Zone,
} from '../core/types.ts';
import { spineAt } from '../test-cave/generateCave.ts';
import type { CaveMeta, Feature } from '../core/types.ts';

export const DEMO_MODELS: LuminaireModel[] = [
  {
    id: 'mdl-spot24',
    name: '窄光束投射灯 24°',
    manufacturer: '演示灯具厂',
    beamAngle: 24,
    fieldAngle: 48,
    cct: 2600,
    lumens: 4200,
    watts: 32,
    duv: 0,
    spectralType: 'warm-white',
    notes: '钟乳石重点照明，2.6m 处照度约 180lx',
  },
  {
    id: 'mdl-wallwash',
    name: '非对称洗墙灯',
    manufacturer: '演示灯具厂',
    beamAngle: 44,
    fieldAngle: 82,
    cct: 3000,
    lumens: 3200,
    watts: 30,
    duv: 0,
    spectralType: 'neutral-white',
    notes: '石幔/流石坝洗墙，光斑上锐下散',
  },
  {
    id: 'mdl-amber',
    name: '琥珀窄带漫光灯 590nm',
    manufacturer: '演示灯具厂',
    beamAngle: 60,
    fieldAngle: 110,
    cct: 2200,
    lumens: 1600,
    watts: 18,
    duv: 0,
    spectralType: 'amber',
    notes: '防藻方案：590nm 窄带，叶绿素吸收率低',
  },
  {
    id: 'mdl-teal',
    name: '青蓝点景灯 500nm',
    manufacturer: '演示灯具厂',
    beamAngle: 36,
    fieldAngle: 64,
    cct: 5000,
    lumens: 1200,
    watts: 14,
    duv: 0,
    spectralType: 'gobo-teal',
    notes: '水潭倒影点缀，需控制投射时间',
  },
  {
    id: 'mdl-ground',
    name: '埋地灯 36° (防眩格栅)',
    manufacturer: '演示灯具厂',
    beamAngle: 36,
    fieldAngle: 60,
    cct: 3000,
    lumens: 3600,
    watts: 28,
    duv: 0,
    spectralType: 'warm-white',
    notes: '步道两侧上照，配蜂窝格栅',
  },
  {
    id: 'mdl-uv',
    name: '诱藻紫 455nm (试验)',
    manufacturer: '演示灯具厂',
    beamAngle: 60,
    fieldAngle: 110,
    cct: 8000,
    lumens: 400,
    watts: 8,
    duv: 0,
    spectralType: 'uv-trap',
    notes: '对照组：蓝紫光对藻类最不友好，仅用于验证风险模型',
  },
];

export const DEMO_GROUPS: LightGroup[] = [
  { id: 'g-entry', name: '入口大厅', color: '#e8b13f' },
  { id: 'g-narrow', name: '窄道', color: '#7fb3e8' },
  { id: 'g-hall', name: '主厅', color: '#e87fb3' },
  { id: 'g-gallery', name: '出口廊道', color: '#7fe8b3' },
];

export const DEMO_ZONES: Zone[] = [
  { id: 'z-entry', name: '入口大厅', pathFrom: 0, pathTo: 24, tourOffset: 0, color: '#e8b13f', dwellMin: 3, dwellSec: 60 },
  { id: 'z-narrow', name: '窄道', pathFrom: 24, pathTo: 38, tourOffset: 60, color: '#7fb3e8', dwellMin: 1, dwellSec: 20 },
  { id: 'z-hall', name: '主厅', pathFrom: 38, pathTo: 68, tourOffset: 120, color: '#e87fb3', dwellMin: 8, dwellSec: 180 },
  { id: 'z-gallery', name: '出口廊道', pathFrom: 68, pathTo: 96, tourOffset: 240, color: '#7fe8b3', dwellMin: 2, dwellSec: 40 },
];

export const DEMO_WAVES: TourWave[] = [
  { atMinute: 30, groupSize: 18, pace: 0.55 },
  { atMinute: 75, groupSize: 25, pace: 0.65 },
  { atMinute: 130, groupSize: 15, pace: 0.5 },
  { atMinute: 200, groupSize: 22, pace: 0.6 },
  { atMinute: 280, groupSize: 12, pace: 0.7 },
  { atMinute: 355, groupSize: 20, pace: 0.55 },
];

export const DEMO_SCHEDULE: Schedule = {
  id: 'sch-weekday',
  name: '平日 · 分段追光',
  dayKind: 'weekday',
  openMinute: 9 * 60,
  closeMinute: 17 * 60,
  slots: [
    { start: 9 * 60, end: 9 * 60 + 25, groupId: '*', level: 0.25 },
    { start: 9 * 60 + 25, end: 16 * 60, groupId: '*', level: 0.9 },
    { start: 16 * 60, end: 16 * 60 + 40, groupId: '*', level: 0.6 },
    { start: 16 * 60 + 40, end: 17 * 60, groupId: '*', level: 0.3 },
  ],
};

export const DEMO_PHOTOMETRY: PhotometricSettings = {
  rockReflectance: 0.32,
  hazeDensity: 0.02,
  wetGloss: 0.65,
};

export const DEMO_ALGAE: AlgaeSettings = {
  threshold: 0.35,
  photoPeriodHours: 7.2,
  safetyFactor: 1,
  refTempC: 16,
};

/**
 * Place ~38 fixtures on the surveyed sockets, aiming the spots at the nearest
 * ornament and keeping the walkway lamps aimed away from eye level.
 */
export function demoLights(meta: CaveMeta, features: Feature[] = []): LightInstance[] {
  const lights: LightInstance[] = [];
  const sockets = meta.sockets;
  const n = sockets.length;
  for (let i = 0; i < n; i++) {
    const s = sockets[i];
    const t = i / Math.max(1, n - 1);
    const pathIdx = Math.min(meta.path.length - 1, Math.round(t * (meta.path.length - 1)));
    const walk = meta.path[pathIdx];
    const zone = t < 0.24 ? DEMO_ZONES[0] : t < 0.4 ? DEMO_ZONES[1] : t < 0.7 ? DEMO_ZONES[2] : DEMO_ZONES[3];
    const groupId = zone.id.replace('z-', 'g-');
    // Model mix: mostly spots + some ambers to keep doses down.
    const roll = (i * 37) % 100;
    const modelId =
      roll < 40 ? 'mdl-spot24' : roll < 62 ? 'mdl-wallwash' : roll < 82 ? 'mdl-amber' : roll < 93 ? 'mdl-ground' : 'mdl-teal';
    // Aim at the nearest ornament tip, else at the opposite wall.
    const aim = ornamentAim(meta, s.pos, i, features);
    const dir = normalize([aim[0] - s.pos[0], aim[1] - s.pos[1], aim[2] - s.pos[2]]);
    // Ground lamps sweep up the wall; clip lamps aim inward.
    const level = 0.92 + ((i * 13) % 10) * 0.008;
    lights.push({
      id: 'lamp-' + String(i + 1).padStart(2, '0'),
      modelId,
      pos: s.pos,
      dir,
      mount: (s.mount as LightInstance['mount']) ?? 'clip',
      level,
      label: `L${String(i + 1).padStart(2, '0')}`,
      groupId,
      zoneId: zone.id,
      runId: i < 20 ? 'run-trunk' : 'run-branch',
      enabled: true,
    });
    void walk;
  }
  return lights;
}

function normalize(v: number[]): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/**
 * Aim heuristic: the ornament whose tip is closest in front of the fixture,
 * else the wall across the passage at fixture height + 1.2 m.
 */
function ornamentAim(
  meta: CaveMeta,
  pos: [number, number, number],
  seed: number,
  features: Feature[],
): [number, number, number] {
  // Where is the walkway relative to this fixture? Aiming at whatever ornament
  // is nearest sounds right and is exactly wrong: in a cave the nearest
  // stalactite often hangs directly over the visitor path, so "light the
  // ornament" turns into "shine a 4200 lm spot at eye level".
  const path = meta.path;
  let nearest = 0;
  let nd = Infinity;
  for (let i = 0; i < path.length; i++) {
    const d = (path[i][0] - pos[0]) ** 2 + (path[i][2] - pos[2]) ** 2;
    if (d < nd) {
      nd = d;
      nearest = i;
    }
  }
  const along = path[Math.min(path.length - 1, nearest + 4)] ?? path[nearest];
  const pathDir = normalize([along[0] - pos[0], 0, along[2] - pos[2]]);
  // Candidate aim directions must stay outside a 35° cone around the walkway.
  const minPathAngle = Math.cos((35 * Math.PI) / 180);

  const wanted = new Set(['stalactite', 'curtain', 'stalagmite', 'column', 'flowstone']);
  let best: [number, number, number] | null = null;
  let bestScore = -Infinity;
  for (const f of features) {
    if (!wanted.has(f.kind) || !f.centroid) continue;
    const c = f.centroid;
    const d = normalize([c[0] - pos[0], c[1] - pos[1], c[2] - pos[2]]);
    const toPath = d[0] * pathDir[0] + d[2] * pathDir[2];
    if (toPath > minPathAngle) continue; // points at the visitors — skip
    const dist2 = (c[0] - pos[0]) ** 2 + (c[1] - pos[1]) ** 2 + (c[2] - pos[2]) ** 2;
    if (dist2 < 1.5 || dist2 > 20 * 20) continue;
    // Prefer ornaments just above the fixture, then the nearest.
    const up = Math.max(0, d[1]);
    const score = -Math.sqrt(dist2) + up * 6;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  if (best && bestScore > -12) {
    const jitter = 0.2;
    return [
      best[0] + Math.sin(seed * 2.1) * jitter,
      best[1] + ((seed % 3) - 1) * jitter,
      best[2] + Math.cos(seed * 1.7) * jitter,
    ];
  }
  // Fallback: wash the wall across the passage, 2.5 m away and 1.2 m up.
  const side = normalize([-pathDir[2], 0, pathDir[0]]);
  const sgn = seed % 2 === 0 ? 1 : -1;
  return [pos[0] + side[0] * 2.5 * sgn, pos[1] + 1.2, pos[2] + side[2] * 2.5 * sgn];
}

export function demoRuns(meta: CaveMeta): CableRun[] {
  const pts = meta.path.filter((_, i) => i % 6 === 0);
  return [
    {
      id: 'run-trunk',
      name: '主干线槽 (入口 → 主厅)',
      points: pts.slice(0, Math.ceil(pts.length * 0.6)),
      lift: 0.35,
      visible: true,
    },
    {
      id: 'run-branch',
      name: '支线线槽 (主厅 → 出口)',
      points: pts.slice(Math.floor(pts.length * 0.55)),
      lift: 0.35,
      visible: true,
    },
  ];
}

export function newProject(caveSeed = 20261130): ProjectData {
  return {
    name: '青龙洞 · 灯光改造方案',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    caveSeed,
    models: JSON.parse(JSON.stringify(DEMO_MODELS)),
    lights: [],
    groups: JSON.parse(JSON.stringify(DEMO_GROUPS)),
    zones: JSON.parse(JSON.stringify(DEMO_ZONES)),
    waves: JSON.parse(JSON.stringify(DEMO_WAVES)),
    runs: [],
    schedules: [JSON.parse(JSON.stringify(DEMO_SCHEDULE))],
    activeScheduleId: DEMO_SCHEDULE.id,
    photometry: { ...DEMO_PHOTOMETRY },
    algae: { ...DEMO_ALGAE },
    inspections: [],
  };
}
