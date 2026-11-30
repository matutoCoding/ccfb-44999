// 应用级会话状态：引擎单例、当前洞穴、藻类结果、计算编排（去抖增量重算）
import type { AlgaeResult, CaveModel, GlareResult, MeshData, SurfacePatch, Vec3 } from "../core/types";
import { CaveEngine } from "../babylon/CaveEngine";
import { loadCaveGeometry, loadCaveModel, loadCavePatches } from "../cave/caveRepo";
import { buildRuntimeLamps } from "../light/runtime";
import { calcClient } from "../light/workerClient";
import { store } from "../core/store";
import { angleBetween, norm, sub, samplePolyline } from "../core/vecmath";
import type { GlareViewpoint } from "../core/types";

type Listener = () => void;

class AppSession {
  engine: CaveEngine | null = null;
  cave: CaveModel | null = null;
  private meshData: MeshData | null = null;
  private patches: SurfacePatch[] = [];
  algae: AlgaeResult | null = null;
  glare: GlareResult | null = null;
  computing = false;
  computeProgress = 0;
  /** 可见性：patchId → 无遮挡灯 id 列表 */
  visibility: Record<number, string[]> = {};
  /** 是否启用射线遮挡细化（默认关，纯几何结果对藻类风险偏保守） */
  occlusionEnabled = false;
  private listeners = new Set<Listener>();
  private recomputeTimer: number | null = null;
  private lastChangedLamps: string[] = [];

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  initEngine(canvas: HTMLCanvasElement): CaveEngine {
    if (this.engine) return this.engine;
    this.engine = new CaveEngine(canvas);
    return this.engine;
  }

  async loadCave(caveId: string): Promise<void> {
    const model = await loadCaveModel(caveId);
    if (!model) throw new Error("洞穴不存在: " + caveId);
    this.cave = model;
    this.meshData = await loadCaveGeometry(model);
    this.patches = await loadCavePatches(model);
    this.engine?.loadCave(this.meshData);
    this.algae = null;
    // 默认不做射线遮挡：纯几何结果立即产出，且对藻类风险偏保守（不会漏报）。
    // 精确遮挡作为可选细化，由用户在藻类页显式开启（见 refineVisibilityWithRaycast）。
    this.visibility = {};
    this.occlusionEnabled = false;
    this.emit();
    this.invalidateLamps([]);
  }

  get surfacePatches(): SurfacePatch[] {
    return this.patches;
  }

  get mesh(): MeshData | null {
    return this.meshData;
  }

  /** 标记某几盏灯发生几何变更（位置/朝向/型号/删除），触发增量重算 */
  invalidateLamps(changedLampIds: string[] = []): void {
    this.lastChangedLamps = [...new Set([...this.lastChangedLamps, ...changedLampIds])];
    if (this.recomputeTimer !== null) clearTimeout(this.recomputeTimer);
    this.recomputeTimer = window.setTimeout(() => {
      this.recomputeTimer = null;
      void this.recompute();
    }, 180);
  }

  /** 时段/调光变化：几何缓存不动，只让 worker 重新汇总（毫秒级） */
  invalidateSchedule(): void {
    this.lastChangedLamps = [];
    if (this.recomputeTimer !== null) clearTimeout(this.recomputeTimer);
    this.recomputeTimer = window.setTimeout(() => {
      this.recomputeTimer = null;
      void this.recompute(true);
    }, 120);
  }

  private async recompute(scheduleOnly = false): Promise<void> {
    if (!this.cave || this.patches.length === 0) return;
    this.computing = true;
    this.computeProgress = 0;
    this.emit();
    try {
      const lamps = buildRuntimeLamps(store.project);
      const changed = scheduleOnly ? [] : this.lastChangedLamps;
      // 仅在显式开启遮挡且已算出可见性时才传入，否则 worker 按全可见处理（保守口径，不漏报风险）
      const visibilityArg = this.occlusionEnabled && Object.keys(this.visibility).length > 0 ? this.visibility : undefined;
      const result = await calcClient.computeAlgae(
        lamps,
        this.patches,
        store.project.algaeConfig,
        visibilityArg,
        {
          changedLampIds: changed,
          onProgress: (done, total) => {
            this.computeProgress = total > 0 ? done / total : 0;
            this.emit();
          },
        }
      );
      this.algae = result;
      this.lastChangedLamps = [];
      this.engine?.applyHeatmap(result, this.patches);
      this.emit();
    } catch (err) {
      console.error("藻类计算失败", err);
    } finally {
      this.computing = false;
      this.computeProgress = 1;
      this.emit();
    }
  }

