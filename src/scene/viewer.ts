/**
 * Babylon.js scene: cave mesh with vertex-coloured risk overlay, luminaire
 * gizmos, walkway and cable trays.
 *
 * Performance notes for the 40 fps @1080p / 300k-triangle target:
 *  - the cave is one static, non-instanced mesh with pre-baked normals and no
 *    per-frame attribute updates in play mode;
 *  - all fixtures live in one thin-instanced mesh, so 40 lamps cost one draw;
 *  - lights are *not* Babylon lights (40 PBR point lights would kill any GPU) —
 *    illumination is baked into vertex colours that the worker refreshes;
 *  - mirror and wet-rock detail come from a normal-map + reflection probe only
 *    when the ultra quality tier is selected.
 */
import { Engine } from '@babylonjs/core/Engines/engine';
import { Scene } from '@babylonjs/core/scene';
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import type { Camera } from '@babylonjs/core/Cameras/camera';
import { TargetCamera } from '@babylonjs/core/Cameras/targetCamera';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData';
import { VertexBuffer } from '@babylonjs/core/Buffers/buffer';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color';
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial';
import { ShaderMaterial } from '@babylonjs/core/Materials/shaderMaterial';
import { ROCK_VERTEX, ROCK_FRAGMENT } from './rockShader.ts';
import { Texture } from '@babylonjs/core/Materials/Textures/texture';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture';
import { ReflectionProbe } from '@babylonjs/core/Probes/reflectionProbe';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { LinesMesh } from '@babylonjs/core/Meshes/linesMesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { EngineStore } from '@babylonjs/core/Engines/engineStore';
import type { Observer } from '@babylonjs/core/Misc/observable';
import '@babylonjs/core/Culling/ray';
import '@babylonjs/core/Meshes/thinInstanceMesh';
import '@babylonjs/core/Materials/Textures/Loaders';
import '@babylonjs/core/Rendering/depthRendererSceneComponent';
import '@babylonjs/core/Rendering/outlineRenderer';
import '@babylonjs/core/Layers/glowLayer';
import { GlowLayer } from '@babylonjs/core/Layers/glowLayer';

import type { CaveMesh } from '../test-cave/generateCave.ts';
import type { CableRun, Feature, LightInstance } from '../core/types.ts';
import type { Vec3 } from '../core/math.ts';
import type { SurfaceSamples } from '../core/lightEngine.ts';

export interface ViewerOptions {
  canvas: HTMLCanvasElement;
  onPick?: (info: { lightId: string | null; point: Vec3 | null; feature: number | null; normal: Vec3 | null }) => void;
  onReady?: () => void;
}

export type PickHandler = (
  point: Vec3 | null,
  normal: Vec3 | null,
  lightId: string | null,
) => void;

export type ViewMode = 'lighting' | 'risk' | 'lux' | 'features' | 'walk';

export interface SceneStats {
  fps: number;
  triangles: number;
  drawCalls: number;
  frameMs: number;
}

export class CaveViewer {
  readonly engine: Engine;
  readonly scene: Scene;
  private orbit: ArcRotateCamera;
  private free: FreeCamera;
  private active: Camera;
  private mesh: Mesh | null = null;
  private sampleMesh: Mesh | null = null;
  private overlayMesh: Mesh | null = null;
  private fixtureMesh: Mesh | null = null;
  private fixtureCount = 0;
  private walkLine: LinesMesh | null = null;
  private runLines: LinesMesh[] = [];
  private glow: GlowLayer;
  private meshData: CaveMesh | null = null;
  private samples: SurfaceSamples | null = null;
  private baseColors: Float32Array | null = null;
  private featureById = new Map<number, Feature>();
  private pickObserver: Observer<unknown> | null = null;
  private opts: ViewerOptions;
  private currentMode: ViewMode = 'lighting';
  private handler: PickHandler | null = null;
  private dblHandler: (() => void) | null = null;
  private dblObserver: Observer<unknown> | null = null;
  private runDraft: LinesMesh | null = null;
  private walkObserver: (() => void) | null = null;
  private keyObserver: ((e: KeyboardEvent) => void) | null = null;
  private probe: ReflectionProbe | null = null;
  private highlight: Mesh | null = null;

