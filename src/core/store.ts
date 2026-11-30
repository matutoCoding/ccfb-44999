// 极简发布订阅状态容器 + 项目持久化
import type { Project } from "./types";
import { idb, STORES } from "./db";
import { uid } from "./vecmath";

type Listener = () => void;

function defaultSchedule(): number[] {
  // 24 小时：8:00-18:00 全开，其余关闭
  return Array.from({ length: 24 }, (_, h) => (h >= 8 && h < 18 ? 1 : 0));
}

export function createProject(name = "默认溶洞照明项目"): Project {
  const now = Date.now();
  const zoneA = "zone_main";
  return {
    id: uid("proj"),
    name,
    createdAt: now,
    updatedAt: now,
    luminaires: [],
    lamps: [],
    conduits: [],
    zones: [
      { id: zoneA, name: "主游线区", color: "#ffb86b" },
      { id: "zone_hall", name: "大厅区", color: "#7ec8ff" },
      { id: "zone_accent", name: "特色景观点", color: "#b58cff" },
    ],
    inspections: [],
    schedules: {
      [zoneA]: defaultSchedule(),
      zone_hall: defaultSchedule(),
      zone_accent: defaultSchedule(),
    },
    algaeConfig: { warnDLI: 0.3, dangerDLI: 0.8, defaultHours: 10 },
  };
}

class ProjectStore {
  project: Project = createProject();
  private listeners = new Set<Listener>();
  private saveTimer: number | null = null;

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
    this.queueSave();
  }

  /** 局部修改后通知（所有 mutation 走这里） */
  update(mutator: (p: Project) => void): void {
    mutator(this.project);
    this.project.updatedAt = Date.now();
    this.emit();
  }

  replace(p: Project, silent = false): void {
    this.project = p;
    if (silent) this.listeners.forEach((fn) => fn());
    else this.emit();
  }

  private queueSave(): void {
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      void idb.put(STORES.project, this.project);
      this.saveTimer = null;
    }, 250);
  }

  async loadLatest(): Promise<boolean> {
    const all = await idb.getAll<Project>(STORES.project);
    if (all.length === 0) return false;
    all.sort((a, b) => b.updatedAt - a.updatedAt);
    const loaded = all[0];
    // 迁移：早期版本沿用了露天农业阈值（3/6），升级为洞穴弱光标准
    if (loaded.algaeConfig.warnDLI >= 2 && loaded.algaeConfig.dangerDLI >= 5) {
      loaded.algaeConfig.warnDLI = 0.3;
      loaded.algaeConfig.dangerDLI = 0.8;
    }
    // silent：加载已有项目不触发自动保存，避免空项目竞态覆盖库数据
    this.replace(loaded, true);
    return true;
  }

  async saveNow(): Promise<void> {
    await idb.put(STORES.project, this.project);
  }
}

export const store = new ProjectStore();
