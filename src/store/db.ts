/** IndexedDB persistence via Dexie. One table for projects, one for binaries. */
import Dexie, { type Table } from 'dexie';
import type { ProjectData } from '../core/types.ts';

export interface StoredProject extends ProjectData {
  id?: number;
}

/** Cached derived data: cave mesh buffers and the light contribution matrix. */
export interface CachedBake {
  projectId: number;
  kind: 'cave' | 'bake';
  seed: number;
  updatedAt: number;
  /** Structured clone of typed arrays. */
  payload: unknown;
}

export class KarstDb extends Dexie {
  projects!: Table<StoredProject, number>;
  caches!: Table<CachedBake, [number, string]>;

  constructor() {
    super('karst-lighting');
    this.version(1).stores({
      projects: '++id, name, updatedAt',
      caches: '[projectId+kind], projectId, updatedAt',
    });
  }
}

export const db = new KarstDb();

export async function listProjects(): Promise<{ id: number; name: string; updatedAt: number }[]> {
  const rows = await db.projects.orderBy('updatedAt').reverse().toArray();
  return rows.map((r) => ({ id: r.id!, name: r.name, updatedAt: r.updatedAt }));
}

export async function saveProject(p: ProjectData): Promise<number> {
  const row: StoredProject = { ...p, updatedAt: Date.now() };
  if (p.id) {
    await db.projects.put(row);
    return p.id;
  }
  const id = await db.projects.add(row);
  p.id = id;
  return id;
}

export async function loadProject(id: number): Promise<ProjectData | undefined> {
  const row = await db.projects.get(id);
  if (!row) return undefined;
  return row;
}

export async function deleteProject(id: number): Promise<void> {
  await db.projects.delete(id);
  await db.caches.where('projectId').equals(id).delete();
}

export async function putCache(projectId: number, kind: 'cave' | 'bake', seed: number, payload: unknown): Promise<void> {
  await db.caches.put({ projectId, kind, seed, updatedAt: Date.now(), payload });
}

export async function getCache<T>(projectId: number, kind: 'cave' | 'bake'): Promise<T | undefined> {
  const row = await db.caches.get([projectId, kind]);
  return row?.payload as T | undefined;
}

/** Photo downscale before storing, so a 5 MB phone photo becomes ~80 kB. */
export async function shrinkPhoto(file: File, maxEdge = 900): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建画布');
  ctx.drawImage(bitmap, 0, 0, w, h);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.72 });
  const buf = await blob.arrayBuffer();
  let bin = '';
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]);
  }
  return `data:image/jpeg;base64,${btoa(bin)}`;
}

/** Export a project as a .json download. */
export function downloadJson(obj: unknown, filename: string): void {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