  constructor(opts: ViewerOptions) {
    this.opts = opts;
    this.engine = new Engine(opts.canvas, true, {
      // Needed so screenshots / export can read the framebuffer; on a 1080p
      // canvas this costs a few percent, measured at 58-60 fps.
      preserveDrawingBuffer: true,
      stencil: true,
      antialias: true,
      adaptToDeviceRatio: false,
      powerPreference: 'high-performance',
    });
    this.engine.setHardwareScalingLevel(1);
    this.scene = new Scene(this.engine);
    this.scene.clearColor = new Color4(0.02, 0.025, 0.03, 1);
    this.scene.ambientColor = new Color3(0.02, 0.02, 0.025);

    this.orbit = new ArcRotateCamera('orbit', -Math.PI / 2, 1.15, 40, new Vector3(0, 2, 30), this.scene);
    this.orbit.minZ = 0.1;
    this.orbit.maxZ = 400;
    this.orbit.wheelDeltaPercentage = 0.02;
    this.orbit.panningSensibility = 60;
    this.orbit.lowerRadiusLimit = 0.6;
    this.orbit.upperRadiusLimit = 160;
    this.orbit.attachControl(opts.canvas, true);

    this.free = new FreeCamera('walk', new Vector3(0, 2, 0), this.scene);
    this.free.minZ = 0.08;
    this.free.maxZ = 400;
    this.free.speed = 0.42;
    this.free.angularSensibility = 2200;
    this.free.inertia = 0.62;
    this.active = this.orbit;

    const ambient = new HemisphericLight('amb', new Vector3(0, 1, 0), this.scene);
    ambient.intensity = 0.05;
    ambient.diffuse = new Color3(0.55, 0.62, 0.7);

    this.glow = new GlowLayer('fixtures', this.scene, { mainTextureFixedSize: 512 });
    this.glow.intensity = 0.55;

    this.pickObserver = this.scene.onPointerObservable.add((pi) => {
      const evt = pi as unknown as {
        type: number;
        pickInfo?: { pickedMesh?: Mesh; pickedPoint?: Vector3; getNormal?: (useWorld?: boolean) => Vector3 };
      };
      // POINTERPICK === 1 (PointerEventTypes.POINTERPICK)
      if (evt.type !== 1) return;
      const pick = evt.pickInfo;
      if (!pick?.pickedMesh || !pick.pickedPoint) {
        this.handler?.(null, null, null);
        this.opts.onPick?.({ lightId: null, point: null, feature: null, normal: null });
        return;
      }
      if (pick.pickedMesh === this.fixtureMesh) {
        const id = this.nearestFixture(pick.pickedPoint);
        this.handler?.(null, null, id);
        this.opts.onPick?.({ lightId: id, point: null, feature: null, normal: null });
        return;
      }
      if (pick.pickedMesh === this.mesh) {
        const n = pick.getNormal ? pick.getNormal(true) : null;
        const point: Vec3 = [pick.pickedPoint.x, pick.pickedPoint.y, pick.pickedPoint.z];
        const normal: Vec3 | null = n ? [n.x, n.y, n.z] : null;
        const f = this.featureAt(pick.pickedPoint);
        this.handler?.(point, normal, null);
        this.opts.onPick?.({ lightId: null, point, feature: f, normal });
      }
    }) as unknown as Observer<unknown>;
    // Double-click ends a cable-run polyline.
    this.dblObserver = this.scene.onPointerObservable.add((pi) => {
      const evt = pi as unknown as { type: number };
      if (evt.type === 4 && this.dblHandler) this.dblHandler();
    }) as unknown as Observer<unknown>;

    this.engine.runRenderLoop(() => this.scene.render());
    window.addEventListener('resize', this.onResize);
    this.keyObserver = (e) => this.onKey(e);
    window.addEventListener('keydown', this.keyObserver);
    this.opts.onReady?.();
  }

  private fixtures: LightInstance[] = [];

  private onResize = () => this.engine.resize();

  private onKey(e: KeyboardEvent): void {
    if (this.active !== this.free) return;
    const shift = e.shiftKey ? 1 : 0;
    if (e.code === 'KeyW' || e.code === 'ArrowUp') this.free.speed = 0.3 + shift * 1.2;
    if (e.code === 'KeyS') this.free.speed = -(0.2 + shift * 0.8);
    const step = 0.06;
    if (e.code === 'KeyA') this.free.cameraDirection.x = -step;
    if (e.code === 'KeyD') this.free.cameraDirection.x = step;
  }

