// 把项目里的灯具型号+布灯+排期转成 Worker 需要的 LampRuntime
import type { LampPlacement, LampRuntime, LuminaireModel, Project } from "../core/types";
import { defaultSpectrumFor } from "./spectrum";

/** 由 24 小时调光曲线算日亮灯时长与平均调光系数 */
export function scheduleStats(curve: number[] | undefined, defaultHours: number): { hours: number; avgDim: number } {
  if (!curve || curve.length !== 24) return { hours: defaultHours, avgDim: 1 };
  let on = 0,
    sum = 0;
  for (const v of curve) {
    if (v > 0.01) on++;
    sum += v;
  }
  return { hours: on, avgDim: on > 0 ? sum / on : 0 };
}

export function buildRuntimeLamps(project: Project): LampRuntime[] {
  const models = new Map(project.luminaires.map((m) => [m.id, m]));
  return project.lamps.map((lamp: LampPlacement) => {
    const model: LuminaireModel | undefined = models.get(lamp.modelId);
    const curve = lamp.scheduleOverride ?? project.schedules[lamp.zoneId];
    const { hours, avgDim } = scheduleStats(curve, project.algaeConfig.defaultHours);
    return {
      id: lamp.id,
      position: lamp.position,
      direction: lamp.direction,
      beamAngle: model?.beamAngle ?? 36,
      cutoffAngle: model?.cutoffAngle ?? (model?.beamAngle ?? 36) + 16,
      lumens: model?.lumens ?? 800,
      powerW: model?.powerW ?? 12,
      spectrum: model ? defaultSpectrumFor(model) : [],
      efficiency: lamp.efficiency,
      enabled: lamp.enabled,
      ies: model?.ies,
      dailyHours: hours,
      avgDim,
    };
  });
}

/** 日能耗 kWh（与 worker 口径一致，供时段页即时预览） */
export function estimateDailyEnergy(project: Project): number {
  const models = new Map(project.luminaires.map((m) => [m.id, m]));
  let wh = 0;
  for (const lamp of project.lamps) {
    if (!lamp.enabled) continue;
    const model = models.get(lamp.modelId);
    const curve = lamp.scheduleOverride ?? project.schedules[lamp.zoneId];
    const { hours, avgDim } = scheduleStats(curve, project.algaeConfig.defaultHours);
    wh += hours * avgDim * (model?.powerW ?? 0);
  }
  return wh / 1000;
}
