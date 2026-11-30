// Babylon.js 引擎封装：单例 engine+scene，洞穴湿岩 PBR、动态选灯、热力覆盖、滴水
import {
  ArcRotateCamera,
  Color3,
  Color4,
  DirectionalLight,
  DynamicTexture,
  Engine,
  HemisphericLight,
  LinesMesh,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  PointLight,
  Ray,
  Scene,
  StandardMaterial,
  TransformNode,
  Vector3,
  VertexBuffer,
  VertexData,
} from "@babylonjs/core";
import type { AlgaeResult, LampPlacement, LuminaireModel, MeshData, Vec3 } from "../core/types";
import { colorTempToRGB } from "../light/spectrum";
import { norm, sub } from "../core/vecmath";

const MAX_DYNAMIC_LIGHTS = 8;

export interface SceneLamp {
  placement: LampPlacement;
  model?: LuminaireModel;
}

export class CaveEngine {
  readonly engine: Engine;
  readonly scene: Scene;
  readonly camera: ArcRotateCamera;
  private caveMesh: Mesh | null = null;
  private heatMesh: Mesh | null = null;
  private caveMaterial!: PBRMaterial;
  private lampNodes = new Map<string, { node: TransformNode; light: PointLight; bulb: Mesh; ray: LinesMesh; data: SceneLamp }>();
  private conduitLines = new Map<string, LinesMesh>();
  private ambient: HemisphericLight;
  private fill: DirectionalLight;
  private dropletSystem: DropletSystem | null = null;
  private frameFps: number[] = [];
  onFps?: (fps: number) => void;
  showHelpers = true;

  constructor(canvas: HTMLCanvasElement) {
    this.engine = new Engine(canvas, true, {
      preserveDrawingBuffer: false,
      stencil: false,
      antialias: true,
      powerPreference: "high-performance",
    });
    this.scene = new Scene(this.engine);
    this.scene.clearColor = new Color4(0.012, 0.014, 0.02, 1);
    this.scene.fogMode = Scene.FOGMODE_EXP2;
    this.scene.fogColor = new Color3(0.02, 0.024, 0.032);
    this.scene.fogDensity = 0.018;

    this.camera = new ArcRotateCamera("cam", -Math.PI / 2, Math.PI / 2.4, 60, Vector3.Zero(), this.scene);
    this.camera.attachControl(canvas, true);
    this.camera.wheelPrecision = 6;
    this.camera.lowerRadiusLimit = 1.5;
    this.camera.upperRadiusLimit = 220;
    this.camera.minZ = 0.1;
    this.camera.maxZ = 600;
    this.camera.useAutoRotationBehavior = false;

    // 极低环境光，模拟洞内残余天光，主亮度全靠灯具
    this.ambient = new HemisphericLight("amb", new Vector3(0, 1, 0), this.scene);
    this.ambient.intensity = 0.08;
    this.ambient.diffuse = new Color3(0.35, 0.42, 0.55);
    this.fill = new DirectionalLight("fill", new Vector3(0.3, -1, 0.2), this.scene);
    this.fill.intensity = 0.05;

    this.buildWetRockMaterial();
    this.startLoop();
  }

  /** 湿岩面 PBR：高粗糙度底 + 低粗糙度水膜、clearcoat 做出湿润反光 */
  private buildWetRockMaterial(): void {
    const mat = new PBRMaterial("wetRock", this.scene);
    mat.albedoColor = new Color3(0.16, 0.13, 0.1);
    mat.metallic = 0.02;
    mat.roughness = 0.62;
    mat.clearCoat.isEnabled = true;
    mat.clearCoat.intensity = 0.85; // 水膜清漆层
    mat.clearCoat.roughness = 0.12; // 水膜很光滑 → 灯光反射锐利
    mat.clearCoat.indexOfRefraction = 1.33; // 水的 IOR
    mat.specularIntensity = 0.7;
    mat.environmentIntensity = 0.25;
    mat.subSurface.isRefractionEnabled = false;
    // 微弱自发光避免无灯区死黑
    mat.emissiveColor = new Color3(0.006, 0.007, 0.009);
    this.caveMaterial = mat;
  }