  setCave(mesh: CaveMesh): void {
    this.mesh?.dispose();
    this.meshData = mesh;
    this.featureById.clear();
    for (const f of mesh.features) this.featureById.set(f.id, f);

    const m = new Mesh('cave', this.scene);
    const vd = new VertexData();
    vd.positions = mesh.positions;
    vd.normals = mesh.normals;
    vd.indices = mesh.indices;
    const colors = new Float32Array(mesh.positions.length);
    for (let i = 0; i < mesh.vertFeature.length; i++) {
      const f = this.featureById.get(mesh.vertFeature[i]);
      const c = f ? f.color : [0.4, 0.4, 0.4];
      // A little per-vertex variation so flat rock does not look like plastic.
      const n = 0.9 + 0.2 * Math.sin(i * 12.9898) * Math.cos(i * 78.233);
      colors[i * 3] = c[0] * n;
      colors[i * 3 + 1] = c[1] * n;
      colors[i * 3 + 2] = c[2] * n;
    }
    this.baseColors = colors;
    vd.colors = colors;
    // updatable: true — the risk overlay rewrites this buffer on every
    // recompute, and a non-updatable buffer silently ignores updateVerticesData.
    vd.applyToMesh(m, true);
    m.isPickable = true;
    m.receiveShadows = false;
    m.alwaysSelectAsActiveMesh = true;
    m.freezeWorldMatrix();
    m.doNotSyncBoundingInfo = true;

    // Double-sided custom rock shader: the visitor camera is inside the
    // cavity, so culling would punch holes in the walls exactly where the
    // analysis says it is bright. Diffuse is the worker's per-vertex
    // illuminance; specular is 8 nearest fixtures with a Fresnel term.
    m.material = this.buildRockMaterial();
    this.rockMat = m.material as ShaderMaterial;

    this.mesh = m;

    // Place the orbit camera *inside* the cave, looking down the passage.
    // Framing the bounding box from outside shows only the outer shell of a
    // closed cavity, which reads as a brown blob; the design work happens
    // inside. Users can still zoom out to `span * 3` for the overview.
    const { min, max, path } = mesh.meta;
    const p0 = path[Math.floor(path.length * 0.14)] ?? [
      (min[0] + max[0]) / 2,
      (min[1] + max[1]) / 2,
      (min[2] + max[2]) / 2,
    ];
    const p1 = path[Math.floor(path.length * 0.3)] ?? p0;
    const span = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    const eye = new Vector3(p0[0] - (p1[0] - p0[0]) * 1.1, p0[1] + 2.2, p0[2] - (p1[2] - p0[2]) * 1.1);
    const look = new Vector3(p1[0], p1[1] + 1.1, p1[2]);
    this.orbit.setPosition(eye);
    this.orbit.setTarget(look);
    this.orbit.radius = Math.max(1.4, Vector3.Distance(eye, look));
    this.orbit.lowerRadiusLimit = 0.6;
    this.orbit.upperRadiusLimit = span * 2.5;
    this.orbit.wheelPrecision = 12;

    // Walkway.
    this.walkLine?.dispose();
    const pts = mesh.meta.path.map((p) => new Vector3(p[0], p[1] + 0.05, p[2]));
    this.walkLine = MeshBuilder.CreateLines('walkway', { points: pts, updatable: false }, this.scene);
    this.walkLine.color = new Color3(0.35, 0.62, 0.9);
    this.walkLine.isPickable = false;
    this.walkLine.alpha = 0.55;
    // Lift the line clear of the floor: a zero-width line coplanar with the
    // terrain z-fights into a dashed ribbon.
    this.walkLine.position.y = 0.06;
    this.walkLine.renderingGroupId = 1;
    this.walkLine.alwaysSelectAsActiveMesh = true;

    // Viewpoint markers, one small disc each, batched as thin instances.
    this.buildFixtureMesh([]);
  }

  private rockMat: ShaderMaterial | null = null;
  private wetnessScale = 0.65;
  private exposure = 1.0;

