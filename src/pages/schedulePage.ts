// 页面 7：时段与能耗 —— 24h × 分区调光曲线，游客到来分段亮灯，能耗与省电测算
import { h, toast, badge, fmt } from "../ui/dom";
import type { PageModule } from "../ui/router";
import { store } from "../core/store";
import { session } from "../app/session";
import { estimateDailyEnergy, scheduleStats } from "../light/runtime";

export const schedulePage: PageModule = {
  title: "时段与能耗",
  icon: "⏱",
  render(container) {
    container.append(
      h("h2", { class: "page-title" }, "开灯时段与能耗"),
      h("p", { class: "lede" }, "按分区编排 24 小时调光曲线（0-1）。游客集中到来时段全亮，散客时段压低基础照明；修改曲线后藻类 DLI 与能耗立即重算，几何缓存不重复计算。")
    );

    // 基线：全部 24h 全开的能耗
    const baselineKwh = (() => {
      const models = new Map(store.project.luminaires.map((m) => [m.id, m]));
      return store.project.lamps.reduce((s, l) => s + (l.enabled ? (models.get(l.modelId)?.powerW ?? 0) * 24 : 0), 0) / 1000;
    })();

    const statsHost = h("div");
    const gridHost = h("div");
    container.append(statsHost, h("h3", { class: "group" }, "分区调光时间表（点击格子循环 0 → 0.4 → 1）"), gridHost);

    // 预设按钮
    const presetRow = h("div", { class: "section-actions" },
      h("button", { onclick: () => applyPreset("tour") }, "游客时段预设（8-18 点亮）"),
      h("button", { onclick: () => applyPreset("split") }, "分批带团预设（午间压低）"),
      h("button", { onclick: () => applyPreset("night") }, "夜间安保微亮（10%）"),
      h("button", { onclick: () => applyPreset("full") }, "24h 全开（对照基线）")
    );
    container.append(presetRow);

    function applyPreset(kind: "tour" | "split" | "night" | "full"): void {
      store.update((p) => {
        for (const zone of p.zones) {
          p.schedules[zone.id] = Array.from({ length: 24 }, (_, hour) => {
            if (kind === "full") return 1;
            if (kind === "night") return hour >= 8 && hour < 18 ? 1 : 0.1;
            if (kind === "tour") return hour >= 8 && hour < 18 ? 1 : 0;
            // split：10-12、14-16 高峰全亮，运营窗口其余 0.4
            if ((hour >= 10 && hour < 12) || (hour >= 14 && hour < 16)) return 1;
            return hour >= 8 && hour < 18 ? 0.4 : 0;
          });
        }
      });
      session.invalidateSchedule();
      renderGrid();
      renderStats();
      toast("时段预设已应用", "ok");
    }

    function cellColor(v: number, zoneColor: string): string {
      if (v <= 0.01) return "var(--bg-elev2)";
      if (v < 0.5) return zoneColor + "55";
      return zoneColor;
    }

    function renderGrid(): void {
      gridHost.replaceChildren();
      const grid = h("div", { class: "schedule-grid" });
      grid.append(h("span", {}), ...Array.from({ length: 24 }, (_, hour) => h("span", { class: "hour-head" }, String(hour))));
      for (const zone of store.project.zones) {
        const curve = store.project.schedules[zone.id] ?? new Array(24).fill(0);
        grid.append(h("span", { class: "zone-label" }, zone.name));
        curve.forEach((v, hour) => {
          const cell = h("div", {
            class: "schedule-cell",
            title: `${zone.name} ${hour}:00 调光 ${Math.round(v * 100)}%`,
            style: `background:${cellColor(v, zone.color)}`,
            onclick: () => {
              const next = v <= 0.01 ? 0.4 : v < 0.8 ? 1 : 0;
              store.update((p) => {
                const c = (p.schedules[zone.id] ??= new Array(24).fill(0));
                c[hour] = next;
              });
              cell.style.background = cellColor(next, zone.color);
              cell.title = `${zone.name} ${hour}:00 调光 ${Math.round(next * 100)}%`;
              session.invalidateSchedule();
              renderStats();
            },
          });
          // 拖动批量绘制
          cell.onpointerenter = (e: Event) => {
            if (!(e as PointerEvent).buttons) return;
            cell.click();
          };
          grid.append(cell);
        });
      }
      gridHost.append(grid);
    }

    function renderStats(): void {
      statsHost.replaceChildren();
      const daily = estimateDailyEnergy(store.project);
      const saving = baselineKwh > 0 ? Math.max(0, 1 - daily / baselineKwh) : 0;
      const yearly = daily * 365;
      const baseYearly = baselineKwh * 365;

      const zoneRows = store.project.zones.map((z) => {
        const curve = store.project.schedules[z.id] ?? [];
        const { hours, avgDim } = scheduleStats(curve, store.project.algaeConfig.defaultHours);
        const lamps = store.project.lamps.filter((l) => l.zoneId === z.id && l.enabled);
        const models = new Map(store.project.luminaires.map((m) => [m.id, m]));
        const kwh = lamps.reduce((s, l) => s + hours * avgDim * (models.get(l.modelId)?.powerW ?? 0), 0) / 1000;
        return { z, hours, avgDim, kwh, count: lamps.length };
      });

      statsHost.append(
        h("div", { class: "stat-grid" },
          h("div", { class: "stat" }, h("div", { class: "num mono" }, fmt(daily, 1)), h("div", { class: "lbl" }, "kWh / 天")),
          h("div", { class: "stat ok" }, h("div", { class: "num mono" }, `${Math.round(saving * 100)}%`), h("div", { class: "lbl" }, "较 24h 全开省电")),
          h("div", { class: "stat" }, h("div", { class: "num mono" }, fmt(yearly / 1000, 1)), h("div", { class: "lbl" }, "MWh / 年"))
        ),
        h("div", { class: "card", style: "margin-top:12px" },
          h("div", { class: "card-title" }, "分区明细"),
          h("div", { class: "table-wrap" },
            h("table", {},
              h("thead", {}, h("tr", {}, h("th", {}, "分区"), h("th", {}, "灯数"), h("th", {}, "亮灯小时"), h("th", {}, "平均调光"), h("th", {}, "日耗电"))),
              h("tbody", {}, ...zoneRows.map((r) =>
                h("tr", {},
                  h("td", {}, h("span", { style: `display:inline-block;width:9px;height:9px;border-radius:50%;background:${r.z.color};margin-right:7px` }), r.z.name),
                  h("td", { class: "mono" }, String(r.count)),
                  h("td", { class: "mono" }, `${r.hours} h`),
                  h("td", { class: "mono" }, `${Math.round(r.avgDim * 100)}%`),
                  h("td", { class: "mono" }, `${fmt(r.kwh, 2)} kWh`)
                )
              ))
            )
          ),
          h("div", { class: "kv", style: "margin-top:10px" },
            h("span", { class: "k" }, "全开基线"), h("span", { class: "mono" }, `${fmt(baselineKwh, 1)} kWh/天 · ${fmt(baseYearly / 1000, 1)} MWh/年`),
            h("span", { class: "k" }, "年省电量"), h("span", { class: "mono", style: "color:var(--ok)" }, `${fmt((baseYearly - yearly) / 1000, 1)} MWh`)
          )
        ),
        ...(session.algae
          ? [h("div", { class: "card" }, h("div", { class: "row", style: "justify-content:space-between" }, h("strong", {}, "藻类结果联动"), badge(`平均 DLI ${fmt(session.algae.stats.avgDLI, 2)}`, session.algae.stats.danger > 0 ? "danger" : session.algae.stats.warn > 0 ? "warn" : "ok")), h("p", { class: "muted", style: "font-size:12px;margin-top:6px" }, "缩短亮灯时间会同步降低每片表面的 DLI，见「藻类风险」页热力变化。"))]
          : [])
      );
    }

    renderGrid();
    renderStats();
    const unsub = store.subscribe(renderStats);
    return unsub;
  },
};
