// 页面 2：灯具库 —— 型号录入（光束角/色温/光谱/功率）、IES 导入、光谱可视化
import type { LuminaireModel } from "../core/types";
import { h, toast, badge, fmt, select } from "../ui/dom";
import type { PageModule } from "../ui/router";
import { store } from "../core/store";
import { parseIES } from "../light/ies";
import { SPEC_COUNT, SPEC_MIN, SPEC_STEP, presetSpectrum, wavelengthAt, blackBodySpectrum } from "../light/spectrum";
import { uid } from "../core/vecmath";

function spectrumColor(i: number): string {
  const wl = wavelengthAt(i);
  if (wl < 440) return "#8a2be2";
  if (wl < 490) return "#1e90ff";
  if (wl < 520) return "#20b2aa";
  if (wl < 565) return "#3cb371";
  if (wl < 590) return "#ffd700";
  if (wl < 625) return "#ff8c00";
  return "#ff4500";
}

function renderSpectrumBar(spectrum: number[]): HTMLElement {
  const bar = h("div", { class: "spectrum-bar" });
  for (let i = 0; i < SPEC_COUNT; i++) {
    const v = Math.max(0.04, spectrum[i] ?? 0);
    const seg = document.createElement("seg");
    seg.style.background = spectrumColor(i);
    seg.style.opacity = String(0.25 + v * 0.75);
    seg.style.height = `${100 * v}%`;
    seg.style.alignSelf = "flex-end";
    bar.append(seg);
  }
  return bar;
}