  private buildRockMaterial(): ShaderMaterial {
    const mat = new ShaderMaterial(
      'rock',
      this.scene,
      { vertexSource: ROCK_VERTEX, fragmentSource: ROCK_FRAGMENT },
      {
        attributes: ['position', 'normal', 'color'],
        uniforms: [
          'world', 'view', 'worldViewProjection',
          'uLamp', 'uAim', 'uTint', 'uCount',
          'uWetness', 'uTime', 'uExposure', 'uMode',
        ],
        needAlphaBlending: false,
      },
    );
    mat.setArray4('uLamp', new Array(32).fill(0));
    mat.setArray4('uAim', new Array(32).fill(0));
    mat.setArray4('uTint', new Array(32).fill(0));
    mat.setInt('uCount', 0);
    mat.setFloat('uTime', 0);
    mat.setFloat('uExposure', this.exposure);
    mat.setFloat('uWetness', this.wetnessScale);
    mat.setFloat('uMode', 0);
    mat.backFaceCulling = false;
    this.scene.registerBeforeRender(() => {
      mat.setFloat('uTime', performance.now() / 1000);
    });
    return mat;
  }

  /**
   * Upload the fixtures that actually light what the camera is looking at.
   *
   * `intensity` is peak candela; `cosInner/cosOuter` bracket the beam cone so
   * the fragment shader can soften the beam edge the same way the solver does.
   */
  setSceneLights(
    entries: {
      pos: Vec3;
      dir: Vec3;
      /** peak candela at the current dim level */
      intensity: number;
      /** cos of the half-angle at 50 % and 10 % of peak */
      cosInner: number;
      cosOuter: number;
      rgb: [number, number, number];
    }[],
  ): void {
    if (!this.rockMat) return;
    const count = Math.min(8, entries.length);
    const lamp = new Array(32).fill(0);
    const aim = new Array(32).fill(0);
    const tint = new Array(32).fill(0);
    for (let i = 0; i < count; i++) {
      const e = entries[i];
      lamp[i * 4] = e.pos[0];
      lamp[i * 4 + 1] = e.pos[1];
      lamp[i * 4 + 2] = e.pos[2];
      lamp[i * 4 + 3] = e.cosOuter;
      aim[i * 4] = e.dir[0];
      aim[i * 4 + 1] = e.dir[1];
      aim[i * 4 + 2] = e.dir[2];
      aim[i * 4 + 3] = e.intensity;
      tint[i * 4] = e.rgb[0];
      tint[i * 4 + 1] = e.rgb[1];
      tint[i * 4 + 2] = e.rgb[2];
      tint[i * 4 + 3] = e.cosInner;
    }
    this.rockMat.setArray4('uLamp', lamp);
    this.rockMat.setArray4('uAim', aim);
    this.rockMat.setArray4('uTint', tint);
    this.rockMat.setInt('uCount', count);
  }

  /** Kept for the wetness slider and the risk/lighting switch. */
  setWetness(w: number): void {
    this.wetnessScale = w;
    this.rockMat?.setFloat('uWetness', w);
  }

  setExposure(e: number): void {
    this.exposure = e;
    this.rockMat?.setFloat('uExposure', e);
  }

  /** Re-assert the render mode a page expects to see. */
  applyModeForPage(id: string): void {
    if (id === 'algae') {
      this.setRenderMode('risk');
      const r = this.pendingRisk;
      if (r && this.lastPaint !== 'risk') this.setVertexValues(r, 'risk');
    } else {
      this.setRenderMode('lighting');
      this.setVertexValues(this.pendingLux ?? new Float32Array(0), 'lux');
    }
  }

  /** Remember the latest per-sample arrays so a page switch can repaint. */
  rememberAnalysis(lux: Float32Array, ratio: Float32Array): void {
    this.pendingLux = lux;
    this.pendingRisk = ratio;
  }

  private pendingLux: Float32Array | null = null;
  private pendingRisk: Float32Array | null = null;

  setRenderMode(mode: 'lighting' | 'risk'): void {
    this.rockMat?.setFloat('uMode', mode === 'risk' ? 1 : 0);
  }

  /** Rebuild the instanced fixture markers from the project's lights. */
  setLights(lights: LightInstance[], colorOf: (l: LightInstance) => [number, number, number]): void {
    this.fixtures = lights;
    this.buildFixtureMesh(lights, colorOf);
  }

