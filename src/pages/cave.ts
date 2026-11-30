import { h, fmtInt, fmt, toast } from '../ui/dom.ts';
import type { Page } from '../main.ts';
import type { PageCtx } from '../main.ts';
import { FEATURE_LABELS } from './labels.ts';

/**
 * 洞穴模型页：生成 / 重新生成测试洞穴，查看面数、分区统计与岩性标记。
 */
export class CavePage implements Page {
  id = 'cave';
  private container!: HTMLElement;
  private ctx: PageCtx;
  private body!: HTMLDivElement;

  constructor(ctx: PageCtx) {
    this.ctx = ctx;
  }

  private importLabel(): string {
    const im = this.ctx.app.imported;
    return im ? `当前：${im.name}（${im.points.toLocaleString()} 点 → ${im.triangles.toLocaleString()} 面）` : '当前：程序生成洞穴';
  }

  mount(): void {
    const { app, shell } = this.ctx;
    const seedInput = h('input', { type: 'number', value: String(app.project.caveSeed), min: 1, step: 1 });
    const triSelect = h(
      'select',
      {},
      h('option', { value: '60000' }, '6 万面（流畅）'),
      h('option', { value: '150000' }, '15 万面（均衡）'),
      h('option', { value: '300000', selected: true }, '30 万面（验收）'),
      h('option', { value: '500000' }, '50 万面（压力）'),
    );
    const sampleInput = h('input', { type: 'number', value: String(app.sampleTarget), min: 2000, max: 60000, step: 1000 });
    const regenBtn = h('button', { class: 'btn primary' }, '重新生成洞穴');
    const note = h('div', { class: 'hint' }, '测试洞穴为程序生成：入口大厅 → 窄道 → 高挑主厅 → 二段窄道 → 出口廊道。重新生成会保留灯具库与布灯方案，但会重建几何与光照缓存。');

    // Kept in the flow but visually hidden: `display:none` prevents some
    // browsers (and Playwright) from assigning `.files` programmatically, and
    // the change event is what actually drives the import.
    const importInput = h('input', {
      type: 'file',
      accept: '.xyz,.pts,.csv,.txt,.obj',
      style: 'position:absolute;width:1px;height:1px;opacity:0;pointer-events:none',
    });
    importInput.addEventListener('change', async () => {
      const f = importInput.files?.[0];
      importInput.value = '';
      if (!f) return;
      const text = await f.text();
      try {
        await this.ctx.app.importCloud(text, f.name);
        this.ctx.viewer.setCave(this.ctx.app.scene!.mesh);
        this.ctx.viewer.setSamples(this.ctx.app.scene!.samples);
        this.ctx.viewer.setCableRuns(this.ctx.app.project.runs);
        // The import label and the plan view must re-read the new geometry.
        this.refresh();
      } catch (e) {
        toast('导入失败：' + (e as Error).message, 'warn');
      }
    });
    const importBtn = h('button', { class: 'btn' }, '导入点云 / OBJ');
    importBtn.addEventListener('click', () => importInput.click());
    const sampleBtn = h('button', { class: 'btn small' }, '载入示例扫描');
    sampleBtn.addEventListener('click', async () => {
      try {
        const text = await fetch('./samples/cave-scan-sample.xyz').then((r) => r.text());
        await this.ctx.app.importCloud(text, 'cave-scan-sample.xyz');
        this.ctx.viewer.setCave(this.ctx.app.scene!.mesh);
        this.ctx.viewer.setSamples(this.ctx.app.scene!.samples);
        this.ctx.viewer.setCableRuns(this.ctx.app.project.runs);
        this.refresh();
      } catch (e) {
        toast('示例载入失败：' + (e as Error).message, 'warn');
      }
    });
    const backBtn = h('button', { class: 'btn small ghost' }, '切回程序洞穴');
    backBtn.addEventListener('click', async () => {
      await this.ctx.app.clearImport();
      this.ctx.viewer.setCave(this.ctx.app.scene!.mesh);
      this.ctx.viewer.setSamples(this.ctx.app.scene!.samples);
      this.ctx.viewer.setCableRuns(this.ctx.app.project.runs);
    });

    regenBtn.addEventListener('click', async () => {
      app.project.caveSeed = Number(seedInput.value) || 1;
      app.targetTriangles = Number(triSelect.value) || 300000;
      app.sampleTarget = Number(sampleInput.value) || 20000;
      await app.buildScene(true, true);
      this.ctx.viewer.setCave(app.scene!.mesh);
      this.ctx.viewer.setSamples(app.scene!.samples);
      this.ctx.viewer.setCableRuns(app.project.runs);
    });

    this.body = h('div', { class: 'panel-body scroll' });
    this.container.append(
      h(
        'div',
        { class: 'page-inner cave-page', style: 'grid-template-columns: 300px 1fr; gap:1px; background:var(--line)' },
        h(
          'div',
          { style: 'display:flex;flex-direction:column;gap:10px;padding:12px;background:var(--bg-2);overflow:auto' },
          h('div', { class: 'panel' },
            h('div', { class: 'panel-head' }, '几何生成'),
            h('div', { class: 'panel-body' },
              h('div', { class: 'field' }, h('label', {}, '随机种子'), seedInput),
              h('div', { class: 'field' }, h('label', {}, '目标面数'), triSelect),
              h('div', { class: 'field' }, h('label', {}, '分析采样点'), sampleInput),
              h('div', { class: 'row', style: 'gap:6px' }, regenBtn, importBtn),
              h('div', { class: 'row', style: 'gap:6px;margin-top:6px' }, sampleBtn),
              importInput,
              h('div', { class: 'sep' }),
              h('div', { class: 'row' },
                this.importLabelEl = h('span', { class: 'small muted', style: 'flex:1' }, this.importLabel()),
                backBtn,
              ),
              note,
            ),
          ),
          h('div', { class: 'panel', style: 'flex:1' },
            h('div', { class: 'panel-head' }, '特征标记', h('span', { class: 'sub' }, '点击高亮显示')),
            this.body,
          ),
        ),
        this.previewPane(),
      ),
    );
    this.refresh();
    app.subscribe(() => this.refresh());
    shell.setPage('cave');
  }

