// 页面 5：眩光漫步 —— 沿游步道每 2m 一个视点，检查视锥内直射眩光
import type { GlareHit } from "../core/types";
import { h, toast, badge, fmt } from "../ui/dom";
import type { PageModule } from "../ui/router";
import { session } from "../app/session";
import { getEngine, syncSceneLamps } from "../app/viewport";
import { store } from "../core/store";
import { Vector3 } from "@babylonjs/core";

const LEVEL_LABEL: Record<GlareHit["level"], string> = {
  none: "无",
  perceptible: "可察觉",
  disturbing: "干扰",
  intolerable: "不可接受",
};
const LEVEL_BADGE: Record<GlareHit["level"], "ok" | "info" | "warn" | "danger"> = {
  none: "ok",
  perceptible: "info",
  disturbing: "warn",
  intolerable: "danger",
};

export const glarePage: PageModule = {
  title: "眩光漫步",
  icon: "👁",
  render(container) {
    if (!session.cave) {
      container.append(h("div", { class: "empty" }, "请先加载洞穴"));
      return;
    }
    const engine = getEngine();
    syncSceneLamps();

    container.append(
      h("h2", { class: "page-title" }, "游客视角眩光检查"),
      h("p", { class: "lede" }, "沿游步道每 2m 取一个人眼视点（高 1.6m），计算视锥内每盏灯的偏轴角与等效光幕亮度。干扰级以上说明游客会被直射光晃眼，需要加遮光罩或调整截光角。")
    );

    const resultHost = h("div");
    const runBtn = h("button", { class: "primary" }, "开始眩光漫步计算");
    const progress = h("div", { class: "progress", style: "display:none" }, h("div", { style: "width:0%" }));
    container.append(h("h3", { class: "group" }, "计算"), h("div", { class: "card" }, h("div", { class: "section-actions" }, runBtn), progress));

    runBtn.onclick = async () => {
      runBtn.disabled = true;
      progress.style.display = "block";
      (progress.firstElementChild as HTMLElement).style.width = "40%";
      try {
        const result = await session.computeWalkthroughGlare();
        (progress.firstElementChild as HTMLElement).style.width = "100%";
        renderResult(result.hits, result.worstPerView);
        const bad = result.hits.filter((x) => x.level === "intolerable" || x.level === "disturbing").length;
        toast(bad ? `发现 ${bad} 处干扰/不可接受眩光` : "未发现明显直射眩光", bad ? "error" : "ok");
      } catch (err) {
        toast("眩光计算失败：" + (err as Error).message, "error");
      } finally {
        runBtn.disabled = false;
        setTimeout(() => (progress.style.display = "none"), 500);
      }
    };

    if (session.glare) renderResult(session.glare.hits, session.glare.worstPerView);

    function renderResult(hits: GlareHit[], worst: Record<number, GlareHit | undefined>): void {
      resultHost.replaceChildren();
      const viewpoints = session.walkthroughViewpoints;
      const intolerable = hits.filter((x) => x.level === "intolerable").length;
      const disturbing = hits.filter((x) => x.level === "disturbing").length;
      const perceptible = hits.filter((x) => x.level === "perceptible").length;
      const clean = viewpoints.length - Object.values(worst).filter(Boolean).length;

      const modelMap = new Map(store.project.luminaires.map((m) => [m.id, m]));
      const lampMap = new Map(store.project.lamps.map((l) => [l.id, l]));

      resultHost.append(
        h("h3", { class: "group" }, `结果概览（${viewpoints.length} 个视点）`),
        h("div", { class: "stat-grid" },
          h("div", { class: "stat danger" }, h("div", { class: "num" }, String(intolerable)), h("div", { class: "lbl" }, "不可接受")),
          h("div", { class: "stat warn" }, h("div", { class: "num" }, String(disturbing)), h("div", { class: "lbl" }, "干扰")),
          h("div", { class: "stat ok" }, h("div", { class: "num" }, String(clean)), h("div", { class: "lbl" }, "无眩光视点"))
        ),
        h("p", { class: "muted", style: "font-size:12px;margin-top:8px" }, `另有 ${perceptible} 处可察觉眩光（通常可接受）。等效光幕亮度 >0.6 判不可接受，>0.25 判干扰。`)
      );

      // 每视点最差值表
      const rows = Object.entries(worst)
        .map(([vid, hit]) => ({ vid: parseInt(vid, 10), hit }))
        .filter((r) => r.hit)
        .sort((a, b) => (b.hit?.veilingLuminance ?? 0) - (a.hit?.veilingLuminance ?? 0));

      resultHost.append(
        h("h3", { class: "group" }, "各视点最严重眩光"),
        h("div", { class: "table-wrap" },
          h("table", {},
            h("thead", {}, h("tr", {}, h("th", {}, "视点#"), h("th", {}, "灯位/型号"), h("th", {}, "偏轴角"), h("th", {}, "光幕亮度"), h("th", {}, "等级"), h("th", {}, ""))),
            h("tbody", {}, ...rows.map(({ vid, hit }) => {
              const lamp = lampMap.get(hit!.lampId);
              const model = lamp ? modelMap.get(lamp.modelId) : undefined;
              return h("tr", {},
                h("td", { class: "mono" }, `#${vid + 1}`),
                h("td", {}, model?.name ?? hit!.lampId),
                h("td", { class: "mono" }, `${hit!.angleDeg}°`),
                h("td", { class: "mono" }, fmt(hit!.veilingLuminance, 3)),
                h("td", {}, badge(LEVEL_LABEL[hit!.level], LEVEL_BADGE[hit!.level])),
                h("td", {}, h("button", { style: "padding:3px 9px", onclick: () => flyToView(vid) }, "飞到视点"))
              );
            }))
          )
        )
      );

      // 灯具责任排行
      const blame = new Map<string, number>();
      for (const hit of hits) blame.set(hit.lampId, (blame.get(hit.lampId) ?? 0) + (hit.level === "intolerable" ? 3 : hit.level === "disturbing" ? 2 : 1));
      const ranking = [...blame.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
      if (ranking.length) {
        resultHost.append(
          h("h3", { class: "group" }, "眩光责任灯位排行"),
          h("div", { class: "card" }, ...ranking.map(([lampId, score]) => {
            const lamp = lampMap.get(lampId);
            const model = lamp ? modelMap.get(lamp.modelId) : undefined;
            return h("div", { class: "row", style: "justify-content:space-between" },
              h("span", {}, model?.name ?? lampId, " ", h("span", { class: "tag" }, lamp ? lamp.mount : "")),
              h("span", {}, badge(`风险分 ${score}`, score >= 6 ? "danger" : score >= 3 ? "warn" : "info"))
            );
          }),
            h("p", { class: "muted", style: "font-size:12px" }, "建议：优先给高分灯位换更小光束角型号、加深防眩格栅，或改为藏石头后的间接照明。"))
        );
      }
    }

    function flyToView(index: number): void {
      const vp = session.walkthroughViewpoints[index];
      if (!vp) return;
      const cam = engine.camera;
      // ArcRotateCamera：把目标点放到视点前方，半径给小值模拟人眼站位
      const look = vp;
      cam.target = new Vector3(look.x, look.y, look.z);
      cam.radius = 0.2;
      toast(`已移动到视点 #${index + 1}`, "info");
    }

    const legend = h("div", { class: "legend" },
      h("div", { class: "item" }, h("span", { class: "dot", style: "background:var(--danger)" }), "不可接受 >0.6"),
      h("div", { class: "item" }, h("span", { class: "dot", style: "background:var(--warn)" }), "干扰 >0.25"),
      h("div", { class: "item" }, h("span", { class: "dot", style: "background:var(--accent-2)" }), "可察觉 >0.08")
    );
    document.getElementById("viewport-host")!.append(legend);

    return () => legend.remove();
  },
};