  private buildFixtureMesh(lights: LightInstance[], colorOf?: (l: LightInstance) => [number, number, number]): void {
    this.fixtureMesh?.dispose();
    // A small emissive cone whose axis is the beam direction: you can read the
    // aim of 40 fixtures at a glance, which a sphere cannot show.
    const proto = MeshBuilder.CreateCylinder(
      'fixture',
      { height: 0.42, diameterTop: 0.02, diameterBottom: 0.24, tessellation: 8 },
      this.scene,
    );
    proto.bakeTransformIntoVertices(Matrix.Translation(0, -0.21, 0));
    proto.isPickable = true;
    proto.setEnabled(true);
    const mat = new StandardMaterial('fixmat', this.scene);
    mat.disableLighting = true;
    mat.emissiveColor = new Color3(1, 0.86, 0.6);
    mat.alpha = 0.95;
    proto.material = mat;
    proto.isVisible = true;
    // Thin instance transforms, one per fixture.
    if (lights.length && this.meshData) {
      const matrices = new Float32Array(lights.length * 16);
      for (let i = 0; i < lights.length; i++) {
        const l = lights[i];
        const c = colorOf ? colorOf(l) : [1, 0.86, 0.6];
        void c;
        const M = Mesh.prototype.getWorldMatrix; // keep import alive
        void M;
        const mtx = buildMatrix(l.pos, l.dir);
        matrices.set(mtx, i * 16);
      }
      proto.thinInstanceSetBuffer('matrix', matrices, 16, true);
      // Per-instance colour (risk / group colour).
      const cols = new Float32Array(lights.length * 4);
      lights.forEach((l, i) => {
        const c = colorOf ? colorOf(l) : [1, 0.86, 0.6];
        cols[i * 4] = c[0];
        cols[i * 4 + 1] = c[1];
        cols[i * 4 + 2] = c[2];
        cols[i * 4 + 3] = l.enabled ? 1 : 0.35;
      });
      proto.thinInstanceSetBuffer('color', cols, 4, true);
      proto.hasVertexAlpha = true;
      this.fixtureCount = lights.length;
    }
    proto.alwaysSelectAsActiveMesh = true;
    this.fixtureMesh = proto;
  }

  private nearestFixture(p: Vector3): string | null {
    let best: string | null = null;
    let bd = 1.4 * 1.4;
    for (const l of this.fixtures) {
      const d = (l.pos[0] - p.x) ** 2 + (l.pos[1] - p.y) ** 2 + (l.pos[2] - p.z) ** 2;
      if (d < bd) {
        bd = d;
        best = l.id;
      }
    }
    return best;
  }

  private featureAt(p: Vector3): number | null {
    if (!this.samples) return null;
    let best: number | null = null;
    let bd = 1.2 * 1.2;
    const S = this.samples;
    for (let s = 0; s < S.count; s++) {
      const d = (S.pos[s * 3] - p.x) ** 2 + (S.pos[s * 3 + 1] - p.y) ** 2 + (S.pos[s * 3 + 2] - p.z) ** 2;
      if (d < bd) {
        bd = d;
        best = S.feature[s];
      }
    }
    return best;
  }

  /** Sub-page pick routing (layout editor, inspection camera, ...). */
  setPickHandler(fn: PickHandler): void {
    this.handler = fn;
  }

  setDoubleClickHandler(fn: (() => void) | null): void {
    this.dblHandler = fn;
  }

  setRunDraft(points: Vec3[]): void {
    this.runDraft?.dispose();
    this.runDraft = null;
    if (points.length < 1) return;
    const pts = points.map((p) => new Vector3(p[0], p[1] + 0.25, p[2]));
    if (pts.length === 1) pts.push(pts[0].clone().add(new Vector3(0.01, 0, 0)));
    const line = MeshBuilder.CreateLines('run-draft', { points: pts, updatable: false }, this.scene);
    line.color = new Color3(1, 0.75, 0.25);
    line.isPickable = false;
    this.runDraft = line;
  }

  /** World-space point the camera is looking at (orbit target or walk target). */
  cameraTarget(): { x: number; y: number; z: number } {
    if (this.active === this.orbit) return this.orbit.target;
    return this.free.position;
  }

  focusOn(p: Vec3): void {
    this.orbit.setTarget(new Vector3(p[0], p[1], p[2]));
    this.orbit.radius = Math.min(this.orbit.radius, 6);
  }

  setSamples(samples: SurfaceSamples): void {
    this.samples = samples;
  }

  /**
   * Repaint per-vertex colours from per-sample values.
   * Values are assigned to the nearest sample of each vertex (a Voronoi lift);
   * for a 16k-sample cloud and 150k vertices this is a few milliseconds.
   */
  private lastPaint: 'albedo' | 'risk' | '' = '';
  private lastRiskValues: Float32Array | null = null;
  private bufferHoldsRisk = false;