export const luminairePage: PageModule = {
  title: "灯具库",
  icon: "💡",
  render(container) {
    container.append(
      h("h2", { class: "page-title" }, "灯具库"),
      h("p", { class: "lede" }, "录入灯具的光束角、截光角、色温、光谱与功率。光谱直接决定藻类光合刺激量；支持导入 IES 光度文件描述真实光束形状。")
    );

    const listHost = h("div");
    const editorHost = h("div");
    container.append(h("h3", { class: "group" }, "型号列表"), listHost, h("h3", { class: "group" }, "型号编辑"), editorHost);

    function renderList(): void {
      listHost.replaceChildren();
      if (store.project.luminaires.length === 0) {
        listHost.append(h("div", { class: "empty" }, "灯具库为空，点击下方按钮新建或在洞穴页生成测试洞时自动种入"));
      } else {
        listHost.append(
          h("div", { class: "table-wrap" },
            h("table", {},
              h("thead", {}, h("tr", {}, h("th", {}, "名称"), h("th", {}, "功率"), h("th", {}, "光通"), h("th", {}, "色温"), h("th", {}, "光束角"), h("th", {}, "IES"), h("th", {}, ""))),
              h("tbody", {}, ...store.project.luminaires.map((m) =>
                h("tr", {},
                  h("td", {}, m.name, m.cri ? h("span", { class: "tag" }, `CRI ${m.cri}`) : null),
                  h("td", { class: "mono" }, `${m.powerW}W`),
                  h("td", { class: "mono" }, `${fmt(m.lumens, 0)}lm`),
                  h("td", { class: "mono" }, `${m.colorTemp}K`),
                  h("td", { class: "mono" }, `${m.beamAngle}°`),
                  h("td", {}, m.ies ? badge("已导入", "ok") : badge("合成光束", "muted")),
                  h("td", {}, h("button", { class: "danger", style: "padding:3px 9px", onclick: () => deleteModel(m.id) }, "删除"))
                )
              ))
            )
          )
        );
      }
      listHost.append(
        h("div", { class: "section-actions", style: "margin-top:10px" },
          h("button", { class: "primary", onclick: () => openEditor(null) }, "＋ 新建灯具型号"),
          h("button", { onclick: () => loadPreset("warm-led") }, "暖白 LED 预设"),
          h("button", { onclick: () => loadPreset("rgb-purple") }, "旧 RGB 紫彩灯（对照）")
        )
      );
    }

    function deleteModel(id: string): void {
      const used = store.project.lamps.some((l) => l.modelId === id);
      if (used && !confirm("该型号已被灯位使用，删除后相关灯位将显示缺型号。确认删除？")) return;
      store.update((p) => {
        p.luminaires = p.luminaires.filter((m) => m.id !== id);
      });
      renderList();
      toast("已删除", "ok");
    }

    function loadPreset(kind: Parameters<typeof presetSpectrum>[0]): void {
      const draft = makeDraft();
      draft.spectrum = presetSpectrum(kind);
      if (kind === "rgb-purple") Object.assign(draft, { name: "RGB 紫彩灯", colorTemp: 6500, beamAngle: 45, cutoffAngle: 70, powerW: 30, lumens: 1400, cri: 60 });
      else Object.assign(draft, { name: "暖白洗墙灯（新）", colorTemp: 3000, beamAngle: 36, cutoffAngle: 56, powerW: 24, lumens: 2100, cri: 92 });
      openEditor(draft);
    }

    interface Draft {
      id?: string;
      name: string;
      manufacturer: string;
      powerW: number;
      lumens: number;
      colorTemp: number;
      beamAngle: number;
      cutoffAngle: number;
      cri?: number;
      ipRating?: string;
      spectrum: number[];
      note: string;
      ies?: LuminaireModel["ies"];
    }

    function makeDraft(): Draft {
      return {
        name: "新灯具",
        manufacturer: "",
        powerW: 18,
        lumens: 1500,
        colorTemp: 3500,
        beamAngle: 30,
        cutoffAngle: 48,
        cri: 90,
        ipRating: "IP67",
        spectrum: blackBodySpectrum(3500),
        note: "",
      };
    }

    function openEditor(existing: LuminaireModel | null | Draft): void {
      const draft: Draft = existing
        ? { ...existing, manufacturer: existing.manufacturer ?? "", note: existing.note ?? "" }
        : makeDraft();
      editorHost.replaceChildren();
      const card = h("div", { class: "card" });

      const field = (label: string, input: HTMLElement) => h("div", { class: "row" }, h("label", {}, label), input);
      const nameI = h("input", { value: draft.name, oninput: (e: Event) => (draft.name = (e.target as HTMLInputElement).value) });
      const mfrI = h("input", { value: draft.manufacturer, oninput: (e: Event) => (draft.manufacturer = (e.target as HTMLInputElement).value) });
      const powerI = h("input", { type: "number", value: String(draft.powerW), oninput: (e: Event) => (draft.powerW = parseFloat((e.target as HTMLInputElement).value) || 0) });
      const lumenI = h("input", { type: "number", value: String(draft.lumens), oninput: (e: Event) => (draft.lumens = parseFloat((e.target as HTMLInputElement).value) || 0) });
      const tempI = h("input", { type: "number", value: String(draft.colorTemp), min: "1800", max: "10000", step: "100", oninput: (e: Event) => {
        draft.colorTemp = parseInt((e.target as HTMLInputElement).value, 10) || 3500;
        if (!lockSpectrum.checked) draft.spectrum = blackBodySpectrum(draft.colorTemp);
        redrawSpectrum();
      } }) as HTMLInputElement;
      const beamI = h("input", { type: "number", value: String(draft.beamAngle), min: "5", max: "180", oninput: (e: Event) => (draft.beamAngle = parseFloat((e.target as HTMLInputElement).value) || 30) });
      const cutI = h("input", { type: "number", value: String(draft.cutoffAngle), min: "10", max: "180", oninput: (e: Event) => (draft.cutoffAngle = parseFloat((e.target as HTMLInputElement).value) || 48) });
      const criI = h("input", { type: "number", value: String(draft.cri), oninput: (e: Event) => (draft.cri = parseInt((e.target as HTMLInputElement).value, 10) || 0) });
      const ipI = h("input", { value: draft.ipRating ?? "IP67", oninput: (e: Event) => (draft.ipRating = (e.target as HTMLInputElement).value) });
      const noteI = h("textarea", { rows: "2", oninput: (e: Event) => (draft.note = (e.target as HTMLTextAreaElement).value) }, draft.note);

      const lockSpectrum = h("input", { type: "checkbox" }) as HTMLInputElement;
      const specHost = h("div");
      const redrawSpectrum = () => specHost.replaceChildren(renderSpectrumBar(draft.spectrum), h("div", { class: "muted", style: "font-size:11px;margin-top:5px;display:flex;justify-content:space-between" }, h("span", {}, `${SPEC_MIN}nm`), h("span", {}, "相对光谱功率分布"), h("span", {}, `${SPEC_MIN + (SPEC_COUNT - 1) * SPEC_STEP}nm`)));
      redrawSpectrum();

      const presetSel = select("", [
        { value: "", label: "应用光谱预设…" },
        { value: "warm-led", label: "暖白 LED 3000K" },
        { value: "neutral-led", label: "中性白 LED 4000K" },
        { value: "cool-led", label: "冷白 LED 5600K" },
        { value: "halogen", label: "卤素 2700K" },
        { value: "rgb-purple", label: "RGB 紫彩灯（高藻风险）" },
      ], (v) => {
        if (!v) return;
        draft.spectrum = presetSpectrum(v as Parameters<typeof presetSpectrum>[0]);
        redrawSpectrum();
      });

      const iesFile = h("input", { type: "file", accept: ".ies", style: "display:none" }) as HTMLInputElement;
      iesFile.onchange = async () => {
        const f = iesFile.files?.[0];
        if (!f) return;
        try {
          const ies = parseIES(await f.text(), f.name);
          draft.ies = ies;
          iesState.textContent = `${f.name} · ${ies.nAngles} 垂直角 · 积分 ${fmt(ies.totalLumens, 0)} lm/1000lm`;
          toast("IES 解析成功", "ok");
        } catch (err) {
          toast("IES 解析失败：" + (err as Error).message, "error");
        }
        iesFile.value = "";
      };
      const iesState = h("span", { class: "muted", style: "font-size:12px" }, draft.ies ? `${draft.ies.fileName} · 积分 ${fmt(draft.ies.totalLumens, 0)} lm` : "未导入（使用光束角合成分布）");

      card.append(
        h("div", { class: "card-title" }, existing && "id" in existing && existing.id ? "编辑灯具型号" : "新建灯具型号"),
        field("名称", nameI),
        field("厂商", mfrI),
        h("div", { class: "two-col" },
          h("div", {}, field("功率 W", powerI)),
          h("div", {}, field("光通量 lm", lumenI))
        ),
        h("div", { class: "two-col" },
          h("div", {}, field("色温 K", tempI)),
          h("div", {}, field("显色指数", criI))
        ),
        h("div", { class: "two-col" },
          h("div", {}, field("光束角 °", beamI)),
          h("div", {}, field("截光角 °", cutI))
        ),
        field("防水等级", ipI),
        h("div", { class: "row" }, h("label", {}, "备注"), noteI),
        h("div", { class: "row" }, h("label", {}, "锁定光谱"), lockSpectrum, h("span", { class: "muted", style: "font-size:11px" }, "勾选后改色温不自动重建光谱")),
        h("div", { class: "row" }, h("label", {}, "光谱预设"), presetSel),
        specHost,
        h("h3", { class: "group" }, "IES 光度文件"),
        h("div", { class: "row" }, h("label", {}, "IES"), h("div", {}, h("button", { onclick: () => iesFile.click() }, "导入 .ies"), iesFile)),
        iesState,
        h("div", { class: "section-actions", style: "margin-top:16px" },
          h("button", { class: "primary", onclick: save }, "保存型号"),
          h("button", { onclick: () => editorHost.replaceChildren() }, "取消")
        )
      );
      editorHost.append(card);

      function save(): void {
        if (!draft.name.trim()) return toast("请填写名称", "error");
        if (draft.cutoffAngle < draft.beamAngle) {
          draft.cutoffAngle = draft.beamAngle + 12;
          toast("截光角已自动调整为大于光束角", "info");
        }
        const model: LuminaireModel = {
          id: (existing && "id" in existing && existing.id) || uid("lum"),
          name: draft.name,
          manufacturer: draft.manufacturer || undefined,
          powerW: draft.powerW,
          lumens: draft.lumens,
          colorTemp: draft.colorTemp,
          beamAngle: draft.beamAngle,
          cutoffAngle: draft.cutoffAngle,
          cri: draft.cri,
          ipRating: draft.ipRating,
          spectrum: draft.spectrum,
          ies: draft.ies,
          note: draft.note || undefined,
        };
        store.update((p) => {
          const idx = p.luminaires.findIndex((m) => m.id === model.id);
          if (idx >= 0) p.luminaires[idx] = model;
          else p.luminaires.push(model);
        });
        editorHost.replaceChildren();
        renderList();
        toast("型号已保存", "ok");
      }
    }

    renderList();
  },
};
