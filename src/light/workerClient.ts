// 主线程侧 Worker 客户端：排队、去抖、进度回调
import type {
  AlgaeConfig,
  AlgaeResult,
  GlareResult,
  GlareViewpoint,
  LampRuntime,
  SurfacePatch,
  WorkerResponse,
} from "../core/types";
import CalcWorker from "./calc.worker.ts?worker";

export interface ComputeOptions {
  onProgress?: (done: number, total: number) => void;
  changedLampIds?: string[];
}

class CalcClient {
  private worker: Worker | null = null;
  private reqId = 0;
  private pending = new Map<number, { resolve: (r: unknown) => void; reject: (e: Error) => void; onProgress?: (d: number, t: number) => void }>();

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const w = new CalcWorker();
    w.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data;
      const entry = this.pending.get(msg.reqId);
      if (!entry) return;
      if (msg.type === "progress") entry.onProgress?.(msg.done, msg.total);
      else if (msg.type === "error") {
        entry.reject(new Error(msg.message));
        this.pending.delete(msg.reqId);
      } else {
        entry.resolve(msg.type === "algae" ? msg.result : msg.result);
        this.pending.delete(msg.reqId);
      }
    };
    w.onerror = (ev) => {
      for (const [, entry] of this.pending) entry.reject(new Error(ev.message));
      this.pending.clear();
    };
    this.worker = w;
    return w;
  }

  computeAlgae(
    lamps: LampRuntime[],
    patches: SurfacePatch[],
    config: AlgaeConfig,
    visibility: Record<number, string[]> | undefined,
    opts: ComputeOptions = {}
  ): Promise<AlgaeResult> {
    const reqId = ++this.reqId;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, {
        resolve: resolve as (r: unknown) => void,
        reject,
        onProgress: opts.onProgress,
      });
      this.ensure().postMessage({
        type: "compute",
        reqId,
        lamps,
        patches,
        config,
        visibility,
        changedLampIds: opts.changedLampIds,
      });
    });
  }

  computeGlare(
    viewpoints: GlareViewpoint[],
    lamps: LampRuntime[],
    visibility?: Record<number, string[]>
  ): Promise<GlareResult> {
    const reqId = ++this.reqId;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve: resolve as (r: unknown) => void, reject });
      this.ensure().postMessage({ type: "glare", reqId, viewpoints, lamps, visibility });
    });
  }
}

export const calcClient = new CalcClient();
