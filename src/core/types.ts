// 全局共享数据模型 —— 洞穴、灯具、布灯、藻类计算、调度、巡检

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type CaveFeatureType = "stalactite" | "stalagmite" | "curtain" | "hall" | "narrow";

/** 洞穴特征标注（钟乳石 / 石笋 / 石幔 / 大厅 / 窄道） */
export interface CaveFeature {
  id: string;
  type: CaveFeatureType;
  name: string;
  /** 特征在网格上的顶点索引范围或中心点 */
  center: Vec3;
  radius: number;
  note?: string;
}

/** 洞穴表面采样小片 —— 藻类/照度计算的最小单元 */
export interface SurfacePatch {
  id: number;
  center: Vec3;
  normal: Vec3;
  area: number;
  featureId?: string;
}

/** 洞穴元数据（网格二进制单独存） */
export interface CaveModel {
  id: string;
  name: string;
  source: "procedural" | "pointcloud";
  createdAt: number;
  /** 网格包围盒 */
  bounds: { min: Vec3; max: Vec3 };
  vertexCount: number;
  triangleCount: number;
  features: CaveFeature[];
  /** 游步道折线点 */
  walkway: Vec3[];
  /** 网格数据在 IndexedDB blob 存储中的 key */
  geometryKey: string;
  /** 表面采样片 key */
  patchesKey: string;
}

/** 可序列化网格 */
export interface MeshData {
  positions: Float32Array;
  indices: Uint32Array;
  normals: Float32Array;
  /** 每个顶点关联的特征 id（无则空字符串） */
  featureTags: string[];
}

/** IES 光度文件解析结果 */
export interface IESPhotometry {
  fileName: string;
  nTilt: number;
  nAngles: number;
  /** 垂直角（度，0=光轴正下方） */
  verticalAngles: number[];
  /** 水平角（度） */
  horizontalAngles: number[];
  /** 坎德拉/1000lm，[horizontal][vertical] */
  candela: number[][];
  inputPower: number;
  totalLumens: number;
}

/** 灯具型号库条目 */
export interface LuminaireModel {
  id: string;
  name: string;
  manufacturer?: string;
  /** 额定功率 W */
  powerW: number;
  /** 光通量 lm */
  lumens: number;
  /** 色温 K */
  colorTemp: number;
  /** 光束角（度，全角） */
  beamAngle: number;
  /** 截光角 / 眩光控制角（度） */
  cutoffAngle: number;
  /** 相对光谱功率分布，380-780nm 每 10nm 一个采样 */
  spectrum: number[];
  /** 显色指数 */
  cri?: number;
  /** 防水等级 */
  ipRating?: string;
  ies?: IESPhotometry;
  note?: string;
}

export type MountMode = "wall" | "behind-rock" | "ground" | "track" | "ceiling";

/** 布灯实例 */
export interface LampPlacement {
  id: string;
  modelId: string;
  position: Vec3;
  /** 朝向（单位向量，灯光主方向） */
  direction: Vec3;
  mount: MountMode;
  /** 所属分区 id */
  zoneId: string;
  /** 0-1 调光/遮挡系数（藏灯位的杂散光损失） */
  efficiency: number;
  /** 线槽 id，相同 id 的灯串在同一条线槽上 */
  conduitId: string;
  /** 自定义亮灯时段覆盖（缺省用分区时段） */
  scheduleOverride?: number[];
  enabled: boolean;
  note?: string;
}

/** 线槽走向（折线） */
export interface Conduit {
  id: string;
  name: string;
  points: Vec3[];
}

export interface LightingZone {
  id: string;
  name: string;
  color: string;
}

/** 巡检记录（挂在灯位上） */
export interface InspectionRecord {
  id: string;
  lampId: string;
  time: number;
  inspector: string;
  status: "ok" | "broken" | "dirty" | "algae";
  note: string;
  /** 照片在 IndexedDB 的 blob key 列表 */
  photoKeys: string[];
}

/** 项目根对象 */
export interface Project {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  caveId?: string;
  luminaires: LuminaireModel[];
  lamps: LampPlacement[];
  conduits: Conduit[];
  zones: LightingZone[];
  inspections: InspectionRecord[];
  /** 24 小时 × 每分区的亮度系数 0-1，key=zoneId */
  schedules: Record<string, number[]>;
  /** 藻类阈值配置 */
  algaeConfig: AlgaeConfig;
}

export interface AlgaeConfig {
  /** DLI 预警阈值 mol/m²/d */
  warnDLI: number;
  /** DLI 超标阈值 mol/m²/d */
  dangerDLI: number;
  /** 每日运营时长基准（小时），用于无排期时的默认计算 */
  defaultHours: number;
}

// ---------- Worker 计算消息 ----------

export interface LampRuntime {
  id: string;
  position: Vec3;
  direction: Vec3;
  beamAngle: number;
  cutoffAngle: number;
  lumens: number;
  /** 额定功率 W，用于能耗统计 */
  powerW: number;
  spectrum: number[];
  efficiency: number;
  enabled: boolean;
  ies?: IESPhotometry;
  /** 当日实际亮灯小时数（由调度算出） */
  dailyHours: number;
  /** 当日平均调光系数 */
  avgDim: number;
}

/** 每片表面的计算结果 */
export interface PatchResult {
  patchId: number;
  lux: number;
  dli: number;
  par: number;
  /** 藻类风险等级 */
  risk: "safe" | "warn" | "danger";
  /** 主要贡献灯 id */
  dominantLamp?: string;
}

export interface AlgaeResult {
  version: number;
  computedAt: number;
  patches: PatchResult[];
  /** 风险统计 */
  stats: { safe: number; warn: number; danger: number; maxDLI: number; avgDLI: number };
  /** 每盏灯造成的 DLI 贡献占比（用于定位责任灯） */
  lampContribution: Record<string, number>;
  /** 日总能耗 kWh */
  dailyEnergyKwh: number;
}

export type WorkerRequest =
  | {
      type: "compute";
      reqId: number;
      lamps: LampRuntime[];
      patches: SurfacePatch[];
      config: AlgaeConfig;
      /** 可见性矩阵：对每 patch，可见灯 id 列表（主线程 raycast 提供，缺省视为全可见） */
      visibility?: Record<number, string[]>;
      /** 增量：只重算这些灯，patch 上其余灯贡献沿用 base */
      changedLampIds?: string[];
      base?: PatchResult[];
    }
  | { type: "glare"; reqId: number; viewpoints: GlareViewpoint[]; lamps: LampRuntime[]; visibility?: Record<number, string[]> };

export interface GlareViewpoint {
  id: number;
  position: Vec3;
  /** 水平注视方向 */
  lookDir: Vec3;
  fovDeg: number;
}

export interface GlareHit {
  viewpointId: number;
  lampId: string;
  angleDeg: number;
  veilingLuminance: number;
  level: "none" | "perceptible" | "disturbing" | "intolerable";
}

export interface GlareResult {
  hits: GlareHit[];
  worstPerView: Record<number, GlareHit | undefined>;
}

export type WorkerResponse =
  | { type: "progress"; reqId: number; done: number; total: number }
  | { type: "algae"; reqId: number; result: AlgaeResult }
  | { type: "glare"; reqId: number; result: GlareResult }
  | { type: "error"; reqId: number; message: string };