  loadCave(mesh: MeshData): void {
    this.caveMesh?.dispose();
    this.heatMesh?.dispose();
    this.caveMesh = null;
    this.heatMesh = null;
    const custom = new Mesh("cave", this.scene);
    const vertexData = new VertexData();
    vertexData.positions = mesh.positions;
    vertexData.indices = mesh.indices;
    vertexData.normals = mesh.normals;
    vertexData.applyToMesh(custom, false);
    custom.material = this.caveMaterial;
    custom.useOctreeForCollisions = true;
    custom.useOctreeForPicking = true;
    // 射线拾取加速八叉树
    custom.createOrUpdateSubmeshesOctree(64, 8);
    this.caveMesh = custom;
    // 热力覆盖层：同一份几何，默认隐藏
    const heat = new Mesh("heat", this.scene);
    const hd = new VertexData();
    hd.positions = new Float32Array(mesh.positions);
    hd.indices = new Uint32Array(mesh.indices);
    hd.normals = new Float32Array(mesh.normals);
    const colors = new Float32Array((mesh.positions.length / 3) * 4);
    colors.fill(0);
    hd.colors = colors;
    hd.applyToMesh(heat, false);
    const hm = new StandardMaterial("heatMat", this.scene);
    hm.backFaceCulling = true;
    hm.emissiveColor = Color3.Black();
    hm.disableLighting = true;
    hm.alpha = 0.55;
    heat.material = hm;
    heat.isVisible = false;
    heat.scaling = new Vector3(1.004, 1.004, 1.004); // 略外扩防 z-fight
    this.heatMesh = heat;

    this.frameMeshCenter();
  }

  private frameMeshCenter(): void {
    const mesh = this.caveMesh;
    if (!mesh) return;
    const min = new Vector3(Infinity, Infinity, Infinity);
    const max = new Vector3(-Infinity, Infinity, -Infinity);
    const p = mesh.getVerticesData(VertexBuffer.PositionKind)!;
    for (let i = 0; i < p.length; i += 3) {
      min.x = Math.min(min.x, p[i]);
      min.y = Math.min(min.y, p[i + 1]);
      min.z = Math.min(min.z, p[i + 2]);
      max.x = Math.max(max.x, p[i]);
      max.y = Math.max(max.y, p[i + 1]);
      max.z = Math.max(max.z, p[i + 2]);
    }
    const center = min.add(max).scale(0.5);
    this.camera.target = center;
    this.camera.radius = Vector3.Distance(min, max) * 0.32;
  }

  get cave(): Mesh | null {
    return this.caveMesh;
  }

  /** 射线拾取洞壁：给定世界坐标发出射线（沿相机视线），返回命中点与法线（布灯贴墙用） */
  pickFromScreen(screenX: number, screenY: number): { point: Vector3; normal: Vector3 } | null {
    if (!this.caveMesh) return null;
    const ray = this.scene.createPickingRay(screenX, screenY, null, this.camera);
    const pick = this.scene.pickWithRay(ray, (m) => m === this.caveMesh);
    if (pick?.hit && pick.pickedPoint && pick.getNormal()) {
      return { point: pick.pickedPoint.clone(), normal: pick.getNormal()!.clone() };
    }
    return null;
  }

  /** 从指定起点沿方向直接发射线，返回洞壁命中点（贴墙/藏灯定位用） */
  raycast(origin: Vec3, direction: Vec3, maxDist = 60): { point: Vector3; normal: Vector3; distance: number } | null {
    const mesh = this.caveMesh;
    if (!mesh) return null;
    const ray = new Ray(
      new Vector3(origin.x, origin.y, origin.z),
      new Vector3(direction.x, direction.y, direction.z),
      maxDist
    );
    const pick = this.scene.pickWithRay(ray, (m) => m === mesh);
    if (pick?.hit && pick.pickedPoint && pick.getNormal()) {
      return {
        point: pick.pickedPoint.clone(),
        normal: pick.getNormal()!.clone(),
        distance: pick.distance,
      };
    }
    return null;
  }

