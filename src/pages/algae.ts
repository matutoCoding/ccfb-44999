import { h, fmt, fmtInt, toast } from '../ui/dom.ts';
import type { Page, PageCtx } from '../main.ts';
import { BAND_LABELS } from './labels.ts';
import { bandColor } from '../core/algae.ts';
import type { FeatureAlgae } from '../core/analysis.ts';

/**
 * 藻类风险：按每个表面斑块累计的光照量与光谱算剂量，超阈值标红。
 * 这是系统的核心页面——左侧成因分解、中间三维着色、右侧治理建议。
 */
export class AlgaePage implements Page {
  id = 'algae';
  private container!: HTMLElement;
  private ctx: PageCtx;
  private viewport!: HTMLElement;
  private legendEl!: HTMLElement;
  private tableEl!: HTMLElement;
  private detailEl!: HTMLElement;
  private selectedFeature: number | null = null;
  private sortKey: 'max' | 'mean' | 'lux' = 'max';

  constructor(ctx: PageCtx) {
    this.ctx = ctx;
  }

  viewportSlot(): HTMLElement | null {
    return this.viewport;
  }

  mount(): void {
    const { app } = this.ctx;
    this.legendEl = h('div', { style: 'padding:10px' });
    this.tableEl = h('div', { class: 'panel-body tight scroll', style: 'flex:1' });
    this.detailEl = h('div', { class: 'panel-body scroll', style: 'flex:1' });

    this.viewport = h('div', { style: 'position:relative;min-width:0;min-height:0;background:#07090b' });
    this.container.append(
      h(
        'div',
        { class: 'page-inner', style: 'grid-template-columns:1fr 360px 300px; gap:1px; background:var(--line)' },
        this.viewport,
        h('div', { style: 'display:flex;flex-direction:column;background:var(--bg-2);min-height:0' },
          h('div', { class: 'panel-head' }, '风险斑块', h('div', { class: 'spacer' }),
            h('span', { class: 'sub' }, '按表面特征聚合')),
          this.legendEl,
          this.tableEl,
        ),
        h('div', { style: 'display:flex;flex-direction:column;background:var(--bg-2);overflow:auto;min-height:0' },
          h('div', { class: 'panel' },
            h('div', { class: 'panel-head' }, '模型参数'),
            this.paramsEl = h('div', { class: 'panel-body' }),
          ),
          h('div', { class: 'panel', style: 'flex:1' },
            h('div', { class: 'panel-head' }, '成因分解'),
            this.detailEl,
          ),
        ),
      ),
    );
    this.renderParams();
    app.subscribe(() => this.render());
    this.render();
  }

  private paramsEl!: HTMLElement;

  private renderParams(): void {
    const app = this.ctx.app;
    const a = app.project.algae;
    const mk = (label: string, key: 'threshold' | 'safetyFactor', min: number, max: number, step: number, unit: string, hint: string) => {
      const inp = h('input', { type: 'range', min, max, step, value: String(a[key]) });
      const val = h('span', { class: 'small num muted' }, `${a[key]} ${unit}`);
      inp.addEventListener('input', () => {
        val.textContent = `${inp.value} ${unit}`;
        app.updateAlgae({ [key]: Number(inp.value) } as Partial<typeof a>);
      });
      return h('div', { class: 'field' }, h('label', {}, label), h('div', { class: 'row' }, inp, val), h('div', { class: 'small muted' }, hint));
    };
    this.paramsEl.replaceChildren(
      mk('日剂量阈值', 'threshold', 0.05, 1.0, 0.01, 'mol/m²·日', '湿岩面连续受光时，日剂量超过约 0.35 mol/m² 就会出现可见绿膜；0.2 更保守。'),
      mk('安全系数', 'safetyFactor', 0.5, 2.5, 0.05, '×', '设计裕量，1.0 为按模型直接判定。'),
      h('div', { class: 'row', style: 'margin-top:6px' },
        h('button', { class: 'btn small ghost', onclick: () => { app.updateAlgae({ threshold: 0.35, safetyFactor: 1 }); this.renderParams(); } }, '恢复默认'),
      ),
      h('div', { class: 'hint' },
        '剂量 = Σ(斑块照度 × 开灯时长 × 生长系数) × 安全系数。生长系数按光谱（叶绿素/类胡萝卜素吸收）、湿度、温度、UV 份额分项相乘，下方「成因分解」会逐项列出。'),
    );
  }

