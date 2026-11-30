import { h, fmt } from '../ui/dom.ts';
import type { Page, PageCtx } from '../main.ts';
import type { GlareViewpoint } from '../core/analysis.ts';

/**
 * 眩光巡检：沿游步道逐个观景点计算 UGR，看直射眩光落在哪段。
 */
export class GlarePage implements Page {
  id = 'glare';
  private container!: HTMLElement;
  private ctx: PageCtx;
  private viewport!: HTMLElement;
  private listEl!: HTMLElement;
  private detailEl!: HTMLElement;
  private summaryEl!: HTMLElement;
  private selected = 0;

  constructor(ctx: PageCtx) {
    this.ctx = ctx;
  }

  viewportSlot(): HTMLElement | null {
    return this.viewport;
  }

  mount(): void {
    const { app } = this.ctx;
    this.summaryEl = h('div', { style: 'padding:10px' });
    this.listEl = h('div', { class: 'panel-body tight scroll', style: 'flex:1' });
    this.detailEl = h('div', { class: 'panel-body scroll', style: 'flex:1' });

    this.viewport = h('div', { style: 'position:relative;min-width:0;min-height:0;background:#07090b' });
    this.container.append(
      h(
        'div',
        { class: 'page-inner', style: 'grid-template-columns:1fr 300px 300px; gap:1px; background:var(--line)' },
        this.viewport,
        h('div', { style: 'display:flex;flex-direction:column;background:var(--bg-2);min-height:0' },
          h('div', { class: 'panel-head' }, '观景点 UGR', h('div', { class: 'spacer' }), h('span', { class: 'sub' }, '沿游步道')),
          this.summaryEl,
          this.listEl,
        ),
        h('div', { style: 'display:flex;flex-direction:column;background:var(--bg-2);min-height:0' },
          h('div', { class: 'panel-head' }, '眩光来源'),
          this.detailEl,
        ),
      ),
    );
    app.subscribe(() => this.render());
    this.render();
  }

  private render(): void {
    const r = this.ctx.app.result;
    if (!r) {
      this.listEl.replaceChildren(h('div', { class: 'muted small', style: 'padding:8px' }, '计算中…'));
      return;
    }
    const views = r.glare;
    const worst = views.reduce((a, b) => (b.ugr > a.ugr ? b : a), views[0]);
    const risky = views.filter((v) => v.band === 'risk' || v.band === 'warn').length;
    this.summaryEl.replaceChildren(
      h('div', { class: 'stat-grid' },
        stat('最高 UGR', fmt(worst?.ugr ?? 0, 1), worst && worst.ugr >= 22 ? 'risk' : worst && worst.ugr >= 19 ? 'warn' : ''),
        stat('关注点', String(risky), risky ? 'warn' : 'ok'),
        stat('观景点', String(views.length)),
      ),
      h('div', { class: 'hint' }, 'UGR<16 无感；16–19 可察觉；19–22 不适；>22 难以忍受。洞内适应亮度只有 1–3 cd/m²，同样的灯具比室外更刺眼。'),
    );
    this.listEl.replaceChildren(
      ...views.map((v, i) =>
        h(
          'div',
          {
            class: 'list-item' + (i === this.selected ? ' selected' : ''),
            style: 'padding:5px 8px',
            onclick: () => {
              this.selected = i;
              this.render();
              const vp = this.ctx.app.scene?.meta.viewpoints[i];
              if (vp) this.ctx.viewer.focusOn(vp.pos);
            },
          },
          h('div', { class: 'row' },
            h('span', { class: 'small', style: 'width:56px;color:var(--fg-2)' }, v.viewpoint),
            h('div', { class: 'bar', style: 'flex:1' },
              h('i', {
                style: `width:${Math.min(100, (v.ugr / 26) * 100)}%;background:${bandColor(v.band)}`,
              }),
            ),
            h('span', { class: 'num small', style: 'width:38px;text-align:right;color:' + bandColor(v.band) }, fmt(v.ugr, 1)),
          ),
        ),
      ),
    );
    this.renderDetail(views[this.selected]);
  }

  private renderDetail(v: GlareViewpoint | undefined): void {
    if (!v) {
      this.detailEl.replaceChildren();
      return;
    }
    const top = v.lamps.slice(0, 8);
    this.detailEl.replaceChildren(
      h('div', { class: 'row', style: 'margin-bottom:8px' },
        h('span', { style: 'font-weight:600' }, v.viewpoint),
        h('span', { class: 'pill ' + bandOf(v.band) }, bandLabel(v.band)),
        h('div', { class: 'spacer' }),
        h('span', { class: 'num muted small' }, `UGR ${fmt(v.ugr, 1)}`),
      ),
      h('dl', { class: 'kv' },
        h('dt', {}, '背景亮度'), h('dd', {}, `${fmt(v.background, 2)} cd/m²`),
        h('dt', {}, '视野内灯具'), h('dd', {}, `${v.lamps.length} 具`),
        h('dt', {}, '未截断 UGR'), h('dd', {}, fmt(v.rawUgr, 1)),
      ),
      h('div', { class: 'sep' }),
      top.length === 0
        ? h('div', { class: 'muted small' }, '视野内没有灯具，无直射眩光。')
        : h('table', { class: 'data' },
            h('thead', {}, h('tr', {},
              h('th', {}, '灯位'), h('th', { class: 'num' }, '偏角'), h('th', { class: 'num' }, '亮度 cd/m²'), h('th', { class: 'num' }, '占比'),
            )),
            h('tbody', {},
              ...top.map((l) => {
                const total = top.reduce((a, b) => a + b.contribution, 0) || 1;
                return h('tr', {
                  class: 'clickable',
                  onclick: () => {
                    this.ctx.app.select(l.lightId);
                    const light = this.ctx.app.lightById(l.lightId);
                    if (light) this.ctx.viewer.focusOn(light.pos);
                  },
                },
                  h('td', {}, l.label),
                  h('td', { class: 'num' }, `${fmt(l.angleDeg, 0)}°`),
                  h('td', { class: 'num' }, fmt(l.luminance, 0)),
                  h('td', { class: 'num' }, `${fmt((l.contribution / total) * 100, 0)}%`),
                );
              }),
            ),
          ),
      h('div', { class: 'hint' },
        '偏角指灯具与视线的夹角；越靠近正前方，Guth 位置指数越小，同样的亮度造成的眩光越强。把灯转 15–20° 或加格栅，往往就能把 UGR 压到 19 以下。'),
    );
  }

  onShow(): void {
    this.ctx.viewer.setRenderMode('lighting');
    if (this.ctx.app.result) this.ctx.viewer.setVertexValues(this.ctx.app.result.lux, 'lux');
    this.render();
  }

  onUpdate(): void {
    this.render();
  }
}

function stat(lab: string, val: string, cls = ''): HTMLElement {
  return h('div', { class: 'stat ' + cls }, h('div', { class: 'lab' }, lab), h('div', { class: 'val' }, val));
}
function bandColor(b: string): string {
  return b === 'risk' ? 'var(--risk)' : b === 'warn' ? 'var(--warn)' : b === 'watch' ? 'var(--watch)' : 'var(--ok)';
}
function bandOf(b: string): string {
  return b === 'risk' ? 'risk' : b === 'warn' ? 'warn' : b === 'watch' ? 'watch' : 'ok';
}
function bandLabel(b: string): string {
  return b === 'risk' ? '难以忍受' : b === 'warn' ? '不适' : b === 'watch' ? '可察觉' : '良好';
}
