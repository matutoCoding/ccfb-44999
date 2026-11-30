// 页面 4：效果预览 —— 湿岩反光/滴水开关、环境光调节、第一人称漫游、全屏
import { h, toast } from "../ui/dom";
import type { PageModule } from "../ui/router";
import { session } from "../app/session";
import { getEngine, syncSceneLamps, togglePanel } from "../app/viewport";
import { store } from "../core/store";
import { slider } from "../ui/dom";

export const previewPage: PageModule = {
  title: "效果预览",
  icon: "✨",
  render(container) {
    if (!session.cave) {
      container.append(h("div", { class: "empty" }, "请先加载洞穴"));
      return;
    }
    const engine = getEngine();
    syncSceneLamps();
    engine.hideHeatmap();

    container.append(
      h("h2", { class: "page-title" }, "效果预览"),
      h("p", { class: "lede" }, "湿岩面通过清漆水膜层（clearcoat, IOR 1.33）反射灯光；钟乳石尖端的水滴以实例化粒子循环下落，在水膜上形成点状高光。")
    );

    // 钟乳石尖端作为滴水源
    const dripOrigins = session.cave.features
      .filter((f) => f.type === "stalactite")
      .map((f) => f.center);

    let drips = engine.dripsEnabled;
    let helpers = false;
    engine.setHelpersVisible(false);
    let walk = false;
    let walkCtl: ReturnType<typeof engine.enterWalkthrough> | null = null;

    const dripBtn = h("button", { class: drips ? "primary" : "" }, drips ? "💧 滴水高光：开" : "💧 滴水高光：关");
    dripBtn.onclick = () => {
      drips = !drips;
      if (drips) {
        engine.enableDrips(dripOrigins.length ? dripOrigins : session.cave!.walkway.slice(0, 10));
        toast("已开启钟乳石滴水", "ok");
      } else engine.disableDrips();
      dripBtn.className = drips ? "primary" : "";
      dripBtn.textContent = drips ? "💧 滴水高光：开" : "💧 滴水高光：关";
    };

    const helperBtn = h("button", {}, helpers ? "辅助线：开" : "辅助线：关");
    helperBtn.onclick = () => {
      helpers = !helpers;
      engine.setHelpersVisible(helpers);
      helperBtn.textContent = helpers ? "辅助线：开" : "辅助线：关";
    };

    const ambientSlider = slider(0.5, 0, 1, 0.05, (v) => engine.setAmbientScale(v));
    const speedSlider = slider(2.2, 0.5, 6, 0.1, (v) => walkCtl?.setSpeed(v));

    const walkBtn = h("button", { class: "primary" }, "▶ 开始游步道漫游");
    const walkState = h("div", { class: "gauge", style: "margin-top:8px" }, h("div", { style: "width:0%;background:var(--accent-2)" }));
    const walkLabel = h("div", { class: "muted", style: "font-size:12px;margin-top:4px" }, "待机");

    walkBtn.onclick = () => {
      if (!session.cave) return;
      if (!walk) {
        walkCtl = engine.enterWalkthrough(session.cave.walkway);
        walk = true;
        walkBtn.textContent = "■ 结束漫游";
        walkCtl.onMove = (_pos, seg) => {
          const pct = Math.round(walkCtl!.progress * 100);
          (walkState.firstElementChild as HTMLElement).style.width = pct + "%";
          walkLabel.textContent = `漫游中 · 第 ${seg + 1}/${session.cave!.walkway.length} 段 · ${pct}%`;
        };
      } else {
        engine.exitWalkthrough();
        walkCtl = null;
        walk = false;
        walkBtn.textContent = "▶ 开始游步道漫游";
        walkLabel.textContent = "已结束";
      }
    };

    const fullscreenBtn = h("button", {}, "⛶ 全屏 3D（隐藏面板）");
    fullscreenBtn.onclick = () => {
      togglePanel(true);
      const exit = h("button", { style: "position:absolute;top:14px;right:14px;z-index:30;background:rgba(20,25,32,0.9)" }, "退出全屏");
      const host = document.getElementById("viewport-host")!;
      exit.onclick = () => {
        togglePanel(false);
        exit.remove();
      };
      host.append(exit);
      setTimeout(() => engine.engine.resize(), 80);
    };

    const hud = h("div", { class: "hud" },
      h("div", {}, h("b", {}, "材质"), " 湿石灰岩 PBR · clearcoat 水膜 IOR 1.33 · 粗糙度 0.62/0.12"),
      h("div", { style: "margin-top:4px" }, h("b", {}, "动态光源"), " 距视点最近 8 盏，按距离实时切换")
    );
    document.getElementById("viewport-host")!.append(hud);

    container.append(
      h("h3", { class: "group" }, "渲染特性"),
      h("div", { class: "card" },
        h("div", { class: "section-actions" }, dripBtn, helperBtn),
        h("div", { class: "row", style: "margin-top:12px" }, h("label", {}, "环境残光"), ambientSlider),
        h("p", { class: "muted", style: "font-size:12px" }, "环境残光模拟洞口天光，建议保持低值，让灯具成为主光源以还原真实洞穴氛围。")
      ),
      h("h3", { class: "group" }, "游步道第一人称漫游"),
      h("div", { class: "card" },
        h("div", { class: "section-actions" }, walkBtn),
        h("div", { class: "row" }, h("label", {}, "行走速度 m/s"), speedSlider),
        walkState,
        walkLabel,
        h("p", { class: "muted", style: "font-size:12px;margin-top:8px" }, "漫游时动态光源随视点切换；评估直射眩光请前往「眩光漫步」页。")
      ),
      h("h3", { class: "group" }, "显示"),
      h("div", { class: "card" }, fullscreenBtn)
    );

    const lampCount = store.project.lamps.filter((l) => l.enabled).length;
    container.append(
      h("div", { class: "stat-grid" },
        h("div", { class: "stat" }, h("div", { class: "num" }, String(lampCount)), h("div", { class: "lbl" }, "启用灯位")),
        h("div", { class: "stat" }, h("div", { class: "num" }, String(session.cave.triangleCount.toLocaleString())), h("div", { class: "lbl" }, "三角面")),
        h("div", { class: "stat" }, h("div", { class: "num" }, dripOrigins.length ? String(dripOrigins.length) : "0"), h("div", { class: "lbl" }, "滴水钟乳石"))
      )
    );

    return () => {
      if (walk) {
        engine.exitWalkthrough();
        walk = false;
      }
      engine.setHelpersVisible(true);
      hud.remove();
    };
  },
};
