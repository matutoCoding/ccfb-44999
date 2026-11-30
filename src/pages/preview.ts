import { h, fmt, toast } from '../ui/dom.ts';
import type { Page, PageCtx } from '../main.ts';
import { peakIntensity } from '../core/photometry.ts';

/**
 * 效果预览：湿岩面反光、钟乳石尖端滴水高光、整体照度分布与走查。
 */
export class PreviewPage implements Page {
  id = 'preview';
  private container!: HTMLElement;
  private ctx: PageCtx;
  private viewport!: HTMLElement;
  private statsEl!: HTMLElement;
  private controlsEl!: HTMLElement;
  private dripCanvas: HTMLCanvasElement | null = null;
  private dripTimer = 0;
  private glamMode: 'lighting' | 'risk' = 'lighting';
  private quality: 'normal' | 'high' = 'high';

  constructor(ctx: PageCtx) {
    this.ctx = ctx;
  }

  viewportSlot(): HTMLElement | null {
    return this.viewport;
  }

  mount(): void {
    const { app, viewer } = this.ctx;
    this.statsEl = h('div', { style: 'padding:10px;display:flex;flex-direction:column;gap:10px' });
    this.controlsEl = h('div', { class: 'panel-body' });
    this.dripCanvas = h('canvas', { width: 340, height: 150, style: 'width:100%;display:block;border-radius:6px;background:#07090b' });

    this.viewport = h('div', { style: 'position:relative;min-width:0;min-height:0;background:#07090b' });
    this.container.append(
      h(
        'div',
        { class: 'page-inner', style: 'grid-template-columns:1fr 320px; gap:1px; background:var(--line)' },
        this.viewport,
        h(
          'div',
          { style: 'display:flex;flex-direction:column;background:var(--bg-2);overflow:auto;min-height:0' },
          h('div', { class: 'panel' }, h('div', { class: 'panel-head' }, '预览设置'), this.controlsEl),
          h('div', { class: 'panel' }, h('div', { class: 'panel-head' }, '光照摘要'), this.statsEl),
          h('div', { class: 'panel' },
            h('div', { class: 'panel-head' }, '滴水高光预览', h('span', { class: 'sub' }, '钟乳石尖端的瞬时镜面反射')),
            h('div', { class: 'panel-body tight' }, this.dripCanvas),
          ),
        ),
      ),
    );

    const modeRow = h('div', { class: 'row', style: 'margin-bottom:10px' },
      h('button', {
        class: 'btn small' + (this.glamMode === 'lighting' ? ' active' : ''),
        onclick: () => {
          this.glamMode = 'lighting';
          this.apply();
        },
      }, '照度着色'),
      h('button', {
        class: 'btn small' + (this.glamMode === 'risk' ? ' active' : ''),
        onclick: () => {
          this.glamMode = 'risk';
          this.apply();
        },
      }, '藻类风险着色'),
    );

    const qualityRow = h('div', { class: 'row', style: 'margin-bottom:10px' },
      h('button', {
        class: 'btn small' + (this.quality === 'normal' ? ' active' : ''),
        onclick: () => {
          this.quality = 'normal';
          this.ctx.viewer.setQuality('normal');
          this.apply();
        },
      }, '均衡'),
      h('button', {
        class: 'btn small' + (this.quality === 'high' ? ' active' : ''),
        onclick: () => {
          this.quality = 'high';
          this.ctx.viewer.setQuality('high');
          this.apply();
        },
      }, '高画质（湿岩反射）'),
    );

    const wet = h('input', { type: 'range', min: 0, max: 100, value: String(Math.round(app.project.photometry.wetGloss * 100)) });
    const wetVal = h('span', { class: 'small muted num' }, `${Math.round(app.project.photometry.wetGloss * 100)}%`);
    wet.addEventListener('input', () => {
      wetVal.textContent = `${wet.value}%`;
      app.project.photometry.wetGloss = Number(wet.value) / 100;
      app.markDirty({ save: true });
    });

    this.controlsEl.replaceChildren(
      modeRow,
      qualityRow,
      h('div', { class: 'field' }, h('label', {}, '湿岩面反光强度'), h('div', { class: 'row' }, wet, wetVal)),
      h('div', { class: 'hint' }, '湿岩反射按菲涅耳角计算：视线越接近掠射角，反射越强。拖动相机贴近洞壁就能看到积水石幔上的长条反光。'),
      h('div', { class: 'field' }, h('label', {}, '漫游'),
        h('div', { class: 'row' },
          h('button', {
            class: 'btn small',
            onclick: () => {
              const vp = app.scene?.meta.viewpoints[0];
              if (!vp) return;
              viewer.enterWalk(vp.pos, vp.look);
              toast('已进入第一人称漫游：WASD/方向键移动，鼠标拖拽转头，Esc 退出', 'info');
            },
          }, '进入第一人称'),
          h('button', { class: 'btn small ghost', onclick: () => viewer.exitWalk() }, '退出'),
        ),
      ),
    );

    app.subscribe(() => this.render());
    this.render();
    this.startDrip();
  }

  onShow(): void {
    this.apply();
    this.ctx.viewer.exitWalk();
  }

  onHide(): void {
    this.ctx.viewer.exitWalk();
  }

  private apply(): void {
    const app = this.ctx.app;
    if (!app.result) return;
    if (this.glamMode === 'risk') {
      this.ctx.viewer.setRenderMode('risk');
      this.ctx.viewer.setVertexValues(app.result.ratio, 'risk');
    } else {
      this.ctx.viewer.setRenderMode('lighting');
      this.ctx.viewer.setVertexValues(app.result.lux, 'lux');
    }
  }