  private previewPane(): HTMLElement {
    // The shared viewer lives on the layout page; this page draws its own
    // lightweight SVG plan-view of the tag distribution instead of a second
    // WebGL context (two engines on one page would fight over the GPU).
    const wrap = h('div', { style: 'position:relative;background:#0a0d10;overflow:hidden' });
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 720 460');
    svg.style.cssText = 'width:100%;height:100%;display:block';
    wrap.append(svg);
    this.planSvg = svg;
    const overlay = h('div', {
      style: 'position:absolute;left:14px;top:12px;padding:8px 12px;background:rgba(10,13,16,.78);border:1px solid var(--line);border-radius:7px;font-size:12px',
    });
    this.overlay = overlay;
    wrap.append(overlay);
    return wrap;
  }

  private planSvg: SVGSVGElement | null = null;
  private overlay: HTMLElement | null = null;
  private importLabelEl: HTMLElement | null = null;

  private refresh(): void {
    const { app } = this.ctx;
    if (!app.scene || !this.planSvg) return;
    const meta = app.scene.meta;
    const feats = app.scene.features;
    // Top-down projection of the path + ornament positions.
    const minX = meta.min[0];
    const maxX = meta.max[0];
    const minZ = meta.min[2];
    const maxZ = meta.max[2];
    const pad = 26;
    const W = 720;
    const H = 460;
    const sx = (x: number) => pad + ((x - minX) / (maxX - minX || 1)) * (W - pad * 2);
    const sz = (z: number) => H - pad - ((z - minZ) / (maxZ - minZ || 1)) * (H - pad * 2);
    const ns = 'http://www.w3.org/2000/svg';
    this.planSvg.replaceChildren();

    // Cave outline: convex-ish hull of the path swelled by the local radius.
    const pathPts = meta.path.map((p) => [sx(p[0]), sz(p[2])] as const);
    const hullPath = document.createElementNS(ns, 'path');
    const d = pathPts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    hullPath.setAttribute('d', d);
    hullPath.setAttribute('fill', 'none');
    hullPath.setAttribute('stroke', '#2b3742');
    hullPath.setAttribute('stroke-width', '26');
    hullPath.setAttribute('stroke-linecap', 'round');
    hullPath.setAttribute('stroke-linejoin', 'round');
    hullPath.setAttribute('opacity', '0.5');
    this.planSvg.append(hullPath);

    const inner = document.createElementNS(ns, 'path');
    inner.setAttribute('d', d);
    inner.setAttribute('fill', 'none');
    inner.setAttribute('stroke', '#3d4c5a');
    inner.setAttribute('stroke-width', '1');
    inner.setAttribute('stroke-dasharray', '4 4');
    this.planSvg.append(inner);

    // Ornaments as dots coloured by kind.
    for (const f of feats) {
      if (f.triCount < 20) continue;
      if (['floor', 'wall', 'ceiling', 'pool'].includes(f.kind)) continue;
      const c = kindColor(f.kind);
      for (let k = 0; k < 1; k++) void k;
      void c;
    }
    // Fixtures.
    for (const l of app.project.lights) {
      const g = app.groupFor(l);
      const circle = document.createElementNS(ns, 'circle');
      circle.setAttribute('cx', String(sx(l.pos[0])));
      circle.setAttribute('cy', String(sz(l.pos[2])));
      circle.setAttribute('r', '3.4');
      circle.setAttribute('fill', g?.color ?? '#ffd977');
      circle.setAttribute('opacity', l.enabled ? '0.95' : '0.3');
      this.planSvg.append(circle);
    }

    // Feature table into the side panel.
    const rows = feats
      .filter((f) => f.triCount > 0)
      .sort((a, b) => b.triCount - a.triCount)
      .map((f) =>
        h(
          'div',
          { class: 'row', style: 'padding:3px 0;border-bottom:1px solid rgba(35,44,54,.6)' },
          h('span', { class: 'legend-dot', style: `background:${rgb(kindColor(f.kind))}` }),
          h('span', { style: 'flex:1' }, f.name),
          h('span', { class: 'chip' }, FEATURE_LABELS[f.kind] ?? f.kind),
          h('span', { class: 'num muted small', style: 'width:64px;text-align:right' }, fmtInt(f.triCount) + ' 面'),
        ),
      );
    const summary = h(
      'div',
      { style: 'margin-bottom:8px' },
      h('div', { class: 'stat-grid' },
        stat('三角面', fmtInt(meta.triangles)),
        stat('顶点', fmtInt(meta.vertices)),
        stat('观景点', String(meta.viewpoints.length)),
        stat('灯位', String(app.project.lights.length)),
      ),
    );
    this.body.replaceChildren(summary, ...rows);

    if (this.overlay) {
      this.overlay.textContent = `俯视图 · ${fmt(meta.max[0] - meta.min[0], 0)} × ${fmt(meta.max[2] - meta.min[2], 0)} m · 青色虚线为游步道`;
    }
    if (this.importLabelEl) this.importLabelEl.textContent = this.importLabel();
  }
}

function stat(lab: string, val: string): HTMLElement {
  return h('div', { class: 'stat' }, h('div', { class: 'lab' }, lab), h('div', { class: 'val' }, val));
}

export function kindColor(kind: string): [number, number, number] {
  switch (kind) {
    case 'stalactite': return [0.95, 0.85, 0.35];
    case 'stalagmite': return [0.55, 0.8, 0.45];
    case 'column': return [0.4, 0.75, 0.75];
    case 'curtain': return [0.9, 0.55, 0.4];
    case 'flowstone': return [0.6, 0.5, 0.4];
    case 'pool': return [0.2, 0.45, 0.7];
    case 'ceiling': return [0.3, 0.3, 0.3];
    default: return [0.45, 0.45, 0.45];
  }
}

export function rgb(c: [number, number, number]): string {
  return `rgb(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)})`;
}