  /** 同步布灯场景对象 */
  syncLamps(lamps: SceneLamp[]): void {
    const seen = new Set<string>();
    for (const sl of lamps) {
      seen.add(sl.placement.id);
      let entry = this.lampNodes.get(sl.placement.id);
      if (!entry) entry = this.createLamp(sl);
      this.updateLamp(entry, sl);
    }
    for (const [id, entry] of this.lampNodes) {
      if (!seen.has(id)) {
        entry.node.dispose();
        entry.light.dispose();
        entry.bulb.dispose();
        entry.ray.dispose();
        this.lampNodes.delete(id);
      }
    }
    this.refreshActiveLights();
  }

  private createLamp(sl: SceneLamp) {
    const node = new TransformNode("lampNode_" + sl.placement.id, this.scene);
    const bulb = MeshBuilder.CreateSphere("bulb_" + sl.placement.id, { diameter: 0.32, segments: 10 }, this.scene);
    bulb.parent = node;
    const bm = new StandardMaterial("bulbMat_" + sl.placement.id, this.scene);
    bm.emissiveColor = new Color3(1, 0.85, 0.6);
    bulb.material = bm;
    const light = new PointLight("light_" + sl.placement.id, Vector3.Zero(), this.scene);
    light.range = 26;
    light.parent = node;
    const ray = MeshBuilder.CreateLines(
      "ray_" + sl.placement.id,
      { points: [Vector3.Zero(), new Vector3(0, -1, 0)], updatable: true },
      this.scene
    );
    ray.color = new Color3(1, 0.78, 0.42);
    ray.parent = node;
    ray.alpha = 0.75;
    const entry = { node, light, bulb, ray, data: sl };
    this.lampNodes.set(sl.placement.id, entry);
    return entry;
  }

  private updateLamp(entry: NonNullable<ReturnType<CaveEngine["lampNodes"]["get"]>>, sl: SceneLamp): void {
    entry.data = sl;
    const { placement, model } = sl;
    entry.node.position = new Vector3(placement.position.x, placement.position.y, placement.position.z);
    const d = norm(placement.direction);
    entry.node.metadata = { direction: d };
    const rayLen = 5 + (model?.beamAngle ?? 30) * 0.08;
    entry.ray = MeshBuilder.CreateLines(
      "ray_" + placement.id,
      { points: [Vector3.Zero(), new Vector3(d.x * rayLen, d.y * rayLen, d.z * rayLen)], updatable: true, instance: entry.ray },
      this.scene
    );
    entry.ray.color = new Color3(1, 0.78, 0.42);
    entry.ray.isVisible = this.showHelpers;
    entry.node.setEnabled(placement.enabled);
    entry.light.setEnabled(placement.enabled);
    entry.bulb.setEnabled(placement.enabled);
    const rgb = colorTempToRGB(model?.colorTemp ?? 3500);
    const c = new Color3(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255);
    entry.light.diffuse = c;
    (entry.bulb.material as StandardMaterial).emissiveColor = c;
    const lumens = model?.lumens ?? 800;
    entry.light.intensity = (lumens / 1200) * placement.efficiency;
    entry.light.range = 14 + (model?.beamAngle ?? 30) * 0.25;
  }

  setHelpersVisible(visible: boolean): void {
    this.showHelpers = visible;
    for (const entry of this.lampNodes.values()) entry.ray.isVisible = visible;
    for (const line of this.conduitLines.values()) line.isVisible = visible;
  }

  /** 同步线槽折线 */
  syncConduits(conduits: { id: string; points: { x: number; y: number; z: number }[] }[]): void {
    const seen = new Set<string>();
    for (const c of conduits) {
      seen.add(c.id);
      const pts = c.points.map((p) => new Vector3(p.x, p.y, p.z));
      if (pts.length < 2) continue;
      const existing = this.conduitLines.get(c.id);
      if (existing) {
        existing.dispose();
      }
      const line = MeshBuilder.CreateLines("conduit_" + c.id, { points: pts, updatable: true }, this.scene);
      line.color = new Color3(0.36, 0.78, 1);
      line.alpha = 0.85;
      line.isVisible = this.showHelpers;
      this.conduitLines.set(c.id, line);
    }
    for (const [id, line] of this.conduitLines) {
      if (!seen.has(id)) {
        line.dispose();
        this.conduitLines.delete(id);
      }
    }
  }