  /**
   * 可选的射线遮挡细化：对每 patch 向附近灯发射线，被洞壁挡住则剔除。
   * 软件渲染或极大网格下可能较慢，带预算保护；完成后开启遮挡并重算藻类。
   */
  async refineVisibilityWithRaycast(onProgress?: (done: number, total: number) => void): Promise<void> {
    if (!this.engine || this.patches.length === 0) return;
    const vis = await this.runVisibility(onProgress);
    this.visibility = vis;
    this.occlusionEnabled = true;
    this.invalidateLamps([]);
  }

  /** 关闭遮挡细化，回到纯几何（保守）口径并立即重算 */
  disableOcclusion(): void {
    this.occlusionEnabled = false;
    this.visibility = {};
    this.invalidateLamps([]);
  }

  /** 主线程 raycast 可见性：对每 patch 向每盏灯发射线，被洞壁挡住则剔除 */
  async runVisibility(onProgress?: (done: number, total: number) => void): Promise<Record<number, string[]>> {
    if (!this.engine || this.patches.length === 0) return {};
    const lamps = buildRuntimeLamps(store.project).filter((l) => l.enabled);
    const allIds = lamps.map((l) => l.id);
    const vis: Record<number, string[]> = {};
    const chunk = 12;
    const startedAt = performance.now();
    const budgetMs = 15000; // 超时后剩余 patch 降级为全可见，保证不卡死
    let processed = 0;
    let timedOut = false;
    for (let i = 0; i < this.patches.length; i += chunk) {
      if (performance.now() - startedAt > budgetMs) {
        timedOut = true;
        break;
      }
      for (const patch of this.patches.slice(i, i + chunk)) {
        const visible: string[] = [];
        for (const lamp of lamps) {
          // 距离粗筛：22m 外的灯对该表面贡献可忽略，直接不参与
          const dx = lamp.position.x - patch.center.x;
          const dy = lamp.position.y - patch.center.y;
          const dz = lamp.position.z - patch.center.z;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 > 484) continue;
          if (this.isVisible(patch, lamp.position)) visible.push(lamp.id);
        }
        vis[patch.id] = visible;
        processed++;
      }
      onProgress?.(processed, this.patches.length);
      // 每个 chunk 让出主线程，避免卡渲染
      await new Promise((r) => setTimeout(r, 0));
    }
    if (timedOut) {
      // 降级：未处理的 patch 视为所有灯可见（偏保守，不会漏算风险）
      for (const patch of this.patches) if (!(patch.id in vis)) vis[patch.id] = [...allIds];
      console.warn(`[visibility] raycast 预算耗尽，已处理 ${processed}/${this.patches.length} 片，其余降级为全可见`);
    }
    return vis;
  }

  private isVisible(patch: SurfacePatch, to: Vec3): boolean {
    if (!this.engine) return true;
    // 起点沿表面法线向内偏移，避免射线在自身三角形上自交
    const from: Vec3 = {
      x: patch.center.x - patch.normal.x * 0.35,
      y: patch.center.y - patch.normal.y * 0.35,
      z: patch.center.z - patch.normal.z * 0.35,
    };
    const delta = sub(to, from);
    const dist = Math.hypot(delta.x, delta.y, delta.z);
    if (dist < 0.6) return true;
    const dir = norm(delta);
    const hit = this.engine.raycast(from, dir, dist);
    if (!hit) return true;
    // 命中点离起点或离灯都太近 → 自交/灯位附近表面，不算遮挡
    return hit.distance < 0.6 || dist - hit.distance < 0.5;
  }

  /** 眩光：沿游步道每 2m 一个视点 */
  async computeWalkthroughGlare(): Promise<GlareResult> {
    if (!this.cave) throw new Error("请先生成或导入洞穴");
    const points = samplePolyline(this.cave.walkway, 2);
    const viewpoints: GlareViewpoint[] = points.slice(0, -1).map((p, i) => {
      const next = points[i + 1];
      return {
        id: i,
        position: { x: p.x, y: p.y + 1.6, z: p.z },
        lookDir: norm(sub(next, p)),
        fovDeg: 72,
      };
    });
    // 视点可见性（沿视线方向的灯才参与）
    const lamps = buildRuntimeLamps(store.project).filter((l) => l.enabled);
    const vis: Record<number, string[]> = {};
    for (const vp of viewpoints) {
      vis[vp.id] = lamps
        .filter((l) => angleBetween(norm(sub(l.position, vp.position)), vp.lookDir) < 70)
        .map((l) => l.id);
    }
    this.glare = await calcClient.computeGlare(viewpoints, lamps, vis);
    this.emit();
    return this.glare;
  }

  get walkthroughViewpoints(): Vec3[] {
    return this.cave ? samplePolyline(this.cave.walkway, 2).map((p) => ({ x: p.x, y: p.y + 1.6, z: p.z })) : [];
  }
}

export const session = new AppSession();
