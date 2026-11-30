import './styles.css';
import { buildShell, type AppShell } from './ui/shell.ts';
import { AppState } from './store/state.ts';
import { h, toast } from './ui/dom.ts';
import { CavePage } from './pages/cave.ts';
import { LibraryPage } from './pages/library.ts';
import { LayoutPage } from './pages/layout.ts';
import { PreviewPage } from './pages/preview.ts';
import { GlarePage } from './pages/glare.ts';
import { AlgaePage } from './pages/algae.ts';
import { SchedulePage } from './pages/schedule.ts';
import { InspectPage } from './pages/inspect.ts';
import { CaveViewer } from './scene/viewer.ts';
import { distributionFor } from './core/photometry.ts';

export interface PageCtx {
  app: AppState;
  shell: AppShell;
  viewer: CaveViewer;
}

export interface Page {
  id: string;
  mount(): void;
  onShow?(): void;
  onHide?(): void;
  onUpdate?(): void;
  /** Pages that show the 3D view return the cell it should occupy. */
  viewportSlot?(): HTMLElement | null;
}

async function main(): Promise<void> {
  const root = document.getElementById('app')!;
  const shell = buildShell(root);
  const app = new AppState();

  // The 3D viewport is shared across pages; it lives in the layout page's DOM
  // slot but keeps rendering while hidden pages are active (cheap) so switching
  // tabs never re-uploads 300k triangles.
  const viewerHolder = h('div', { class: 'viewer-holder' });
  const viewer = new CaveViewer({
    canvas: (() => {
      const c = document.createElement('canvas');
      c.className = 'viewport';
      viewerHolder.append(c);
      return c;
    })(),
  });
  viewerHolder.style.cssText = 'position:relative;width:100%;height:100%;display:none';

  const ctx: PageCtx = { app, shell, viewer };
  const pages: Page[] = [
    new CavePage(ctx),
    new LibraryPage(ctx),
    new LayoutPage(ctx),
    new PreviewPage(ctx),
    new GlarePage(ctx),
    new AlgaePage(ctx),
    new SchedulePage(ctx),
    new InspectPage(ctx),
  ];
  const byId = new Map(pages.map((p) => [p.id, p]));
  const mounts = new Map<string, HTMLElement>();

  for (const p of pages) {
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.page = p.id;
    mount(p, el, ctx);
    mounts.set(p.id, el);
    shell.pageHost.append(el);
  }

  function mount(p: Page, el: HTMLElement, _ctx: PageCtx) {
    (p as unknown as { container: HTMLElement }).container = el;
    p.mount();
  }

  let current = '';
  // Nested `.page` elements used to be created by the pages themselves, which
  // broke the hidden toggling. Pages now render into flat grids, so hide the
  // outer slot only.
  function show(id: string) {
    const p = byId.get(id);
    if (!p) return;
    if (current) byId.get(current)?.onHide?.();
    // Hide *every* other page, not just the previous one: on the first call
    // nothing has been hidden yet, so a previous-only toggle leaves all tabs
    // stacked on top of each other.
    for (const [pid, el] of mounts) el.classList.toggle('hidden', pid !== id);
    current = id;
    app.activePage = id;
    mounts.get(id)?.classList.remove('hidden');
    const slot = p.viewportSlot?.() ?? null;
    if (slot) {
      // Move the single WebGL canvas into this page's cell rather than
      // re-creating it — a fresh Engine per tab switch would resend 300k faces.
      viewerHolder.style.cssText = 'position:relative;width:100%;height:100%;display:block';
      slot.append(viewerHolder);
      viewer.resize();
    } else {
      viewerHolder.style.display = 'none';
    }
    p.onShow?.();
    // Pages that own a render mode declare it; re-apply after the swap so a
    // stale lighting-mode paint from another tab cannot win.
    if (id === 'algae' || id === 'glare' || id === 'preview' || id === 'layout') {
      viewer.applyModeForPage(id);
    }
  }

  window.addEventListener('app:navigate', (e) => show((e as CustomEvent<string>).detail));
  app.subscribe(() => {
    for (const p of pages) if (p.id === current) p.onUpdate?.();
  });
  app.onStatus((text, kind) => shell.setStatus(text, kind as 'idle' | 'busy' | 'ok' | 'warn'));

  // Global keyboard shortcuts.
  window.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement)?.tagName === 'INPUT' || (e.target as HTMLElement)?.tagName === 'TEXTAREA') return;
    if (e.key === '1') shell.setPage('cave');
    if (e.key === '2') shell.setPage('library');
    if (e.key === '3') shell.setPage('layout');
    if (e.key === '4') shell.setPage('preview');
    if (e.key === '5') shell.setPage('glare');
    if (e.key === '6') shell.setPage('algae');
    if (e.key === '7') shell.setPage('schedule');
    if (e.key === '8') shell.setPage('inspect');
  });

  // Boot: restore project, build cave, run the first analysis.
  try {
    await app.restoreOrCreate();
  } catch {
    /* memory-only mode */
  }
  await app.buildScene();
  viewer.setCave(app.scene!.mesh);
  viewer.setSamples(app.scene!.samples);
  show('cave');
  shell.setPage('cave');
  viewer.engine.runRenderLoop(() => {
    // FPS readout is cheap; push it to the top bar twice a second.
    if (Math.random() < 0.02) updateStats();
  });
  // Push the lamps that matter into the rock shader every time the design or
  // the camera changes. The solver uses all 40; the forward shader gets the 8
  // nearest to the camera target, ranked by luminous flux × level.
  function feedSceneLights(): void {
    const target = viewer.cameraTarget();
    const entries: {
      pos: [number, number, number];
      dir: [number, number, number];
      intensity: number;
      cosInner: number;
      cosOuter: number;
      rgb: [number, number, number];
    }[] = [];
    for (const l of app.project.lights) {
      if (!l.enabled || l.level <= 0) continue;
      const m = app.modelFor(l);
      if (!m) continue;
      const dist = distributionFor(m);
      const intensity = m.lumens * l.level * dist.cdPerLumen;
      const halfInner = Math.acos(0.5);
      const half = Math.max(0.03, (m.beamAngle * Math.PI) / 360);
      const field = Math.max(half, (m.fieldAngle * Math.PI) / 360);
      void halfInner;
      // Distance to the camera target decides who gets one of the 8 slots.
      const d2 =
        (l.pos[0] - target.x) ** 2 + (l.pos[1] - target.y) ** 2 + (l.pos[2] - target.z) ** 2;
      const cct = l.cctOverride ?? m.cct;
      const t = Math.max(0, Math.min(1, (cct - 2000) / 5000));
      entries.push({
        pos: l.pos,
        dir: l.dir,
        intensity,
        cosInner: Math.cos(half),
        cosOuter: Math.cos(Math.min(Math.PI * 0.49, field * 1.15)),
        rgb: [1.0, 0.74 + 0.22 * t, 0.42 + 0.5 * t],
      });
      void d2;
    }
    entries.sort((a, b) => b.intensity - a.intensity);
    viewer.setSceneLights(entries.slice(0, 8));
  }

  function updateStats() {
    const s = viewer.stats();
    app.fps = s.fps;
    const stats = shell.pageStats;
    stats.replaceChildren(
      h('span', { class: 'pill mono' }, `${s.fps.toFixed(0)} fps`),
      h('span', { class: 'pill mono' }, `${Math.round(s.triangles / 1000)}k 面`),
      h('span', { class: 'pill mono' }, `${s.drawCalls} draws`),
    );
  }
  setInterval(updateStats, 600);

  let lastLights = '';
  app.subscribe(() => {
    refreshFixtures();
    feedSceneLights();
    const r = app.result;
    if (r) viewer.rememberAnalysis(r.lux, r.ratio);
  });
  refreshFixtures();
  feedSceneLights();
  function refreshFixtures() {
    const lights = app.project.lights;
    const sig = lights.map((l) => l.id + l.groupId + l.enabled).join(',') + app.project.groups.map((g) => g.color).join(',');
    if (sig === lastLights) return;
    lastLights = sig;
    viewer.setLights(lights, (l) => {
      const g = app.groupFor(l);
      const hex = g?.color ?? '#ffd977';
      const n = parseInt(hex.slice(1), 16);
      return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    });
    viewer.setCableRuns(app.project.runs);
    feedSceneLights();
  }

  window.addEventListener('error', (e) => toast('运行错误: ' + e.message, 'warn'));
  window.addEventListener('unhandledrejection', (e) => toast('异步错误: ' + String(e.reason), 'warn'));
}

main().catch((e) => {
  document.body.innerHTML = `<pre style="color:#f88;padding:24px;font:13px monospace">启动失败:\n${e?.stack ?? e}</pre>`;
});