  /** 只让距相机最近的 N 盏灯真正发光，控制动态光源开销保帧率 */
  refreshActiveLights(): void {
    const entries = [...this.lampNodes.values()].filter((e) => e.data.placement.enabled);
    const camPos = this.camera.position;
    entries.sort((a, b) => Vector3.Distance(a.node.position, camPos) - Vector3.Distance(b.node.position, camPos));
    entries.forEach((e, i) => {
      const active = i < MAX_DYNAMIC_LIGHTS;
      e.light.setEnabled(active);
      e.bulb.visibility = active ? 1 : 0.35;
    });
  }

  /** 藻类风险热力图：按 patch 结果给顶点上色（安全=无色，黄=预警，红=超标） */
  applyHeatmap(result: AlgaeResult, patches: { id: number; center: Vec3 }[]): void {
    if (!this.heatMesh) return;
    this.heatMesh.isVisible = true;
    const colors = this.heatMesh.getVerticesData(VertexBuffer.ColorKind);
    if (!colors) return;
    const cArr = new Float32Array(colors);
    cArr.fill(0);
    const positions = this.heatMesh.getVerticesData(VertexBuffer.PositionKind)!;
    const patchById = new Map(patches.map((p) => [p.id, p]));
    for (const pr of result.patches) {
      const patch = patchById.get(pr.patchId);
      if (!patch) continue;
      const [r, g, b, a] =
        pr.risk === "danger" ? [0.95, 0.16, 0.1, 0.75] : pr.risk === "warn" ? [1, 0.72, 0.15, 0.6] : [0, 0, 0, 0];
      // 找距离 patch 中心最近的若干顶点上色
      for (let i = 0; i < positions.length; i += 3) {
        const dx = positions[i] - patch.center.x;
        const dy = positions[i + 1] - patch.center.y;
        const dz = positions[i + 2] - patch.center.z;
        if (dx * dx + dy * dy + dz * dz < 6.25) {
          cArr[i] = r;
          cArr[i + 1] = g;
          cArr[i + 2] = b;
          cArr[i + 3] = a;
        }
      }
    }
    this.heatMesh.updateVerticesData(VertexBuffer.ColorKind, cArr);
  }

  hideHeatmap(): void {
    if (this.heatMesh) this.heatMesh.isVisible = false;
  }

  get isHeatVisible(): boolean {
    return this.heatMesh?.isVisible ?? false;
  }

  /** 钟乳石尖滴水：小粒子在重力下循环下落，水膜 clearcoat 负责高光 */
  enableDrips(origins: Vec3[]): void {
    this.disableDrips();
    this.dropletSystem = new DropletSystem(this.scene, origins);
  }

  disableDrips(): void {
    this.dropletSystem?.dispose();
    this.dropletSystem = null;
  }

  get dripsEnabled(): boolean {
    return this.dropletSystem !== null;
  }

  /** 游步道第一人称漫游 */
  enterWalkthrough(walkway: Vec3[]): WalkthroughController {
    const controller = new WalkthroughController(this, walkway);
    this.setWalkthrough(controller);
    return controller;
  }

  exitWalkthrough(): void {
    this.setWalkthrough(null);
  }

  setAmbientScale(s: number): void {
    this.ambient.intensity = 0.02 + s * 0.12;
    this.fill.intensity = 0.02 + s * 0.08;
  }

  private walkthrough: WalkthroughController | null = null;

  private startLoop(): void {
    this.engine.runRenderLoop(() => {
      const dt = this.engine.getDeltaTime() / 1000;
      this.walkthrough?.update(dt);
      this.scene.render();
      this.dropletSystem?.update(dt);
      const fps = this.engine.getFps();
      this.frameFps.push(fps);
      if (this.frameFps.length > 30) this.frameFps.shift();
      if (this.onFps && this.frameFps.length === 30) {
        const avg = this.frameFps.reduce((a, b) => a + b, 0) / this.frameFps.length;
        this.onFps(Math.round(avg));
      }
    });
  }

