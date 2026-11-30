// Web Worker：藻类 DLI 与眩光计算。常驻每 patch×每 lamp 的贡献缓存，
// 灯位/时段变更时只重算受影响灯，实现“改完马上重算”。
import type {
  AlgaeConfig,
  AlgaeResult,
  LampRuntime,
  PatchResult,
  SurfacePatch,
  WorkerRequest,
  WorkerResponse,
} from "../core/types";
import { computeGlare, lampToPatch } from "./photometry";

interface CachedContrib {
  lux: number;
  par: number;
}

let lastPatchCount = -1;
/** key=`${patchId}|${lampId}` → 该灯对该片的几何贡献（不含时段） */
const contribCache = new Map<string, CachedContrib>();
let lastLampIds = new Set<string>();

function post(msg: WorkerResponse): void {
  (self as unknown as Worker).postMessage(msg);
}

function cacheKey(patchId: number, lampId: string): string {
  return `${patchId}|${lampId}`;
}

/** 重算指定灯集合对所有 patch 的几何贡献并写缓存；onlyLampIds 为 null 表示全量 */
function rebuildCache(
  lamps: LampRuntime[],
  patches: SurfacePatch[],
  visibility: Record<number, string[]> | undefined,
  onlyLampIds: Set<string> | null,
  reqId: number
): void {
  const scopedLamps = onlyLampIds ? lamps.filter((l) => onlyLampIds.has(l.id)) : lamps;
  const total = patches.length * Math.max(1, scopedLamps.length);
  let done = 0;
  const batch = Math.max(1, Math.floor(patches.length / 30));

  if (onlyLampIds) {
    for (const key of contribCache.keys()) {
      const lampId = key.slice(key.indexOf("|") + 1);
      if (onlyLampIds.has(lampId)) contribCache.delete(key);
    }
  }

  for (let pi = 0; pi < patches.length; pi++) {
    const patch = patches[pi];
    const visible = visibility ? new Set(visibility[patch.id] ?? []) : null;
    for (const lamp of scopedLamps) {
      if (!lamp.enabled) {
        contribCache.delete(cacheKey(patch.id, lamp.id));
        continue;
      }
      if (visible && !visible.has(lamp.id)) {
        contribCache.delete(cacheKey(patch.id, lamp.id));
        continue;
      }
      const c = lampToPatch(lamp, patch);
      if (c.lux > 0) contribCache.set(cacheKey(patch.id, lamp.id), { lux: c.lux, par: c.par });
      else contribCache.delete(cacheKey(patch.id, lamp.id));
    }
    done += scopedLamps.length;
    if (pi % batch === 0 || pi === patches.length - 1) {
      post({ type: "progress", reqId, done, total });
    }
  }
}

/** 从缓存汇总（时段变化时只跑这一步，无几何重算，毫秒级） */
function summarizeFromCache(
  lamps: LampRuntime[],
  patches: SurfacePatch[],
  config: AlgaeConfig
): Pick<AlgaeResult, "patches" | "stats" | "lampContribution"> {
  const out: PatchResult[] = new Array(patches.length);
  const lampTotal = new Map<string, number>();
  let safe = 0,
    warn = 0,
    danger = 0,
    maxDLI = 0,
    sumDLI = 0;

  for (let pi = 0; pi < patches.length; pi++) {
    const patch = patches[pi];
    let lux = 0,
      dli = 0,
      parNow = 0;
    const perLampDli = new Map<string, number>();
    for (const lamp of lamps) {
      const c = contribCache.get(cacheKey(patch.id, lamp.id));
      if (!c) continue;
      lux += c.lux * lamp.avgDim;
      parNow += c.par * lamp.avgDim;
      const d = (c.par * lamp.avgDim * 3600 * lamp.dailyHours) / 1e6;
      dli += d;
      perLampDli.set(lamp.id, (perLampDli.get(lamp.id) ?? 0) + d);
    }
    let dominant: string | undefined;
    let best = 0;
    for (const [id, v] of perLampDli) if (v > best) {
      best = v;
      dominant = id;
    }
    const risk: PatchResult["risk"] =
      dli >= config.dangerDLI ? "danger" : dli >= config.warnDLI ? "warn" : "safe";
    if (risk === "danger") danger++;
    else if (risk === "warn") warn++;
    else safe++;
    maxDLI = Math.max(maxDLI, dli);
    sumDLI += dli;
    out[pi] = { patchId: patch.id, lux, dli, par: parNow, risk, dominantLamp: dominant };
    if (dominant) lampTotal.set(dominant, (lampTotal.get(dominant) ?? 0) + (perLampDli.get(dominant) ?? 0));
  }

  const lampContribution: Record<string, number> = {};
  for (const [id, v] of lampTotal) lampContribution[id] = v;
  return {
    patches: out,
    lampContribution,
    stats: { safe, warn, danger, maxDLI, avgDLI: patches.length ? sumDLI / patches.length : 0 },
  };
}

function handleAlgae(req: Extract<WorkerRequest, { type: "compute" }>): void {
  const { reqId, lamps, patches, config, visibility, changedLampIds } = req;

  const currentIds = new Set(lamps.map((l) => l.id));
  const removed = [...lastLampIds].filter((id) => !currentIds.has(id));
  const canIncrement =
    !!changedLampIds && changedLampIds.length > 0 && contribCache.size > 0 && patches.length === lastPatchCount;

  if (canIncrement) {
    const set = new Set(changedLampIds);
    removed.forEach((id) => set.add(id));
    rebuildCache(lamps, patches, visibility, set, reqId);
  } else {
    contribCache.clear();
    rebuildCache(lamps, patches, visibility, null, reqId);
  }
  lastLampIds = currentIds;
  lastPatchCount = patches.length;

  const summary = summarizeFromCache(lamps, patches, config);
  const dailyEnergyKwh =
    lamps.reduce((sum, l) => sum + (l.enabled ? l.dailyHours * l.avgDim * l.powerW : 0), 0) / 1000;

  post({
    type: "algae",
    reqId,
    result: {
      version: reqId,
      computedAt: Date.now(),
      ...summary,
      dailyEnergyKwh,
    },
  });
}

function handleGlare(req: Extract<WorkerRequest, { type: "glare" }>): void {
  const result = computeGlare(req.viewpoints, req.lamps, req.visibility);
  post({ type: "glare", reqId: req.reqId, result });
}

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.type === "compute") handleAlgae(msg);
    else if (msg.type === "glare") handleGlare(msg);
  } catch (err) {
    post({ type: "error", reqId: msg.reqId, message: err instanceof Error ? err.message : String(err) });
  }
};