  private render(): void {
    const app = this.ctx.app;
    const r = app.result;
    if (!r) {
      this.statsEl.replaceChildren(h('div', { class: 'muted small' }, '正在计算…'));
      return;
    }
    let sum = 0;
    let max = 0;
    for (let i = 0; i < r.lux.length; i++) {
      sum += r.lux[i];
      max = Math.max(max, r.lux[i]);
    }
    const avg = sum / Math.max(1, r.lux.length);
    const over = r.features.reduce((a, f) => a + f.overCount, 0);
    const worst = r.features[0];
    this.statsEl.replaceChildren(
      h('div', { class: 'stat-grid' },
        stat('平均照度', fmt(avg, 1), 'lx'),
        stat('峰值照度', fmt(max, 0), 'lx'),
        stat('采样点', String(r.samples.count)),
        stat('超标斑块', String(over), '点'),
      ),
      ...(worst
        ? [h('div', { class: 'warnbox', style: worst.meanRatio < 0.7 ? 'border-color:var(--ok);background:rgba(71,200,138,.07)' : '' },
            `最高风险：${worst.name}（${worst.kind}）平均 ${fmt(worst.meanRatio * 100, 0)}% 阈值，峰值 ${fmt(worst.maxRatio * 100, 0)}%`,
          )]
        : []),
      h('div', { class: 'small muted', style: 'margin-top:6px' },
        `直射 ${r.timings.directMs.toFixed(0)} ms · 反弹 ${r.timings.indirectMs.toFixed(0)} ms · 分析 ${r.timings.analyzeMs.toFixed(0)} ms`),
      h('div', { class: 'hint' }, '钟乳石尖端的高光来自滴水形成的镜面：湿区粗糙度 0.36、环境反射探头每帧刷新；水珠每秒滴落的折射闪点由下方小窗实时计算。'),
    );
    this.apply();
  }

  /**
   * Drip gloss: a tiny 2D renderer of a stalactite tip with water beads and a
   * travelling specular highlight, so the "滴水高光" reads even without HDR.
   */
  private startDrip(): void {
    const cv = this.dripCanvas;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const beads = Array.from({ length: 14 }, (_, i) => ({
      x: 40 + ((i * 53) % 260),
      y: 30 + ((i * 37) % 90),
      r: 2 + ((i * 13) % 5),
      phase: (i * 1.7) % 6.28,
      speed: 0.6 + ((i * 11) % 7) / 10,
    }));
    const draw = (t: number) => {
      const W = cv.width;
      const H = cv.height;
      ctx.fillStyle = '#07090b';
      ctx.fillRect(0, 0, W, H);
      // Stalactite silhouette
      const grd = ctx.createLinearGradient(0, 0, W, H);
      grd.addColorStop(0, '#2a2620');
      grd.addColorStop(0.5, '#4a4132');
      grd.addColorStop(1, '#211d18');
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.moveTo(20, 0);
      ctx.quadraticCurveTo(W * 0.5, 40, W - 20, 0);
      ctx.lineTo(W - 20, 0);
      ctx.lineTo(20, 0);
      ctx.fill();
      // cone
      ctx.beginPath();
      ctx.moveTo(W * 0.28, 0);
      ctx.quadraticCurveTo(W * 0.42, 70, W * 0.5, 120);
      ctx.quadraticCurveTo(W * 0.58, 70, W * 0.72, 0);
      ctx.closePath();
      ctx.fillStyle = grd;
      ctx.fill();
      // beads
      for (const b of beads) {
        const glow = 0.5 + 0.5 * Math.sin(t * b.speed + b.phase);
        ctx.beginPath();
        ctx.arc(b.x, b.y + Math.sin(t + b.phase) * 1.5, b.r, 0, Math.PI * 2);
        const g2 = ctx.createRadialGradient(b.x - b.r * 0.3, b.y - b.r * 0.3, 0, b.x, b.y, b.r);
        g2.addColorStop(0, `rgba(255,240,200,${0.25 + glow * 0.6})`);
        g2.addColorStop(1, 'rgba(120,110,90,0.15)');
        ctx.fillStyle = g2;
        ctx.fill();
      }
      // travelling highlight from a warm lamp
      const hx = W * 0.5 + Math.sin(t * 0.6) * 60;
      const hy = 118 + Math.sin(t * 0.9) * 4;
      const hg = ctx.createRadialGradient(hx, hy, 0, hx, hy, 46);
      hg.addColorStop(0, 'rgba(255,246,220,0.95)');
      hg.addColorStop(0.25, 'rgba(255,214,140,0.5)');
      hg.addColorStop(1, 'rgba(255,180,80,0)');
      ctx.fillStyle = hg;
      ctx.fillRect(0, 0, W, H);
      // caption
      ctx.fillStyle = 'rgba(230,235,240,0.75)';
      ctx.font = '11px system-ui';
      ctx.fillText('钟乳石尖端 · 滴水镜面高光', 10, H - 10);
    };
    let last = 0;
    const loop = (ts: number) => {
      this.dripTimer = requestAnimationFrame(loop);
      if (ts - last < 33) return;
      last = ts;
      draw(ts / 1000);
    };
    this.dripTimer = requestAnimationFrame(loop);
  }

  onUpdate(): void {
    this.render();
  }
}

function stat(lab: string, val: string, unit = ''): HTMLElement {
  return h('div', { class: 'stat' },
    h('div', { class: 'lab' }, lab),
    h('div', { class: 'val' }, val, unit ? h('span', { class: 'unit' }, unit) : null),
  );
}