  setWalkthrough(controller: WalkthroughController | null): void {
    this.walkthrough?.exit();
    this.walkthrough = controller;
  }

  dispose(): void {
    this.engine.stopRenderLoop();
    this.scene.dispose();
    this.engine.dispose();
  }
}

/** 滴水粒子：实例化小球，沿钟乳石尖端周期下落，落水点高光闪烁由材质自发光模拟 */
class DropletSystem {
  private mesh: Mesh;
  private drops: { origin: Vector3; t: number; period: number; speed: number }[] = [];
  private mat: StandardMaterial;

  constructor(private scene: Scene, origins: Vec3[]) {
    this.mat = new StandardMaterial("dropMat", scene);
    this.mat.emissiveColor = new Color3(0.75, 0.88, 1);
    this.mat.specularColor = new Color3(1, 1, 1);
    this.mat.alpha = 0.85;
    this.mesh = MeshBuilder.CreateSphere("drops", { diameter: 0.09, segments: 6 }, scene);
    this.mesh.material = this.mat;
    this.mesh.thinInstanceSetBuffer("matrix", this.buildMatrices(), 16);
  }

  private buildMatrices(): Float32Array {
    const arr = new Float32Array(this.drops.length * 16);
    this.drops.forEach((d, i) => {
      const fall = (d.t % d.period) * d.speed;
      const pos = d.origin.add(new Vector3(0, -fall, 0));
      const m = composeTranslate(pos);
      arr.set(m, i * 16);
    });
    return arr;
  }

  update(dt: number): void {
    for (const d of this.drops) d.t += dt;
    this.mesh.thinInstanceSetBuffer("matrix", this.buildMatrices(), 16);
  }

  dispose(): void {
    this.mesh.dispose();
    this.mat.dispose();
  }
}

type Matrix4Like = Float32Array;
void (undefined as unknown as Matrix4Like);

function composeTranslate(p: Vector3): Float32Array {
  // 列主序平移矩阵
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, p.x, p.y, p.z, 1]);
}

/** 游步道漫游控制器：沿折线推进，第一人称视角 */
export class WalkthroughController {
  private index = 0;
  private t = 0;
  private speed = 2.2; // m/s
  active = true;
  onMove?: (pos: Vec3, segIndex: number) => void;

  constructor(private engine: CaveEngine, private walkway: Vec3[]) {
    const cam = engine.camera;
    cam.detachControl();
    this.place();
  }

  private place(): void {
    const a = this.walkway[Math.min(this.index, this.walkway.length - 1)];
    const b = this.walkway[Math.min(this.index + 1, this.walkway.length - 1)];
    const pos = {
      x: a.x + (b.x - a.x) * this.t,
      y: a.y + (b.y - a.y) * this.t + 1.6,
      z: a.z + (b.z - a.z) * this.t,
    };
    const cam = this.engine.camera;
    cam.position = new Vector3(pos.x, pos.y, pos.z);
    const dir = norm(sub(b, a));
    cam.target = new Vector3(pos.x + dir.x * 5, pos.y, pos.z + dir.z * 5);
    this.engine.refreshActiveLights();
    this.onMove?.(pos, this.index);
  }

  update(dt: number): void {
    if (!this.active) return;
    const segLen = (() => {
      const a = this.walkway[this.index];
      const b = this.walkway[Math.min(this.index + 1, this.walkway.length - 1)];
      return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    })();
    this.t += (this.speed * dt) / Math.max(0.1, segLen);
    while (this.t >= 1) {
      this.t -= 1;
      this.index++;
      if (this.index >= this.walkway.length - 1) {
        this.index = this.walkway.length - 1;
        this.t = 0;
        this.active = false;
        break;
      }
    }
    this.place();
  }

  setSpeed(mps: number): void {
    this.speed = mps;
  }

  get progress(): number {
    return (this.index + this.t) / Math.max(1, this.walkway.length - 1);
  }

  exit(): void {
    this.active = false;
  }
}
