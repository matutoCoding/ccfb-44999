// 页面 8：巡检记录 —— 挂在灯位上的坏灯/脏灯/长藻记录，照片存 IndexedDB blob
import type { InspectionRecord, LampPlacement } from "../core/types";
import { h, toast, badge, fmt } from "../ui/dom";
import type { PageModule } from "../ui/router";
import { store } from "../core/store";
import { deleteBlob, loadPhoto, savePhoto } from "../core/db";
import { uid } from "../core/vecmath";
import { getEngine, syncSceneLamps } from "../app/viewport";
import { Vector3 } from "@babylonjs/core";

const STATUS: { value: InspectionRecord["status"]; label: string; badge: "ok" | "warn" | "danger" | "info" }[] = [
  { value: "ok", label: "正常", badge: "ok" },
  { value: "broken", label: "坏灯", badge: "danger" },
  { value: "dirty", label: "脏灯", badge: "warn" },
  { value: "algae", label: "长藻", badge: "info" },
];

export const inspectionPage: PageModule = {
  title: "巡检记录",
  icon: "🔧",
  render(container) {
    const engine = getEngine();
    syncSceneLamps();

    container.append(
      h("h2", { class: "page-title" }, "巡检记录"),
      h("p", { class: "lede" }, "每条记录挂在具体灯位上，支持上传现场照片（存入浏览器 IndexedDB）。长藻记录会与藻类风险页的计算结果互相印证。")
    );

    const lampFilter = h("select", {},
      h("option", { value: "" }, "全部灯位（" + store.project.lamps.length + "）"),
      ...store.project.lamps.map((l, i) => h("option", { value: l.id }, `#${i + 1} ${l.mount} · ${l.id.slice(-4)}`))
    ) as HTMLSelectElement;
    const listHost = h("div");
    container.append(h("h3", { class: "group" }, "巡检历史"), h("div", { class: "row" }, h("label", {}, "筛选灯位"), lampFilter), listHost);

    function renderList(): void {
      listHost.replaceChildren();
      const filterId = lampFilter.value;
      const records = [...store.project.inspections]
        .filter((r) => !filterId || r.lampId === filterId)
        .sort((a, b) => b.time - a.time);
      if (records.length === 0) {
        listHost.append(h("div", { class: "empty" }, "暂无巡检记录，在下方新建"));
        return;
      }
      const lampIndex = new Map(store.project.lamps.map((l, i) => [l.id, i + 1]));
      for (const rec of records) {
        const status = STATUS.find((s) => s.value === rec.status)!;
        const card = h("div", { class: "card" },
          h("div", { class: "row", style: "justify-content:space-between" },
            h("strong", {}, `灯位 #${lampIndex.get(rec.lampId) ?? "?"}`, h("span", { class: "tag" }, rec.inspector || "未署名")),
            h("span", {}, badge(status.label, status.badge))
          ),
          h("div", { class: "muted", style: "font-size:12px;margin:5px 0" }, new Date(rec.time).toLocaleString("zh-CN")),
          rec.note ? h("p", { style: "margin:6px 0;line-height:1.5" }, rec.note) : null,
          h("div", { class: "photo-wall", id: `photos-${rec.id}` }),
          h("div", { class: "section-actions", style: "margin-top:10px" },
            h("button", { style: "padding:4px 10px", onclick: () => locateLamp(rec.lampId) }, "在 3D 中定位"),
            h("button", { class: "danger", style: "padding:4px 10px", onclick: () => removeRecord(rec) }, "删除记录")
          )
        );
        listHost.append(card);
        void renderPhotos(rec);
      }
    }

    async function renderPhotos(rec: InspectionRecord): Promise<void> {
      const host = document.getElementById(`photos-${rec.id}`);
      if (!host) return;
      host.replaceChildren();
      for (const key of rec.photoKeys) {
        const blob = await loadPhoto(key);
        if (!blob) continue;
        const url = URL.createObjectURL(blob);
        const wrap = h("div", { class: "photo" },
          h("img", { src: url, alt: "巡检照片", onclick: () => window.open(url, "_blank") }),
          h("button", { class: "del", onclick: () => removePhoto(rec, key) }, "×")
        );
        host.append(wrap);
      }
    }

    async function removePhoto(rec: InspectionRecord, key: string): Promise<void> {
      store.update((p) => {
        const target = p.inspections.find((r) => r.id === rec.id);
        if (target) target.photoKeys = target.photoKeys.filter((k) => k !== key);
      });
      await deleteBlob(key);
      renderList();
    }

    function locateLamp(lampId: string): void {
      const lamp = store.project.lamps.find((l) => l.id === lampId);
      if (!lamp) return toast("灯位已不存在", "error");
      engine.camera.target = new Vector3(lamp.position.x, lamp.position.y, lamp.position.z);
      engine.camera.radius = Math.min(engine.camera.radius, 12);
      toast("已在 3D 视图中定位灯位", "info");
    }

    async function removeRecord(rec: InspectionRecord): Promise<void> {
      if (!confirm("确认删除该巡检记录及其照片？")) return;
      for (const key of rec.photoKeys) await deleteBlob(key);
      store.update((p) => (p.inspections = p.inspections.filter((r) => r.id !== rec.id)));
      renderList();
      toast("记录已删除", "ok");
    }

    // ---- 新建表单 ----
    const lampSel = h("select", {}, ...store.project.lamps.map((l, i) => h("option", { value: l.id }, `#${i + 1} ${l.mount} · ${l.id.slice(-4)}`))) as HTMLSelectElement;
    const statusSel = h("select", {}, ...STATUS.map((s) => h("option", { value: s.value }, s.label))) as HTMLSelectElement;
    const inspectorI = h("input", { placeholder: "巡检人姓名" }) as HTMLInputElement;
    const noteI = h("textarea", { rows: "3", placeholder: "现场情况描述，例如：灯臂结露、透镜覆盖钙华薄膜…" }) as HTMLTextAreaElement;
    const pendingFiles: File[] = [];
    const fileList = h("div", { class: "muted", style: "font-size:12px" }, "未选择照片");
    const photoInput = h("input", { type: "file", accept: "image/*", multiple: true, style: "display:none" }) as HTMLInputElement;
    photoInput.onchange = () => {
      pendingFiles.push(...Array.from(photoInput.files ?? []));
      fileList.textContent = pendingFiles.length ? `已选 ${pendingFiles.length} 张：${pendingFiles.map((f) => f.name).join("、")}` : "未选择照片";
      photoInput.value = "";
    };

    const saveBtn = h("button", { class: "primary" }, "保存巡检记录");
    saveBtn.onclick = async () => {
      if (!lampSel.value) return toast("请选择灯位", "error");
      saveBtn.disabled = true;
      try {
        const photoKeys: string[] = [];
        for (const f of pendingFiles) {
          const key = uid("photo");
          await savePhoto(key, f);
          photoKeys.push(key);
        }
        const record: InspectionRecord = {
          id: uid("insp"),
          lampId: lampSel.value,
          time: Date.now(),
          inspector: inspectorI.value.trim() || "匿名巡检员",
          status: statusSel.value as InspectionRecord["status"],
          note: noteI.value.trim(),
          photoKeys,
        };
        store.update((p) => p.inspections.unshift(record));
        pendingFiles.length = 0;
        noteI.value = "";
        fileList.textContent = "未选择照片";
        renderList();
        renderSummary();
        toast(`巡检记录已保存（${photoKeys.length} 张照片）`, "ok");
      } catch (err) {
        toast("保存失败：" + (err as Error).message, "error");
      } finally {
        saveBtn.disabled = false;
      }
    };

    const summaryHost = h("div");
    container.append(
      h("h3", { class: "group" }, "新建巡检记录"),
      h("div", { class: "card" },
        h("div", { class: "row" }, h("label", {}, "灯位"), lampSel),
        h("div", { class: "row" }, h("label", {}, "状态"), statusSel),
        h("div", { class: "row" }, h("label", {}, "巡检人"), inspectorI),
        h("div", { class: "row" }, h("label", {}, "描述"), noteI),
        h("div", { class: "row" }, h("label", {}, "照片"), h("div", {}, h("button", { onclick: () => photoInput.click() }, "选择照片（可多选）"), photoInput)),
        fileList,
        h("div", { class: "section-actions", style: "margin-top:12px" }, saveBtn)
      ),
      h("h3", { class: "group" }, "设备状态总览"),
      summaryHost
    );

    function renderSummary(): void {
      summaryHost.replaceChildren();
      const total = store.project.lamps.length;
      const latestByLamp = new Map<string, InspectionRecord>();
      for (const rec of [...store.project.inspections].sort((a, b) => a.time - b.time)) latestByLamp.set(rec.lampId, rec);
      const counts = { ok: 0, broken: 0, dirty: 0, algae: 0, never: 0 };
      for (const lamp of store.project.lamps) {
        const rec = latestByLamp.get(lamp.id);
        if (!rec) counts.never++;
        else counts[rec.status]++;
      }
      summaryHost.append(
        h("div", { class: "stat-grid" },
          h("div", { class: "stat" }, h("div", { class: "num" }, String(total)), h("div", { class: "lbl" }, "总灯位")),
          h("div", { class: "stat danger" }, h("div", { class: "num" }, String(counts.broken)), h("div", { class: "lbl" }, "坏灯")),
          h("div", { class: "stat warn" }, h("div", { class: "num" }, String(counts.dirty)), h("div", { class: "lbl" }, "脏灯"))
        ),
        h("div", { class: "stat-grid", style: "margin-top:10px" },
          h("div", { class: "stat" }, h("div", { class: "num", style: "color:var(--accent-2)" }, String(counts.algae)), h("div", { class: "lbl" }, "已长藻")),
          h("div", { class: "stat ok" }, h("div", { class: "num" }, String(counts.ok)), h("div", { class: "lbl" }, "正常")),
          h("div", { class: "stat" }, h("div", { class: "num" }, String(counts.never)), h("div", { class: "lbl" }, "从未巡检"))
        )
      );

      // 待处理清单
      const open = [...latestByLamp.values()].filter((r) => r.status !== "ok");
      if (open.length) {
        const lampMap = new Map(store.project.lamps.map((l, i) => [l.id, { lamp: l, index: i + 1 }]));
        summaryHost.append(
          h("h3", { class: "group" }, "待处理项"),
          h("div", { class: "table-wrap" },
            h("table", {},
              h("thead", {}, h("tr", {}, h("th", {}, "灯位"), h("th", {}, "状态"), h("th", {}, "最近上报"), h("th", {}, ""))),
              h("tbody", {}, ...open.map((rec) => {
                const info = lampMap.get(rec.lampId);
                const st = STATUS.find((s) => s.value === rec.status)!;
                return h("tr", {},
                  h("td", {}, `#${info?.index ?? "?"} ${(info?.lamp as LampPlacement | undefined)?.mount ?? ""}`),
                  h("td", {}, badge(st.label, st.badge)),
                  h("td", { class: "muted" }, new Date(rec.time).toLocaleDateString("zh-CN")),
                  h("td", {}, h("button", { style: "padding:3px 9px", onclick: () => locateLamp(rec.lampId) }, "定位"))
                );
              }))
            )
          )
        );
      }
      void fmt;
    }

    lampFilter.onchange = renderList;
    renderList();
    renderSummary();
  },
};