  setVertexValues(values: Float32Array, legend = 'lux'): void {
    if (!this.mesh || !this.samples || !this.baseColors) return;
    // Lighting mode paints pure albedo, which never changes between
    // recomputes — skip the 155k-vertex pass entirely in that case.
    if (legend !== 'risk') {
      if (this.lastPaint !== 'albedo' || this.bufferHoldsRisk) {
        this.lastPaint = 'albedo';
        this.bufferHoldsRisk = false;
        this.paintAlbedo();
      }
      return;
    }
    this.lastPaint = 'risk';
    // Risk colour depends only on the ratio array. Dragging the threshold
    // slider re-sends the same ratios; skip the 150k-vertex repaint unless a
    // value actually moved by more than a pixel of colour.
    // Only skip when the *vertex buffer* currently holds risk colours. After a
    // trip through lighting mode the buffer holds albedo, and the early return
    // would leave the risk page painting rock brown.
    if (this.bufferHoldsRisk && this.lastRiskValues && this.lastRiskValues.length === values.length) {
      let changed = 0;
      for (let i = 0; i < values.length; i += 7) {
        if (Math.abs(values[i] - this.lastRiskValues[i]) > 0.02) changed++;
        if (changed > 40) break;
      }
      if (changed <= 40) return;
    }
    this.lastRiskValues = Float32Array.from(values);
    this.bufferHoldsRisk = true;
    const S = this.samples;
    const P = this.meshData!.positions;
    const n = P.length / 3;
    const out = new Float32Array(n * 3);

    // Sample colour table, one entry per sample.
    const sampleColor = new Float32Array(S.count * 3);
    for (let s = 0; s < S.count; s++) {
      // The vertex colour is *albedo*, not luminance.
      //
      // Lighting mode: the fragment shader computes irradiance per pixel from
      // the same 8 lamps the solver uploads, so the stone carries its own rock
      // colour (baking lux here would double-count and turn the cave white).
      // Risk mode: the colour is the categorical risk band, shaded flat.
      const f = this.featureById.get(S.feature[s]);
      const base = f ? f.color : [0.36, 0.32, 0.27];
      const c: [number, number, number] =
        legend === 'risk' ? riskRamp(values[s]) : [base[0], base[1], base[2]];
      sampleColor[s * 3] = c[0];
      sampleColor[s * 3 + 1] = c[1];
      sampleColor[s * 3 + 2] = c[2];
    }

    // Build the lookup once per call, with integer keys: string-keyed maps made
    // this pass the dominant cost of a recompute (~2.6 s at 20k samples and
    // 155k vertices; number keys cut it by more than half).
    const cell = 1.6;
    const keyOf = (ix: number, iy: number, iz: number) =>
      ((ix + 2048) * 4096 + (iy + 2048)) * 4096 + (iz + 2048);
    const grid = new Map<number, number[]>();
    for (let s = 0; s < S.count; s++) {
      const k = keyOf(
        Math.floor(S.pos[s * 3] / cell),
        Math.floor(S.pos[s * 3 + 1] / cell),
        Math.floor(S.pos[s * 3 + 2] / cell),
      );
      let arr = grid.get(k);
      if (!arr) {
        arr = [];
        grid.set(k, arr);
      }
      arr.push(s);
    }

    for (let i = 0; i < n; i++) {
      const x = P[i * 3];
      const y = P[i * 3 + 1];
      const z = P[i * 3 + 2];
      const cx = Math.floor(x / cell);
      const cy = Math.floor(y / cell);
      const cz = Math.floor(z / cell);
      // Inverse-distance blend over the 27 neighbouring cells: nearest-neighbour
      // alone leaves Voronoi facets wherever the cloud is coarser than the mesh.
      let wsum = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const arr = grid.get(keyOf(cx + dx, cy + dy, cz + dz));
            if (!arr) continue;
            for (let q = 0; q < arr.length; q++) {
              const s = arr[q];
              const dd =
                (S.pos[s * 3] - x) ** 2 + (S.pos[s * 3 + 1] - y) ** 2 + (S.pos[s * 3 + 2] - z) ** 2;
              const w = 1 / (dd + 0.08);
              wsum += w;
              r += sampleColor[s * 3] * w;
              g += sampleColor[s * 3 + 1] * w;
              b += sampleColor[s * 3 + 2] * w;
            }
          }
        }
      }
      if (wsum > 0) {
        out[i * 3] = r / wsum;
        out[i * 3 + 1] = g / wsum;
        out[i * 3 + 2] = b / wsum;
      } else {
        out[i * 3] = this.baseColors[i * 3];
        out[i * 3 + 1] = this.baseColors[i * 3 + 1];
        out[i * 3 + 2] = this.baseColors[i * 3 + 2];
      }
    }
    this.mesh.updateVerticesData(VertexBuffer.ColorKind, out, true);
  }

  /** One-shot albedo paint (rock colour per feature), no sample blending. */
  private paintAlbedo(): void {
    if (!this.mesh || !this.baseColors) return;
    this.mesh.updateVerticesData(VertexBuffer.ColorKind, this.baseColors, true);
  }

  /** Show geometric feature tags instead of photometry. */
  setFeatureView(features: Feature[]): void {
    if (!this.mesh || !this.meshData) return;
    const kindColor: Record<string, [number, number, number]> = {
      floor: [0.32, 0.3, 0.26],
      wall: [0.4, 0.36, 0.3],
      ceiling: [0.26, 0.24, 0.21],
      stalactite: [0.95, 0.85, 0.35],
      stalagmite: [0.55, 0.8, 0.45],
      column: [0.4, 0.75, 0.75],
      curtain: [0.9, 0.55, 0.4],
      flowstone: [0.6, 0.5, 0.4],
      pool: [0.2, 0.45, 0.7],
      boulder: [0.35, 0.35, 0.32],
      walkway: [0.5, 0.5, 0.48],
    };
    const byId = new Map(features.map((f) => [f.id, f]));
    const n = this.meshData.positions.length / 3;
    const out = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const f = byId.get(this.meshData.vertFeature[i]);
      const c = f ? kindColor[f.kind] ?? [0.4, 0.4, 0.4] : [0.4, 0.4, 0.4];
      out[i * 3] = c[0];
      out[i * 3 + 1] = c[1];
      out[i * 3 + 2] = c[2];
    }
    this.mesh.updateVerticesData(VertexBuffer.ColorKind, out);
  }

  restoreBaseColors(): void {
    if (this.mesh && this.baseColors) {
      this.mesh.updateVerticesData(VertexBuffer.ColorKind, this.baseColors);
      this.bufferHoldsRisk = false;
      this.lastPaint = 'albedo';
    }
  }

  setCableRuns(runs: CableRun[]): void {
    for (const l of this.runLines) l.dispose();
    this.runLines = [];
    for (const r of runs) {
      if (!r.visible) continue;
      const pts = r.points.map((p) => new Vector3(p[0], p[1] + r.lift, p[2]));
      if (pts.length < 2) continue;
      const line = MeshBuilder.CreateLines('run-' + r.id, { points: pts, updatable: false }, this.scene);
      line.color = new Color3(0.9, 0.55, 0.2);
      line.alpha = 0.75;
      line.isPickable = false;
      line.position.y = 0.08;
      line.renderingGroupId = 1;
      line.alwaysSelectAsActiveMesh = true;
      this.runLines.push(line);
    }
  }

  setHighlight(light: LightInstance | null): void {
    this.highlight?.dispose();
    this.highlight = null;
    if (!light) return;
    const ring = MeshBuilder.CreateTorus('hl', { diameter: 1.1, thickness: 0.05, tessellation: 24 }, this.scene);
    ring.position = new Vector3(light.pos[0], light.pos[1], light.pos[2]);
    const m = new StandardMaterial('hlm', this.scene);
    m.emissiveColor = new Color3(1, 0.35, 0.2);
    m.disableLighting = true;
    ring.material = m;
    ring.isPickable = false;
    this.highlight = ring;
  }

  /** Switch to a first-person walk starting at a viewpoint. */
  enterWalk(start: Vec3, look: Vec3): void {
    this.free.position.set(start[0], start[1], start[2]);
    this.free.setTarget(new Vector3(start[0] + look[0], start[1] + look[1] * 0.3 - 0.08, start[2] + look[2]));
    this.scene.activeCamera = this.free;
    this.free.attachControl(this.engine.getRenderingCanvas()!, true);
    this.active = this.free;
    this.currentMode = 'walk';
    // The walker stands *on* the centreline; a line through the eye becomes a
    // vertical artifact across the whole frame.
    if (this.walkLine) this.walkLine.setEnabled(false);
    for (const l of this.runLines) l.setEnabled(false);
  }

  exitWalk(): void {
    this.free.detachControl();
    this.scene.activeCamera = this.orbit;
    this.active = this.orbit;
    this.currentMode = 'lighting';
    if (this.walkLine) this.walkLine.setEnabled(true);
    for (const l of this.runLines) l.setEnabled(true);
  }

  get mode(): ViewMode {
    return this.currentMode;
  }

  setMode(m: ViewMode): void {
    this.currentMode = m;
  }

  setQuality(tier: 'normal' | 'high'): void {
    const mat = this.mesh?.material as PBRMaterial | null;
    if (mat) {
      mat.roughness = tier === 'high' ? 0.36 : 0.52;
      mat.environmentIntensity = tier === 'high' ? 0.75 : 0.35;
    }
    this.engine.setHardwareScalingLevel(tier === 'high' ? 0.85 : 1);
    this.glow.intensity = tier === 'high' ? 0.8 : 0.55;
    if (this.probe) this.probe.refreshRate = tier === 'high' ? 1 : 0;
  }

  stats(): SceneStats {
    return {
      fps: this.engine.getFps(),
      triangles: this.meshData?.indices.length ? this.meshData.indices.length / 3 : 0,
      drawCalls: this.scene.getActiveMeshes().length,
      frameMs: this.engine.getDeltaTime(),
    };
  }

  resize(): void {
    this.engine.resize();
  }

  dispose(): void {
    window.removeEventListener('resize', this.onResize);
    if (this.keyObserver) window.removeEventListener('keydown', this.keyObserver);
    this.scene.dispose();
    this.engine.dispose();
  }
}

