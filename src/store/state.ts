/**
 * Application controller: owns project state, the worker RPC, and the
 * debounced "recompute" fan-out that every page listens to.
 */
import type { CaveMesh } from '../test-cave/generateCave.ts';
import type { SurfaceSamples } from '../core/lightEngine.ts';
import type {
  AlgaeSettings,
  CableRun,
  Feature,
  LightGroup,
  LightInstance,
  LuminaireModel,
  ProjectData,
  Schedule,
  Zone,
  CaveMeta,
  InspectionRecord,
} from '../core/types.ts';
import type { AnalyzeResult, ScenePayload } from '../workers/calc.worker.ts';
import { loadProject, saveProject, putCache, getCache } from '../store/db.ts';
import { demoLights, demoRuns, newProject } from '../store/demo.ts';

export interface SceneData {
  mesh: CaveMesh;
  samples: SurfaceSamples;
  features: Feature[];
  meta: CaveMeta;
}

export type Listener = () => void;

export class AppState {
  project: ProjectData;
  scene: SceneData | null = null;
  result: AnalyzeResult | null = null;
  selectedLightId: string | null = null;
  selectedFeatureId: number | null = null;
  busy = false;
  lastError: string | null = null;
  /** Last frame-rate reading from the viewer. */
  fps = 0;
  progress = 0;
  progressLabel = '';
  /** Active page, for pages that only compute when visible. */
  activePage = 'cave';

  private worker: Worker;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners = new Set<Listener>();
  private statusListeners = new Set<(text: string, kind: string) => void>();
  private saveTimer: number | null = null;
  private dirtyLamps: number[] | null = null;
  private recomputeQueued = false;
  private autoSaving = false;
  targetTriangles = 300_000;
  sampleTarget = 20_000;

