// viewport 初始化与跨页面共享的渲染工具
import { CaveEngine } from "../babylon/CaveEngine";
import { session } from "./session";
import { store } from "../core/store";

let engine: CaveEngine | null = null;

export function initViewport(canvas: HTMLCanvasElement): CaveEngine {
  engine = session.initEngine(canvas);
  window.addEventListener("resize", () => engine?.engine.resize());
  return engine;
}

export function getEngine(): CaveEngine {
  if (!engine) throw new Error("引擎尚未初始化");
  return engine;
}

/** 把项目当前布灯同步到场景 */
export function syncSceneLamps(): void {
  if (!engine) return;
  const modelMap = new Map(store.project.luminaires.map((m) => [m.id, m]));
  engine.syncLamps(
    store.project.lamps.map((placement) => ({
      placement,
      model: modelMap.get(placement.modelId),
    }))
  );
  engine.syncConduits(store.project.conduits);
}

export function togglePanel(hidden: boolean): void {
  document.body.classList.toggle("panel-hidden", hidden);
  setTimeout(() => engine?.engine.resize(), 60);
}