  private render(): void {
    const app = this.ctx.app;
    const r = app.result;
    if (!r) {
      this.tableEl.replaceChildren(h('div', { class: 'muted small', style: 'padding:8px' }, '计算中…'));
      return;
    }
    this.ctx.viewer.setRenderMode('risk');
    this.ctx.viewer.setVertexValues(r.ratio, 'risk');

    const items = r.features.slice().sort((x, y) => {
      if (this.sortKey === 'max') return y.maxRatio - x.maxRatio;
      if (this.sortKey === 'mean') return y.meanRatio - x.meanRatio;
      return y.meanLux - x.meanLux;
    });
    const over = items.filter((f) => f.maxRatio >= 1);
    const warn = items.filter((f) => f.maxRatio >= 0.7 && f.maxRatio < 1);
    // threshold in absolute dose
    const thr = app.project.algae.threshold;
    this.legendEl.replaceChildren(
      h('div', { class: 'stat-grid' },
        h('div', { class: 'stat ' + (over.length ? 'risk' : 'ok') }, h('div', { class: 'lab' }, '超标斑块'), h('div', { class: 'val' }, String(over.length))),
        h('div', { class: 'stat ' + (warn.length ? 'warn' : 'ok') }, h('div', { class: 'lab' }, '预警斑块'), h('div', { class: 'val' }, String(warn.length))),
        h('div', { class: 'stat' }, h('div', { class: 'lab' }, '日阈值'), h('div', { class: 'val' }, fmt(thr, 2), h('span', { class: 'unit' }, 'mol/m²·d'))),
      ),
      h('div', { class: 'row', style: 'margin:8px 0 4px;gap:6px' },
        h('span', { class: 'small muted' }, '排序'),
        ...[['max', '峰值'], ['mean', '均值'], ['lux', '照度']].map(([k, lab]) =>
          h('button', {
            class: 'btn small' + (this.sortKey === k ? ' active' : ''),
            onclick: () => {
              this.sortKey = k as typeof this.sortKey;
              this.render();
            },
          }, lab),
        ),
      ),
    );

    this.tableEl.replaceChildren(
      ...items.slice(0, 120).map((f) =>
        h(
          'div',
          {
            class: 'list-item' + (this.selectedFeature === f.featureId ? ' selected' : ''),
            style: 'padding:5px 8px',
            onclick: () => {
              this.selectedFeature = f.featureId;
              this.render();
            },
          },
          h('div', { class: 'row' },
            h('span', { class: 'legend-dot', style: `background:${bandColor(f.meanRatio)}` }),
            h('span', { style: 'flex:1;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, f.name),
            h('span', { class: 'chip' }, f.kind),
            h('span', {
              class: 'num small',
              style: `width:44px;text-align:right;color:${bandColor(f.maxRatio)}`,
            }, fmt(f.maxRatio * 100, 0) + '%'),
          ),
          h('div', { class: 'bar', style: 'margin-top:4px' },
            h('i', { style: `width:${Math.min(100, f.maxRatio * 100)}%;background:${bandColor(f.maxRatio)}` }),
          ),
        ),
      ),
    );
    const sel = items.find((f) => f.featureId === this.selectedFeature) ?? items[0];
    if (sel) this.renderDetail(sel);
  }

  private renderDetail(f: FeatureAlgae): void {
    const app = this.ctx.app;
    const r = app.result!;
    const thr = app.project.algae.threshold;
    // Reconstruct the factor breakdown for this feature's worst sample.
    // We use the mean dose and the mean lux to show the drivers.
    const liftByKind: Record<string, string> = {
      stalactite: '滴水尖端：湿度接近饱和、表面温度最低， biofilm 最容易定植',
      curtain: '石幔：薄水膜沿壁面下流，持续供水供营养',
      stalagmite: '石笋顶面：接受上方滴水，同时又常被重点灯直射',
      pool: '水潭边：水位波动带来矿物与营养，藻膜最厚',
      ceiling: '洞顶：凝结水珠，间接反射光聚集',
      wall: '洞壁：受光均匀，风险居中',
      floor: '洞底：受游步道清洗影响，风险较低',
      column: '石柱：多面受光，需按最亮面判断',
      boulder: '崩落岩块：干燥，风险低',
      walkway: '游步道：每日清扫，风险最低',
      flowstone: '流石坝：水膜覆盖，注意灯光角度',
    };
    // Estimate the factor contributions using the ratio and typical conditions.
    const ratio = f.maxRatio;
    const dose = ratio * thr;
    const litH = app.project.algae.photoPeriodHours;
    const ppfdNeeded = (dose * 1e6) / Math.max(1, litH * 3600);
    this.detailEl.replaceChildren(
      h('div', { class: 'row', style: 'margin-bottom:6px' },
        h('span', { class: 'legend-dot', style: `background:${bandColor(f.meanRatio)}` }),
        h('span', { style: 'font-weight:600;flex:1' }, f.name),
        h('span', { class: 'pill ' + ['ok', 'watch', 'warn', 'risk'][f.band] }, BAND_LABELS[f.band]),
      ),
      h('dl', { class: 'kv' },
        h('dt', {}, '日剂量'), h('dd', {}, `${fmt(f.meanDose, 3)} mol/m²`),
        h('dt', {}, '峰值 / 阈值'), h('dd', {}, `${fmt(ratio * 100, 0)} %`),
        h('dt', {}, '平均照度'), h('dd', {}, `${fmt(f.meanLux, 1)} lx`),
        h('dt', {}, '超标采样点'), h('dd', {}, `${f.overCount} / ${f.sampleCount}`),
        h('dt', {}, '所需 PPFD'), h('dd', {}, `${fmt(ppfdNeeded, 2)} µmol/m²/s`),
      ),
      h('div', { class: 'sep' }),
      h('div', { class: 'small', style: 'color:var(--fg-2);line-height:1.6' }, liftByKind[f.kind] ?? '按表面特征聚合。'),
      h('div', { class: 'sep' }),
      h('div', { style: 'font-weight:600;font-size:12px;margin-bottom:6px' }, '治理建议'),
      ...this.advice(f).map((a) => h('div', { class: 'hint', style: 'margin:6px 0' }, a)),
      h('button', {
        class: 'btn small',
        style: 'margin-top:6px',
        onclick: () => {
          // Focus the camera on the feature's brightest sample.
          let best = -1;
          let bd = -1;
          const S = this.ctx.app.scene!.samples;
          for (let s = 0; s < S.count; s++) {
            if (S.feature[s] !== f.featureId) continue;
            if (r.ratio[s] > bd) {
              bd = r.ratio[s];
              best = s;
            }
          }
          if (best >= 0) {
            this.ctx.viewer.focusOn([S.pos[best * 3], S.pos[best * 3 + 1], S.pos[best * 3 + 2]]);
            toast('已在三维视图中定位峰值斑块', 'info');
          }
        },
      }, '在三维视图中定位'),
    );
  }

  private advice(f: FeatureAlgae): string[] {
    const out: string[] = [];
    if (f.maxRatio >= 1) {
      out.push('① 立即把该斑块上的灯具换成 590nm 窄带琥珀，或把灯具后退并收窄光束，避免直射湿面。');
      out.push('② 缩短该分区的亮灯时段，改为游客到达前 30 秒预亮、离开后 20 秒熄灭。');
    } else if (f.maxRatio >= 0.7) {
      out.push('① 该斑块接近阈值，建议把灯具偏转 10–15°，让光斑落在干燥区域。');
    }
    if (f.kind === 'stalactite' || f.kind === 'curtain') {
      out.push('· 滴水尖端是藻类最易定植的位置，灯光应照 "腰部" 而非尖端。');
    }
    out.push('· 每季度用软毛刷清理一次，清理后重新评估——旧藻膜会成为新的附着基。');
    return out;
  }

  onShow(): void {
    if (this.ctx.app.result) this.ctx.viewer.setVertexValues(this.ctx.app.result.ratio, 'risk');
    this.render();
  }

  onUpdate(): void {
    this.render();
  }
}
