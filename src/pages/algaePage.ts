// 页面 6：藻类风险 —— 表面 DLI 累计、光谱加权、超标标红、责任灯定位、增量重算
import type { AlgaeResult } from "../core/types";
import { h, toast, badge, fmt, numberInput, slider } from "../ui/dom";
import type { PageModule } from "../ui/router";
import { store } from "../core/store";
import { session } from "../app/session";
import { getEngine } from "../app/viewport";

export const algaePage: PageModule = {
  title: "藻类风险",
  icon: "🦠",
  render(container) {
    if (!session.cave) {
      container.append(h("div", { class: "empty" }, "请先加载洞穴"));
      return;
    }
    const engine = getEngine();

    container.append(
      h("h2", { class: "page-title" }, "藻类生长风险评估"),
      h("p", { class: "lede" }, "对每处表面采样片累计光合有效辐射：灯具照度经距离平方衰减、IES 光束角与入射角修正后，按叶绿素 a/b 吸收峰（435/475/665nm）加权换算光子通量，乘以每日亮灯时段得到 DLI（mol/m²/d）。移动灯位或修改时段会立即增量重算。")
    );

    // ---- 计算原理卡 ----
    container.append(
      h("div", { class: "card" },
        h("div", { class: "card-title" }, "计算链路"),
        h("div", { class: "kv" },
          h("span", { class: "k" }, "① 几何项"), h("span", {}, "E = I(θ)/r² · cosθ，I(θ) 取 IES 或合成光束（Web Worker 缓存）"),
          h("span", { class: "k" }, "② 光谱项"), h("span", {}, "PAR 光子 = 照度 × 0.018 × 叶绿素加权比（蓝紫/红光权重高）"),
          h("span", { class: "k" }, "③ 时间项"), h("span", {}, "DLI = PAR × 3600 × 日亮灯小时 × 平均调光 / 10⁶"),
          h("span", { class: "k" }, "④ 遮挡"), h("span", {}, "默认纯几何（全灯可见，保守不漏报）；可在下方开启射线遮挡，剔除被岩壁挡住的灯"),
          h("span", { class: "k" }, "⑤ 增量"), h("span", {}, "改灯位只重算该灯贡献；改时段只重跑时间汇总，几何缓存复用")
        )
      )
    );

    // ---- 阈值配置 ----
    const cfg = store.project.algaeConfig;
    const warnInput = numberInput(cfg.warnDLI, 0.1, (v) => updateCfg({ warnDLI: v }), { min: 0, suffix: "mol" });
    const dangerInput = numberInput(cfg.dangerDLI, 0.1, (v) => updateCfg({ dangerDLI: v }), { min: 0, suffix: "mol" });
    const hoursInput = numberInput(cfg.defaultHours, 0.5, (v) => updateCfg({ defaultHours: v }), { min: 0, max: 24, suffix: "h" });

    function updateCfg(patch: Partial<typeof cfg>): void {
      store.update((p) => Object.assign(p.algaeConfig, patch));
      session.invalidateSchedule();
    }

    container.append(
      h("h3", { class: "group" }, "风险阈值"),
      h("div", { class: "card" },
        h("div", { class: "row" }, h("label", {}, "预警 DLI"), warnInput),
        h("div", { class: "row" }, h("label", {}, "超标 DLI"), dangerInput),
        h("div", { class: "row" }, h("label", {}, "默认时长"), hoursInput),
        h("p", { class: "muted", style: "font-size:12px" }, "洞穴弱光潮湿环境参考值：DLI > 0.8 mol/m²/d 藻类快速定植（红），0.3-0.8 为预警（黄）。该阈值远低于露天农业（约 6-12），因洞穴苔藓/蓝细菌在弱光下即可爆发。阈值修改即时重算。")
      )
    );

    // ---- 状态与统计 ----
    const statsHost = h("div");
    const progressHost = h("div");
    container.append(h("h3", { class: "group" }, "实时结果"), statsHost, progressHost);

    let heatVisible = engine.isHeatVisible;
    const heatBtn = h("button", { class: heatVisible ? "primary" : "" }, heatVisible ? "热力覆盖：开" : "热力覆盖：关");
    heatBtn.onclick = () => {
      heatVisible = !heatVisible;
      if (heatVisible && session.algae) engine.applyHeatmap(session.algae, session.surfacePatches);
      else engine.hideHeatmap();
      heatBtn.className = heatVisible ? "primary" : "";
      heatBtn.textContent = heatVisible ? "热力覆盖：开" : "热力覆盖：关";
    };
    // 遮挡细化开关：默认关闭（纯几何保守口径，结果秒出、不漏报）；
    // 开启后做射线遮挡，剔除被岩壁挡住的灯，数值更精确但首次计算较慢
    const occBtn = h("button", {}, "射线遮挡：关（保守）");
    const occProgress = h("div", { class: "progress", style: "display:none;margin-top:8px" }, h("div", { style: "width:0%" }));
    occBtn.onclick = async () => {
      if (session.occlusionEnabled) {
        session.disableOcclusion();
        occBtn.textContent = "射线遮挡：关（保守）";
        toast("已回到纯几何保守口径", "info");
        return;
      }
      occBtn.disabled = true;
      occProgress.style.display = "block";
      try {
        await session.refineVisibilityWithRaycast((done, total) => {
          (occProgress.firstElementChild as HTMLElement).style.width = `${(done / total) * 100}%`;
        });
        occBtn.textContent = "射线遮挡：开（精确）";
        toast("遮挡细化完成，已剔除被岩壁挡住的光照", "ok");
      } catch (err) {
        toast("遮挡计算失败：" + (err as Error).message, "error");
      } finally {
        occBtn.disabled = false;
        occProgress.style.display = "none";
      }
    };
    const recomputeBtn = h("button", {}, "重新计算");
    recomputeBtn.onclick = () => {
      session.invalidateLamps([]);
      toast("已触发全量重算", "info");
    };
    container.append(h("div", { class: "section-actions" }, heatBtn, occBtn, recomputeBtn), occProgress);

    // ---- 责任灯表 ----
    const blameHost = h("div");
    container.append(h("h3", { class: "group" }, "致藻责任灯位"), blameHost);

    function render(): void {
      renderStats();
      renderProgress();
      renderBlame();
    }

    function renderProgress(): void {
      progressHost.replaceChildren();
      if (session.computing) {
        progressHost.append(
          h("div", { class: "card" },
            h("div", { class: "row" }, h("span", { class: "badge badge-info" }, "Worker 计算中"), h("span", { class: "muted" }, `光照量重算 ${Math.round(session.computeProgress * 100)}%`)),
            h("div", { class: "progress", style: "margin-top:8px" }, h("div", { style: `width:${session.computeProgress * 100}%` }))
          )
        );
      }
    }

    function renderStats(): void {
      statsHost.replaceChildren();
      const result: AlgaeResult | null = session.algae;
      if (!result) {
        statsHost.append(h("div", { class: "empty" }, "等待首次计算（加载洞穴后自动开始）…"));
        return;
      }
      const total = result.stats.safe + result.stats.warn + result.stats.danger;
      const dangerPct = total ? Math.round((result.stats.danger / total) * 100) : 0;
      statsHost.append(
        h("div", { class: "stat-grid" },
          h("div", { class: "stat danger" }, h("div", { class: "num" }, String(result.stats.danger)), h("div", { class: "lbl" }, "超标表面片")),
          h("div", { class: "stat warn" }, h("div", { class: "num" }, String(result.stats.warn)), h("div", { class: "lbl" }, "预警表面片")),
          h("div", { class: "stat ok" }, h("div", { class: "num" }, String(result.stats.safe)), h("div", { class: "lbl" }, "安全表面片"))
        ),
        h("div", { class: "card", style: "margin-top:12px" },
          h("div", { class: "row", style: "justify-content:space-between" }, h("strong", {}, "超标面占比"), h("span", { class: "mono" }, `${dangerPct}%`)),
          h("div", { class: "gauge", style: "margin-top:6px" }, h("div", { style: `width:${dangerPct}%;background:var(--danger)` })),
          h("div", { class: "kv", style: "margin-top:12px" },
            h("span", { class: "k" }, "最大 DLI"), h("span", { class: "mono", style: "color:var(--danger)" }, `${fmt(result.stats.maxDLI, 2)} mol/m²/d`),
            h("span", { class: "k" }, "平均 DLI"), h("span", { class: "mono" }, `${fmt(result.stats.avgDLI, 2)} mol/m²/d`),
            h("span", { class: "k" }, "日能耗"), h("span", { class: "mono" }, `${fmt(result.dailyEnergyKwh, 2)} kWh/天`),
            h("span", { class: "k" }, "采样片数"), h("span", { class: "mono" }, String(total)),
            h("span", { class: "k" }, "计算时刻"), h("span", { class: "muted" }, new Date(result.computedAt).toLocaleTimeString("zh-CN"))
          )
        )
      );
    }

    function renderBlame(): void {
      blameHost.replaceChildren();
      const result = session.algae;
      if (!result) {
        blameHost.append(h("div", { class: "empty" }, "暂无结果"));
        return;
      }
      const lampMap = new Map(store.project.lamps.map((l) => [l.id, l]));
      const modelMap = new Map(store.project.luminaires.map((m) => [m.id, m]));
      const entries = Object.entries(result.lampContribution).sort((a, b) => b[1] - a[1]).slice(0, 12);
      const max = entries[0]?.[1] ?? 1;
      blameHost.append(
        h("p", { class: "muted", style: "font-size:12px" }, "按各灯作为“主要贡献灯”覆盖的表面 DLI 总量排序。改造时优先处理排行靠前的灯：降功率、缩光束角、换低蓝峰光谱或缩短亮灯时段。"),
        ...entries.map(([lampId, dli]) => {
          const lamp = lampMap.get(lampId);
          const model = lamp ? modelMap.get(lamp.modelId) : undefined;
          const zone = store.project.zones.find((z) => z.id === lamp?.zoneId);
          return h("div", { class: "card" },
            h("div", { class: "row", style: "justify-content:space-between" },
              h("strong", {}, model?.name ?? "已删除灯位"),
              h("span", {}, badge(`${fmt(dli, 2)} mol/d 累计`, dli > max * 0.6 ? "danger" : dli > max * 0.3 ? "warn" : "info"))
            ),
            h("div", { class: "muted", style: "font-size:12px;margin:4px 0" }, `分区：${zone?.name ?? "—"} · 安装：${lamp?.mount ?? "—"} · 效率 ${lamp?.efficiency ?? 0}`),
            h("div", { class: "gauge" }, h("div", { style: `width:${(dli / max) * 100}%;background:linear-gradient(90deg,var(--warn),var(--danger))` }))
          );
        })
      );
    }

    render();
    const unsub = session.subscribe(render);
    const unsubStore = store.subscribe(render);

    const legend = h("div", { class: "legend" },
      h("div", { class: "item" }, h("span", { class: "dot", style: "background:var(--danger)" }), `超标 DLI ≥ ${cfg.dangerDLI}`),
      h("div", { class: "item" }, h("span", { class: "dot", style: "background:var(--warn)" }), `预警 DLI ≥ ${cfg.warnDLI}`),
      h("div", { class: "item" }, h("span", { class: "dot", style: "background:#444" }), "安全")
    );
    document.getElementById("viewport-host")!.append(legend);

    return () => {
      unsub();
      unsubStore();
      legend.remove();
    };
  },
};
