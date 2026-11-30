// 洞穴模型仓库：程序化生成 / 点云重建的模型落 IndexedDB，元数据入项目
import type { CaveModel, LampPlacement, MeshData, SurfacePatch, Vec3 } from "../core/types";
import { idb, loadMesh, saveMesh, STORES } from "../core/db";
import { uid } from "../core/vecmath";
import { generateCave, triangleCountOf, type GeneratedCave } from "./caveGenerator";

const CAVE_STORE = STORES.cave;

export async function persistCave(gen: GeneratedCave, name: string, source: CaveModel["source"]): Promise<CaveModel> {
  const geometryKey = uid("mesh");
  const patchesKey = uid("patches");
  await saveMesh(geometryKey, gen.mesh);
  await saveMesh(patchesKey, gen.patches);
  const model: CaveModel = {
    id: uid("cave"),
    name,
    source,
    createdAt: Date.now(),
    bounds: gen.bounds,
    vertexCount: gen.mesh.positions.length / 3,
    triangleCount: triangleCountOf(gen.mesh),
    features: gen.features,
    walkway: gen.walkway,
    geometryKey,
    patchesKey,
  };
  await idb.put(CAVE_STORE, model);
  return model;
}

export async function listCaves(): Promise<CaveModel[]> {
  const all = await idb.getAll<CaveModel>(CAVE_STORE);
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function loadCaveModel(id: string): Promise<CaveModel | undefined> {
  return idb.get<CaveModel>(CAVE_STORE, id);
}

export async function loadCaveGeometry(cave: CaveModel): Promise<MeshData> {
  const mesh = await loadMesh<MeshData>(cave.geometryKey);
  if (!mesh) throw new Error("网格数据丢失（IndexedDB 中未找到 " + cave.geometryKey + "）");
  return mesh;
}

export async function loadCavePatches(cave: CaveModel): Promise<SurfacePatch[]> {
  const patches = await loadMesh<SurfacePatch[]>(cave.patchesKey);
  if (!patches) throw new Error("表面采样数据丢失");
  return patches;
}

/** 用生成器给出的锚点产出一批默认布灯（30-40 盏） */
export function defaultLampPlacements(
  gen: GeneratedCave,
  modelId: string,
  zoneId: string
): LampPlacement[] {
  return gen.lampAnchors.map((a, i) => ({
    id: uid("lamp"),
    modelId,
    position: a.position,
    direction: a.direction,
    mount: a.mount,
    zoneId,
    efficiency: a.mount === "ground" ? 0.92 : 0.88,
    conduitId: "conduit_main",
    enabled: true,
    note: `自动灯位 #${i + 1}`,
  }));
}

/** 单条沿洞壁的主线槽（贴游步道上方走线） */
export function defaultConduit(walkway: Vec3[]): { id: string; name: string; points: Vec3[] } {
  return {
    id: "conduit_main",
    name: "主线槽（游步道侧壁 1.8m）",
    points: walkway.map((p) => ({ x: p.x, y: p.y + 1.8, z: p.z })),
  };
}

export { generateCave };