  constructor() {
    this.project = newProject();
    this.worker = new Worker(new URL('../workers/calc.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (ev) => this.onMessage(ev.data);
    this.worker.onerror = (e) => {
      this.lastError = e.message;
      this.setStatus('worker 错误: ' + e.message, 'warn');
    };
  }

  private setStatus(text: string, kind: string): void {
    for (const fn of this.statusListeners) fn(text, kind);
  }

  onStatus(fn: (text: string, kind: string) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(): void {
    for (const fn of this.listeners) fn();
  }

  private onMessage(msg: { id?: number; type?: string; ok?: boolean; result?: unknown; error?: string; phase?: string; ms?: number }): void {
    if (msg.type === 'progress') {
      this.progress = 0;
      this.setStatus(`生成洞穴中… ${msg.phase === 'scene' ? '' : ''}`, 'busy');
      this.emit();
      return;
    }
    if (msg.id === undefined) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error ?? '失败'));
  }

  private rpc<T>(op: string, payload: unknown, transfer: Transferable[] = []): Promise<T> {
    const id = ++this.seq;
    const scene: ScenePayload = {
      seed: this.project.caveSeed,
      targetTriangles: this.targetTriangles,
      sampleTarget: this.sampleTarget,
    };
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ id, op, scene, payload }, transfer);
    });
  }

  /* ----------------------------- persistence ----------------------------- */

  async restoreOrCreate(): Promise<void> {
    try {
      const list = await import('../store/db.ts').then((m) => m.listProjects());
      if (list.length && list[0].id) {
        const p = await loadProject(list[0].id);
        if (p) {
          this.project = p;
        }
      }
    } catch {
      // IndexedDB unavailable (private mode): run in memory.
    }
    if (!this.project.lights.length) {
      // Lights need the meta; fill after buildScene.
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(async () => {
      this.autoSaving = true;
      try {
        this.project.updatedAt = Date.now();
        const id = await saveProject(this.project);
        if (!this.project.id) this.project.id = id;
        this.setStatus(`已自动保存 ${new Date().toLocaleTimeString('zh-CN')}`, 'ok');
      } catch {
        this.setStatus('保存失败（浏览器存储不可用）', 'warn');
      }
      this.autoSaving = false;
    }, 900);
  }

  markDirty(opts: { lamps?: number[]; save?: boolean } = {}): void {
    if (opts.lamps) {
      this.dirtyLamps = [...(this.dirtyLamps ?? []), ...opts.lamps];
    } else {
      this.dirtyLamps = null;
    }
    if (opts.save !== false) this.scheduleSave();
    this.scheduleRecompute();
  }

  /* ----------------------------- scene ---------------------------------- */

  /** Replace the geometry with a scanned point cloud / OBJ. */
  async importCloud(text: string, name: string, voxel?: number): Promise<void> {
    this.setBusy(true, `解析 ${name}`);
    try {
      const res = await this.rpc<{
        triangles: number;
        vertices: number;
        points: number;
        source: string;
        sockets: number;
        mesh: {
          positions: Float32Array;
          normals: Float32Array;
          indices: Uint32Array;
          vertFeature: Uint16Array;
          triFeature: Int32Array;
          vertWetness: Float32Array;
          features: Feature[];
          meta: CaveMeta;
        };
        samples: SurfaceSamples;
      }>('import', { text, name, voxel });
      // Use the geometry that came back directly: re-issuing buildScene would
      // regenerate the procedural cave and throw the scan away.
      this.scene = {
        mesh: {
          positions: res.mesh.positions,
          normals: res.mesh.normals,
          indices: res.mesh.indices,
          vertFeature: res.mesh.vertFeature,
          triFeature: res.mesh.triFeature,
          vertWetness: res.mesh.vertWetness,
          features: res.mesh.features,
          meta: res.mesh.meta,
        },
        samples: res.samples,
        features: res.mesh.features,
        meta: res.mesh.meta,
      };
      this.imported = { name, points: res.points, triangles: res.triangles };
      // Scanned caves have their own sockets and walkway; re-seat the demo
      // fixtures so the analysis has something to light.
      this.project.lights = demoLights(res.mesh.meta, res.mesh.features);
      this.project.runs = demoRuns(res.mesh.meta);
      this.setStatus(
        `已导入 ${name}：${res.points.toLocaleString()} 点 → ${res.triangles.toLocaleString()} 面（${res.sockets} 个灯位候选）`,
        'ok',
      );
      this.emit();
      await this.recompute();
    } catch (e) {
      this.lastError = (e as Error).message;
      this.setStatus('导入失败: ' + this.lastError, 'warn');
      throw e;
    } finally {
      this.setBusy(false);
    }
  }

  async clearImport(): Promise<void> {
    await this.rpc('clearImport', {});
    this.imported = null;
    this.project.lights = [];
    await this.buildScene();
    this.setStatus('已切回程序生成的测试洞穴', 'ok');
  }

  imported: { name: string; points: number; triangles: number } | null = null;

  /** Signature of everything that determines the generated geometry. */
  private sceneSignature(): string {
    return `${this.project.caveSeed}:${this.targetTriangles}:${this.sampleTarget}:${this.imported ? 'imported' : 'proc'}`;
  }

  private lastSceneSignature = '';

  async buildScene(rebuildLights = true, force = false): Promise<void> {
    const sig = this.sceneSignature();
    if (!force && this.scene && this.lastSceneSignature === sig) {
      // Nothing that affects geometry changed; just re-run the analysis.
      await this.recompute();
      return;
    }
    this.setBusy(true, '生成洞穴几何');
    const t0 = performance.now();
    const res = await this.rpc<{
      positions: Float32Array;
      normals: Float32Array;
      indices: Uint32Array;
      vertFeature: Uint16Array;
      triFeature: Int32Array;
      vertWetness: Float32Array;
      features: Feature[];
      meta: CaveMeta;
      samples: SurfaceSamples;
    }>('buildScene', {});
    const mesh: CaveMesh = {
      positions: res.positions,
      normals: res.normals,
      indices: res.indices,
      triFeature: res.triFeature,
      vertFeature: res.vertFeature,
      vertWetness: res.vertWetness,
      features: res.features,
      meta: res.meta,
    };
    this.scene = {
      mesh,
      samples: res.samples,
      features: res.features,
      meta: res.meta,
    };
    if (!this.project.lights.length) {
      this.project.lights = demoLights(res.meta);
      this.project.runs = demoRuns(res.meta);
    }
    if (!this.project.runs.length) this.project.runs = demoRuns(res.meta);
    this.lastSceneSignature = sig;
    this.setStatus(`洞穴 ${res.meta.triangles.toLocaleString()} 面 已生成 (${Math.round(performance.now() - t0)} ms)`, 'ok');
    this.setBusy(false);
    this.emit();
    await this.recompute();
  }

  /* ----------------------------- analysis -------------------------------- */

  scheduleRecompute(lamps?: number[]): void {
    if (lamps) this.dirtyLamps = [...(this.dirtyLamps ?? []), ...lamps];
    if (this.recomputeQueued) return;
    this.recomputeQueued = true;
    // Microtask + rAF: coalesce rapid drags into one bake.
    requestAnimationFrame(() => {
      this.recomputeQueued = false;
      void this.recompute();
    });
  }

  async recompute(): Promise<void> {
    if (!this.scene) return;
    const dirty = this.dirtyLamps;
    this.dirtyLamps = null;
    const schedule = this.activeSchedule();
    this.setBusy(true, dirty ? '重算改动的灯具' : '重算光照与藻类风险');
    const t0 = performance.now();
    try {
      const res = await this.rpc<AnalyzeResult>('analyze', {
        models: this.project.models,
        lights: this.project.lights,
        groups: this.project.groups,
        zones: this.project.zones,
        waves: this.project.waves,
        schedule,
        algae: this.project.algae,
        cave: { tempC: 15.5, rh: 0.94 },
        dirtyLamps: dirty ?? undefined,
        sampleTarget: this.sampleTarget,
      });
      this.result = res;
      if (res.samples.pos.length) {
        this.scene.samples = {
          count: res.samples.count,
          pos: res.samples.pos,
          nrm: this.scene.samples?.nrm ?? new Float32Array(res.samples.count * 3),
          feature: res.samples.feature,
          wetness: this.scene.samples?.wetness ?? new Float32Array(res.samples.count),
          area: this.scene.samples?.area ?? new Float32Array(res.samples.count),
        };
      }
      const ms = Math.round(performance.now() - t0);
      const over = countOver(res.band);
      this.setStatus(
        `重算完成 ${ms} ms · 直射 ${res.timings.directMs.toFixed(0)} ms · 藻类超标点 ${over} 个`,
        over > 0 ? 'warn' : 'ok',
      );
      this.scheduleSave();
      this.emit();
    } catch (e) {
      this.lastError = (e as Error).message;
      this.setStatus('计算失败: ' + this.lastError, 'warn');
    } finally {
      this.setBusy(false);
    }
  }

  setBusy(b: boolean, label = ''): void {
    this.busy = b;
    this.progressLabel = label;
    this.emit();
  }

  /* ----------------------------- accessors ------------------------------- */

  activeSchedule(): Schedule {
    return (
      this.project.schedules.find((s) => s.id === this.project.activeScheduleId) ??
      this.project.schedules[0]
    );
  }

  modelFor(l: LightInstance): LuminaireModel | undefined {
    return this.project.models.find((m) => m.id === l.modelId);
  }

  groupFor(l: LightInstance): LightGroup | undefined {
    return this.project.groups.find((g) => g.id === l.groupId);
  }

  zoneFor(l: LightInstance): Zone | undefined {
    return this.project.zones.find((z) => z.id === l.zoneId);
  }

  lightById(id: string | null): LightInstance | undefined {
    if (!id) return undefined;
    return this.project.lights.find((l) => l.id === id);
  }

  get inspections(): InspectionRecord[] {
    return this.project.inspections;
  }

  updateLight(id: string, patch: Partial<LightInstance>, rebake = true): void {
    const l = this.project.lights.find((x) => x.id === id);
    if (!l) return;
    Object.assign(l, patch);
    const idx = this.project.lights.findIndex((x) => x.id === id);
    this.markDirty({ lamps: rebake ? [idx] : undefined, save: true });
    this.emit();
  }

  updateModel(id: string, patch: Partial<LuminaireModel>): void {
    const m = this.project.models.find((x) => x.id === id);
    if (!m) return;
    Object.assign(m, patch);
    const affected = this.project.lights
      .map((l, i) => (l.modelId === id ? i : -1))
      .filter((i) => i >= 0);
    this.markDirty({ lamps: affected, save: true });
    this.emit();
  }

  addLight(l: LightInstance): void {
    this.project.lights.push(l);
    this.markDirty({ save: true });
    this.emit();
  }

  removeLight(id: string): void {
    const i = this.project.lights.findIndex((l) => l.id === id);
    if (i < 0) return;
    this.project.lights.splice(i, 1);
    this.selectedLightId = null;
    // Any index-based cache is now stale; force a full direct re-bake.
    this.markDirty({ save: true });
    this.emit();
  }

  updateAlgae(patch: Partial<AlgaeSettings>): void {
    Object.assign(this.project.algae, patch);
    this.markDirty({ save: true });
  }

  updateSchedule(mut: (s: Schedule) => void): void {
    mut(this.activeSchedule());
    this.markDirty({ save: true });
    this.emit();
  }

  setRuns(runs: CableRun[]): void {
    this.project.runs = runs;
    this.scheduleSave();
    this.emit();
  }

  select(id: string | null): void {
    this.selectedLightId = id;
    this.emit();
  }

  async exportJson(): Promise<string> {
    return JSON.stringify(this.project, null, 2);
  }

  get workerError(): string | null {
    return this.lastError;
  }
}

function countOver(band: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < band.length; i++) if (band[i] === 3) n++;
  return n;
}

void putCache;
void getCache;