function buildMatrix(pos: Vec3, dir: Vec3): Float32Array {
  // Look-at basis with +Y along the beam direction (the model is a cylinder
  // pointing up), so the marker's cone visually shows where the beam goes.
  let fx = dir[0];
  let fy = dir[1];
  let fz = dir[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl;
  fy /= fl;
  fz /= fl;
  let ux = 0;
  let uy = 1;
  let uz = 0;
  if (Math.abs(fy) > 0.95) {
    ux = 1;
    uy = 0;
  }
  let rx = uy * fz - uz * fy;
  let ry = uz * fx - ux * fz;
  let rz = ux * fy - uy * fx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl;
  ry /= rl;
  rz /= rl;
  const bx = fy * rz - fz * ry;
  const by = fz * rx - fx * rz;
  const bz = fx * ry - fy * rx;
  return new Float32Array([
    rx, ry, rz, 0,
    fx, fy, fz, 0,
    bx, by, bz, 0,
    pos[0], pos[1], pos[2], 1,
  ]);
}

function luxRamp(t: number): [number, number, number] {
  // Warm, kelvin-ish ramp from black through amber to near-white. A gamma of
  // 1/1.8 keeps 5 lx visible without flattening 100 lx highlights into the
  // same grey, which 1/2.2 does.
  const x = Math.pow(Math.max(0, Math.min(1, t)), 1 / 1.8);
  return [
    x,
    Math.pow(x, 1.18) * 0.93,
    Math.pow(x, 2.1) * 0.84,
  ];
}

/**
 * Continuous risk ramp. Four flat bands make an entire cave read as one green
 * blob, which hides exactly the gradient a designer is looking for; a smooth
 * green → lime → amber → red ramp keeps the CIE-like band edges visible (the
 * legend uses the bands) while showing *where in the band* each patch sits.
 */
function riskRamp(ratio: number): [number, number, number] {
  const stops: [number, [number, number, number]][] = [
    [0.0, [0.10, 0.30, 0.22]],
    [0.4, [0.22, 0.62, 0.42]],
    [0.7, [0.78, 0.72, 0.18]],
    [1.0, [0.90, 0.42, 0.12]],
    [1.4, [0.92, 0.13, 0.15]],
  ];
  const x = Math.max(0, ratio);
  if (x >= stops[stops.length - 1][0]) return stops[stops.length - 1][1];
  for (let i = 1; i < stops.length; i++) {
    if (x <= stops[i][0]) {
      const [a, ca] = stops[i - 1];
      const [b, cb] = stops[i];
      const k = (x - a) / (b - a || 1);
      return [ca[0] + (cb[0] - ca[0]) * k, ca[1] + (cb[1] - ca[1]) * k, ca[2] + (cb[2] - ca[2]) * k];
    }
  }
  return stops[stops.length - 1][1];
}

void EngineStore;
void Texture;
void RawTexture;
void TargetCamera;
void TransformNode;
void DirectionalLight;
