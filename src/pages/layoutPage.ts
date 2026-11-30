// 页面 3：布灯设计 —— 贴墙/藏石后/埋地/顶装灯位，射线定位，朝向编辑，线槽走线
import type { LampPlacement, MountMode, Vec3 } from "../core/types";
import { h, toast, badge, select, fmt, numberInput } from "../ui/dom";
import type { PageModule } from "../ui/router";
import { store } from "../core/store";
import { session } from "../app/session";
import { getEngine, syncSceneLamps } from "../app/viewport";
import { norm, sub, uid, v3 } from "../core/vecmath";
import { Vector3 } from "@babylonjs/core";

const MOUNT_LABEL: Record<MountMode, string> = {
  wall: "贴洞壁",
  "behind-rock": "藏石头后",
  ground: "地面埋灯",
  track: "线槽灯",
  ceiling: "顶部安装",
};

export const layoutPage: PageModule = {
  title: "布灯设计",
  icon: "📍",
  render(container) {
    if (!session.cave) {
      container.append(h("div", { class: "empty" }, "请先在「洞穴模型」页生成或加载洞穴"));
      return;
    }
    const engine = getEngine();
    syncSceneLamps();

    container.append(
      h("h2", { class: "page-title" }, "布灯设计"),
      h("p", { class: "lede" }, "在 3D 视图中点击洞壁放置灯具，选择安装方式与型号；拖动朝向球改变照射方向。线槽沿游步道侧壁走线，可分段编辑。")
    );

    let placeMode: MountMode = "wall";
    let selectedId: string | null = null;

    // ---- 放置工具条 ----
    const modeSel = select(placeMode, (Object.keys(MOUNT_LABEL) as MountMode[]).map((m) => ({ value: m, label: MOUNT_LABEL[m] })), (v) => (placeMode = v as MountMode));
    const modelSel = select(
      store.project.lamps[0]?.modelId ?? store.project.luminaires[0]?.id ?? "",
      store.project.luminaires.map((m) => ({ value: m.id, label: m.name })),
      () => void 0
    ) as HTMLSelectElement;
    const zoneSel = select(
      store.project.lamps[0]?.zoneId ?? store.project.zones[0]?.id ?? "",
      store.project.zones.map((z) => ({ value: z.id, label: z.name })),
      () => void 0
    ) as HTMLSelectElement;

    const hint = h("div", { class: "hud", id: "layout-hud" }, "点击洞壁放置灯具；点击已有灯位可选中编辑");
    document.getElementById("viewport-host")!.append(hint);

    // 画布点击：优先选中灯位，否则在洞壁放新灯
    const canvas = engine.engine.getRenderingCanvas()!;
    const onPointer = (evt: PointerEvent) => {
      if (evt.button !== 0) return;
      const rect = canvas.getBoundingClientRect();
      const pick = engine.pickFromScreen(evt.clientX - rect.left, evt.clientY - rect.top);
      if (!pick) {
        selectLamp(null);
        return;
      }
      // 命中点略向内偏移作为灯位（埋地灯向下、藏灯位更贴壁）
      const n = { x: pick.normal.x, y: pick.normal.y, z: pick.normal.z };
      const offset: Record<MountMode, number> = { wall: 0.18, "behind-rock": 0.55, ground: -0.12, track: 0.25, ceiling: 0.18 };
      const pos: Vec3 = {
        x: pick.point.x - n.x * offset[placeMode],
        y: pick.point.y - n.y * offset[placeMode],
        z: pick.point.z - n.z * offset[placeMode],
      };
      const direction = placeMode === "ground" || placeMode === "ceiling" ? norm(v3(-n.x, -n.y, -n.z)) : norm(v3(-n.x, -n.y * 0.4, -n.z));
      addLamp(pos, direction);
    };
    canvas.addEventListener("pointerdown", onPointer);

    function addLamp(position: Vec3, direction: Vec3): void {
      const modelId = modelSel.value || store.project.luminaires[0]?.id;
      if (!modelId) return toast("请先在灯具库建立型号", "error");
      const lamp: LampPlacement = {
        id: uid("lamp"),
        modelId,
        position,
        direction,
        mount: placeMode,
        zoneId: zoneSel.value || store.project.zones[0].id,
        efficiency: placeMode === "behind-rock" ? 0.72 : placeMode === "ground" ? 0.92 : 0.88,
        conduitId: store.project.conduits[0]?.id ?? "conduit_main",
        enabled: true,
      };
      store.update((p) => p.lamps.push(lamp));
      syncSceneLamps();
      session.invalidateLamps([lamp.id]);
      selectLamp(lamp.id);
      toast(`已添加${MOUNT_LABEL[placeMode]}灯位`, "ok");
    }

    // ---- 灯位列表 + 编辑 ----
    const listHost = h("div");
    const editorHost = h("div");
    container.append(
      h("h3", { class: "group" }, "放置参数"),
      h("div", { class: "card" },
        h("div", { class: "row" }, h("label", {}, "安装方式"), modeSel),
        h("div", { class: "row" }, h("label", {}, "灯具型号"), modelSel),
        h("div", { class: "row" }, h("label", {}, "所属分区"), zoneSel),
        h("p", { class: "muted", style: "font-size:12px" }, "藏石头后效率按 0.72 计（杂散光损失），埋地灯 0.92，壁装 0.88")
      ),
      h("h3", { class: "group" }, `灯位列表（${store.project.lamps.length}）`),
      listHost,
      h("div", { class: "section-actions" },
        h("button", { onclick: () => autoSpread() }, "沿游步道均布灯位"),
        h("button", { class: "danger", onclick: () => clearAll() }, "清空全部灯位")
      ),
      editorHost
    );

    function renderList(): void {
      listHost.replaceChildren();
      const modelMap = new Map(store.project.luminaires.map((m) => [m.id, m]));
      listHost.append(
        h("div", { class: "table-wrap" },
          h("table", {},
            h("thead", {}, h("tr", {}, h("th", {}, "#"), h("th", {}, "方式"), h("th", {}, "型号"), h("th", {}, "分区"), h("th", {}, "状态"))),
            h("tbody", {}, ...store.project.lamps.map((l, i) => {
              const z = store.project.zones.find((zz) => zz.id === l.zoneId);
              return h("tr", {
                style: `cursor:pointer;${l.id === selectedId ? "background:rgba(217,160,91,0.12)" : ""}`,
                onclick: () => selectLamp(l.id),
              },
                h("td", { class: "mono" }, String(i + 1)),
                h("td", {}, MOUNT_LABEL[l.mount]),
                h("td", {}, modelMap.get(l.modelId)?.name ?? h("span", { style: "color:var(--danger)" }, "型号缺失")),
                h("td", {}, z?.name ?? "—"),
                h("td", {}, l.enabled ? badge("启用", "ok") : badge("停用", "muted"))
              );
            }))
          )
        )
      );
    }

    function selectLamp(id: string | null): void {
      selectedId = id;
      renderList();
      renderEditor();
      // 相机聚焦
      if (id) {
        const lamp = store.project.lamps.find((l) => l.id === id);
        if (lamp) {
          engine.camera.target = new Vector3(lamp.position.x, lamp.position.y, lamp.position.z);
          engine.camera.radius = Math.min(engine.camera.radius, 18);
        }
      }
    }

    function renderEditor(): void {
      editorHost.replaceChildren();
      if (!selectedId) return;
      const lamp = store.project.lamps.find((l) => l.id === selectedId);
      if (!lamp) return;
      const editingId = selectedId;
      const update = (mut: (l: LampPlacement) => void) => {
        store.update((p) => {
          const target = p.lamps.find((l) => l.id === editingId);
          if (target) mut(target);
        });
        syncSceneLamps();
        session.invalidateLamps([editingId]);
      };

      const dirPreset = (dir: Vec3) => h("div", { class: "btn-row" },
        h("button", { onclick: () => update((l) => (l.direction = dir)) }, "照向洞内"),
        h("button", { onclick: () => update((l) => (l.direction = { x: 0, y: lamp.mount === "ground" ? 1 : -1, z: 0 })) }, lamp.mount === "ground" ? "垂直向上" : "垂直向下"),
        h("button", { onclick: () => aimAtWalkway(lamp, update) }, "对准游步道")
      );

      editorHost.append(
        h("h3", { class: "group" }, "灯位编辑"),
        h("div", { class: "card" },
          h("div", { class: "row" }, h("label", {}, "安装方式"), select(lamp.mount, (Object.keys(MOUNT_LABEL) as MountMode[]).map((m) => ({ value: m, label: MOUNT_LABEL[m] })), (v) => update((l) => (l.mount = v as MountMode)))),
          h("div", { class: "row" }, h("label", {}, "灯具型号"), select(lamp.modelId, store.project.luminaires.map((m) => ({ value: m.id, label: m.name })), (v) => update((l) => (l.modelId = v)))),
          h("div", { class: "row" }, h("label", {}, "所属分区"), select(lamp.zoneId, store.project.zones.map((z) => ({ value: z.id, label: z.name })), (v) => update((l) => (l.zoneId = v)))),
          h("div", { class: "row" }, h("label", {}, "位置 X"), numberInput(lamp.position.x, 0.1, (v) => update((l) => (l.position.x = v)))),
          h("div", { class: "row" }, h("label", {}, "位置 Y"), numberInput(lamp.position.y, 0.1, (v) => update((l) => (l.position.y = v)))),
          h("div", { class: "row" }, h("label", {}, "位置 Z"), numberInput(lamp.position.z, 0.1, (v) => update((l) => (l.position.z = v)))),
          h("div", { class: "row" }, h("label", {}, "朝向 X"), numberInput(lamp.direction.x, 0.05, (v) => update((l) => (l.direction = norm({ ...l.direction, x: v }))))),
          h("div", { class: "row" }, h("label", {}, "朝向 Y"), numberInput(lamp.direction.y, 0.05, (v) => update((l) => (l.direction = norm({ ...l.direction, y: v }))))),
          h("div", { class: "row" }, h("label", {}, "朝向 Z"), numberInput(lamp.direction.z, 0.05, (v) => update((l) => (l.direction = norm({ ...l.direction, z: v }))))),
          h("div", { class: "row" }, h("label", {}, "效率系数"), numberInput(lamp.efficiency, 0.01, (v) => update((l) => (l.efficiency = Math.min(1, Math.max(0.2, v)))), { min: 0.2, max: 1 })),
          h("div", { class: "row" }, h("label", {}, "朝向快捷"), dirPreset(lamp.direction)),
          h("div", { class: "section-actions" },
            h("button", { onclick: () => update((l) => (l.enabled = !l.enabled)) }, lamp.enabled ? "停用" : "启用"),
            h("button", { class: "danger", onclick: () => removeLamp(lamp.id) }, "删除灯位")
          )
        ),
        h("div", { class: "card" }, h("div", { class: "card-title" }, "线槽"), conduitEditor(lamp))
      );
    }

    function conduitEditor(lamp: LampPlacement): HTMLElement {
      const sel2 = select(lamp.conduitId, store.project.conduits.map((c) => ({ value: c.id, label: c.name })), (v) =>
        store.update((p) => {
          const t = p.lamps.find((l) => l.id === lamp.id);
          if (t) t.conduitId = v;
        })
      );
      return h("div", {}, h("div", { class: "row" }, h("label", {}, "接入线槽"), sel2), h("div", { class: "muted", style: "font-size:12px" }, "同槽灯位串接供电，线槽走向见下方列表"));
    }

    function aimAtWalkway(lamp: LampPlacement, update: (m: (l: LampPlacement) => void) => void): void {
      const walk = session.cave?.walkway ?? [];
      if (walk.length === 0) return;
      let best = walk[0],
        bd = Infinity;
      for (const w of walk) {
        const d = (w.x - lamp.position.x) ** 2 + (w.y - lamp.position.y) ** 2 + (w.z - lamp.position.z) ** 2;
        if (d < bd) {
          bd = d;
          best = w;
        }
      }
      update((l) => (l.direction = norm(sub(best, l.position))));
    }

    function removeLamp(id: string): void {
      store.update((p) => (p.lamps = p.lamps.filter((l) => l.id !== id)));
      selectedId = null;
      syncSceneLamps();
      session.invalidateLamps([id]);
      renderList();
      renderEditor();
    }

    function autoSpread(): void {
      const walk = session.cave?.walkway;
      const modelId = modelSel.value || store.project.luminaires[0]?.id;
      if (!walk || !modelId) return toast("缺少游步道或灯具型号", "error");
      const step = Math.max(1, Math.floor(walk.length / 36));
      const added: string[] = [];
      store.update((p) => {
        for (let i = 1; i < walk.length - 1; i += step) {
          const w = walk[i];
          const lamp: LampPlacement = {
            id: uid("lamp"),
            modelId,
            position: { x: w.x + (i % 2 === 0 ? 1.6 : -1.6), y: w.y + 1.4, z: w.z },
            direction: norm(sub(w, { x: w.x + (i % 2 === 0 ? 1.6 : -1.6), y: w.y + 1.4, z: w.z })),
            mount: "wall",
            zoneId: zoneSel.value,
            efficiency: 0.88,
            conduitId: p.conduits[0]?.id ?? "conduit_main",
            enabled: true,
          };
          p.lamps.push(lamp);
          added.push(lamp.id);
        }
      });
      syncSceneLamps();
      session.invalidateLamps(added);
      renderList();
      toast(`已均布 ${added.length} 个灯位`, "ok");
    }

    function clearAll(): void {
      if (!confirm("确认清空全部灯位？")) return;
      store.update((p) => (p.lamps = []));
      selectedId = null;
      syncSceneLamps();
      session.invalidateLamps([]);
      renderList();
      renderEditor();
    }

    // ---- 线槽管理 ----
    const conduitHost = h("div");
    container.append(h("h3", { class: "group" }, "线槽走向"), conduitHost);
    function renderConduits(): void {
      conduitHost.replaceChildren();
      for (const c of store.project.conduits) {
        const totalLen = c.points.reduce((sum, p, i) => (i === 0 ? 0 : sum + dist3(p, c.points[i - 1])), 0);
        conduitHost.append(
          h("div", { class: "card" },
            h("div", { class: "card-title" }, c.name, badge(`${fmt(totalLen, 1)} m`, "info"), badge(`${store.project.lamps.filter((l) => l.conduitId === c.id).length} 灯`, "muted")),
            h("div", { class: "kv" },
              h("span", { class: "k" }, "折点数"), h("span", { class: "mono" }, String(c.points.length)),
              h("span", { class: "k" }, "起点"), h("span", { class: "mono" }, `${fmt(c.points[0]?.x)}, ${fmt(c.points[0]?.y)}, ${fmt(c.points[0]?.z)}`),
              h("span", { class: "k" }, "终点"), h("span", { class: "mono" }, `${fmt(c.points.at(-1)?.x)}, ${fmt(c.points.at(-1)?.y)}, ${fmt(c.points.at(-1)?.z)}`)
            ),
            h("div", { class: "section-actions" },
              h("button", { onclick: () => regenerateConduit(c.id) }, "沿游步道重生成"),
              h("button", { class: "danger", onclick: () => deleteConduit(c.id) }, "删除线槽")
            )
          )
        );
      }
      conduitHost.append(h("button", { class: "ghost", onclick: addConduit }, "＋ 新增空线槽"));
    }
    function regenerateConduit(id: string): void {
      const walk = session.cave?.walkway ?? [];
      store.update((p) => {
        const c = p.conduits.find((x) => x.id === id);
        if (c) c.points = walk.map((w) => ({ x: w.x, y: w.y + 1.8, z: w.z }));
      });
      renderConduits();
      toast("线槽已沿游步道侧壁 1.8m 重新生成", "ok");
    }
    function deleteConduit(id: string): void {
      store.update((p) => (p.conduits = p.conduits.filter((c) => c.id !== id)));
      renderConduits();
    }
    function addConduit(): void {
      store.update((p) => p.conduits.push({ id: uid("conduit"), name: `线槽 ${p.conduits.length + 1}`, points: session.cave?.walkway.slice(0, 2) ?? [] }));
      renderConduits();
    }

    renderList();
    renderConduits();

    const unsub = store.subscribe(() => {
      renderList();
    });

    return () => {
      canvas.removeEventListener("pointerdown", onPointer);
      document.getElementById("layout-hud")?.remove();
      unsub();
    };
  },
};

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}
