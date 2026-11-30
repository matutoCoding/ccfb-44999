import { h, fmt, toast } from '../ui/dom.ts';
import type { Page, PageCtx } from '../main.ts';
import type { LuminaireModel } from '../core/types.ts';
import { parseIes } from '../ies/parseIes.ts';
import { distributionFor } from '../core/photometry.ts';
import { spectrumForType, chromaticity, xyToSrgb, ppfPerKlumen, spectrumLabel, BIN_WAVELENGTHS } from '../core/spectral.ts';
import { photoAbsorptionWeight } from '../core/algae.ts';
import { downloadJson } from '../store/db.ts';

/** 灯具库：录入光束角 / 色温 / 光谱 / 功率，导入 IES，看配光与 SPD。 */
export class LibraryPage implements Page {
  id = 'library';
  private container!: HTMLElement;
  private ctx: PageCtx;
  private listEl!: HTMLElement;
  private detailEl!: HTMLElement;
  private selected = '';

  constructor(ctx: PageCtx) {
    this.ctx = ctx;
  }

  mount(): void {
    this.listEl = h('div', { class: 'panel-body scroll' });
    this.detailEl = h('div', { class: 'panel-body scroll' });
    const importBtn = h('button', { class: 'btn small primary' }, '导入 IES');
    const fileInput = h('input', { type: 'file', accept: '.ies,.IES,text/plain', multiple: true, style: 'display:none' });
    fileInput.addEventListener('change', async () => {
      const files = Array.from(fileInput.files ?? []);
      for (const f of files) {
        try {
          const text = await f.text();
          const p = parseIes(text, f.name);
          const model: LuminaireModel = {
            id: 'mdl-' + Math.random().toString(36).slice(2, 8),
            name: p.name.slice(0, 40),
            manufacturer: 'IES 导入',
            beamAngle: Math.round(p.beamAngle * 10) / 10,
            fieldAngle: Math.round(p.fieldAngle * 10) / 10,
            cct: 3000,
            lumens: 2000,
            watts: 20,
            duv: 0,
            spectralType: 'warm-white',
            ies: { text, name: f.name },
            notes: `IES 导入 · 峰值 ${p.maxCandela.toFixed(3)} cd/lm${p.warnings.length ? ' · ' + p.warnings.join('；') : ''}`,
          };
          this.ctx.app.project.models.push(model);
          this.selected = model.id;
          toast(`已导入 ${f.name}（光束角 ${model.beamAngle}°）`, 'ok');
        } catch (e) {
          toast(`导入失败 ${f.name}: ${(e as Error).message}`, 'warn');
        }
      }
      fileInput.value = '';
      this.render();
      this.ctx.app.markDirty({ save: true });
    });
    importBtn.addEventListener('click', () => fileInput.click());

    const exportBtn = h('button', { class: 'btn small ghost' }, '导出灯具库');
    exportBtn.addEventListener('click', () => {
      downloadJson(this.ctx.app.project.models, '灯具库.json');
    });

    this.container.append(
      h(
        'div',
        { class: 'page-inner', style: 'grid-template-columns: 330px 1fr; gap:1px; background:var(--line)' },
        h(
          'div',
          { style: 'display:flex;flex-direction:column;background:var(--bg-2);min-height:0' },
          h('div', { class: 'panel-head' }, '灯具库', h('span', { class: 'sub' }, '点击查看详情'), h('div', { class: 'spacer' }), importBtn, exportBtn, fileInput),
          this.listEl,
        ),
        this.detailEl,
      ),
    );
    this.render();
    this.ctx.app.subscribe(() => this.render());
  }

  private render(): void {
    const models = this.ctx.app.project.models;
    const lights = this.ctx.app.project.lights;
    if (!this.selected && models.length) this.selected = models[0].id;
    this.listEl.replaceChildren(
      ...models.map((m) => {
        const count = lights.filter((l) => l.modelId === m.id).length;
        const spd = spectrumForType(m.spectralType, m.cct, m.duv);
        const ch = chromaticity(spd);
        const c = xyToSrgb(ch.x, ch.y);
        return h(
          'div',
          {
            class: 'list-item' + (m.id === this.selected ? ' selected' : ''),
            onclick: () => {
              this.selected = m.id;
              this.render();
            },
          },
          h(
            'div',
            { class: 'row' },
            h('span', { class: 'legend-dot', style: `background:${rgbCss(c)};box-shadow:0 0 10px ${rgbCss(c, 0.55)}` }),
            h('span', { style: 'font-weight:600;flex:1' }, m.name),
            h('span', { class: 'chip' }, `${count} 具`),
          ),
          h(
            'div',
            { class: 'row small muted', style: 'margin-top:3px;gap:10px' },
            h('span', {}, `${fmt(m.beamAngle, 0)}° 光束`),
            h('span', {}, `${fmt(m.lumens, 0)} lm`),
            h('span', {}, `${fmt(m.watts, 0)} W`),
            h('span', {}, m.ies ? 'IES' : spectrumLabel(m.spectralType, m.cct)),
          ),
        );
      }),
    );
    this.renderDetail();
  }

  private renderDetail(): void {
    const app = this.ctx.app;
    const m = app.project.models.find((x) => x.id === this.selected);
    if (!m) {
      this.detailEl.replaceChildren(h('div', { class: 'muted' }, '暂无灯具'));
      return;
    }
    const dist = distributionFor(m);
    const spd = spectrumForType(m.spectralType, m.cct, m.duv);
    const ch = chromaticity(spd);
    const sag = xyToSrgb(ch.x, ch.y);
    const eff = m.lumens / Math.max(0.1, m.watts);
    const peakCd = m.lumens * dist.cdPerLumen;
    const ppf = ppfPerKlumen(spd);
    const photo = photoAbsorptionWeight(spd);
    const usedBy = app.project.lights.filter((l) => l.modelId === m.id);

    const field = (label: string, input: HTMLElement, hint?: string) =>
      h('div', { class: 'field' }, h('label', {}, label), input, hint ? h('div', { class: 'small muted' }, hint) : null);

    const numInput = (key: keyof LuminaireModel, step = 1, min = 0, max = 1e6) => {
      const inp = h('input', { type: 'number', value: String(m[key]), step, min, max });
      inp.addEventListener('change', () => {
        const v = Number(inp.value);
        if (!Number.isFinite(v)) return;
        app.updateModel(m.id, { [key]: v } as Partial<LuminaireModel>);
        this.renderDetail();
      });
      return inp;
    };

    const nameInput = h('input', { type: 'text', value: m.name });
    nameInput.addEventListener('change', () => {
      app.updateModel(m.id, { name: nameInput.value.trim() || m.name });
      this.render();
    });
    const mfrInput = h('input', { type: 'text', value: m.manufacturer });
    mfrInput.addEventListener('change', () => app.updateModel(m.id, { manufacturer: mfrInput.value }));

    const typeSel = h(
      'select',
      {},
      ...[
        ['warm-white', '暖白 (2000–3600K)'],
        ['neutral-white', '自然白 (3300–5300K)'],
        ['cool-white', '冷白 (5000–10000K)'],
        ['amber', '琥珀窄带 590nm'],
        ['gobo-teal', '青蓝窄带 500nm'],
        ['uv-trap', '诱藻紫 455nm'],
      ].map(([v, lab]) => h('option', { value: v, selected: m.spectralType === v }, lab)),
    );
    typeSel.addEventListener('change', () => {
      app.updateModel(m.id, { spectralType: typeSel.value as LuminaireModel['spectralType'] });
      this.render();
    });

    const notes = h('textarea', { rows: 2 }, m.notes ?? '');
    notes.addEventListener('change', () => app.updateModel(m.id, { notes: notes.value }));

    // SPD chart
    const spdSvg = this.spdChart(spd, sag);
    // Polar photometry chart
    const polar = this.polarChart(dist);

    const deleteBtn = h('button', { class: 'btn small danger' }, '删除灯具型号');
    deleteBtn.addEventListener('click', () => {
      if (usedBy.length) {
        toast(`该型号仍被 ${usedBy.length} 具灯使用，先改绑再删除`, 'warn');
        return;
      }
      app.project.models = app.project.models.filter((x) => x.id !== m.id);
      this.selected = '';
      app.markDirty({ save: true });
      this.render();
    });

    this.detailEl.replaceChildren(
      h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start' },
        h('div', {},
          h('div', { class: 'panel', style: 'margin-bottom:12px' },
            h('div', { class: 'panel-head' }, '基本参数'),
            h('div', { class: 'panel-body' },
              field('名称', nameInput),
              field('厂商', mfrInput),
              h('div', { class: 'field-row' },
                field('光束角 (50% 峰值)', numInput('beamAngle', 1, 2, 180), `${fmt(m.beamAngle, 0)}°`),
                field('视场角 (10% 峰值)', numInput('fieldAngle', 1, 2, 180)),
              ),
              h('div', { class: 'field-row' },
                field('额定光通量 lm', numInput('lumens', 50, 1, 200000)),
                field('功率 W', numInput('watts', 1, 0.1, 5000)),
              ),
              h('div', { class: 'field-row' },
                field('色温 K', numInput('cct', 100, 1500, 12000)),
                field('Duv 偏移', numInput('duv', 0.001, -0.02, 0.02), '正=偏绿，负=偏品红'),
              ),
              field('光谱类型', typeSel),
              field('备注', notes),
              h('div', { class: 'row' }, h('div', { class: 'spacer' }), deleteBtn),
            ),
          ),
          h('div', { class: 'panel' },
            h('div', { class: 'panel-head' }, '光色与藻类友好度'),
            h('div', { class: 'panel-body' },
              h('div', { class: 'row', style: 'gap:10px;margin-bottom:10px' },
                h('div', { style: `width:44px;height:44px;border-radius:9px;background:${rgbCss(sag)};box-shadow:0 0 22px ${rgbCss(sag, 0.6)}` }),
                h('div', {},
                  h('div', { style: 'font-weight:600' }, spectrumLabel(m.spectralType, m.cct)),
                  h('div', { class: 'small muted mono' }, `CIE x=${ch.x.toFixed(3)} y=${ch.y.toFixed(3)}`),
                ),
              ),
              h('dl', { class: 'kv' },
                dt('光效'), dd(`${fmt(eff, 0)} lm/W`),
                dt('峰值光强'), dd(`${fmt(peakCd, 0)} cd`),
                dt('PAR 光子通量'), dd(`${fmt(ppf, 1)} µmol/s/klm`),
                dt('叶绿素吸收权重'), dd(h('span', { class: photo > 0.8 ? 'danger-text' : photo > 0.5 ? 'warn-text' : 'ok-text' }, fmt(photo, 3))),
                dt('应用灯具'), dd(`${usedBy.length} 具`),
              ),
              h('div', { class: 'hint' },
                m.spectralType === 'amber'
                  ? '窄带 590nm 落在叶绿素吸收谷，同样照度下藻类风险最低——但显色性差，只适合做氛围底光。'
                  : m.spectralType === 'uv-trap'
                    ? '455nm 被叶绿素强吸收，是"最不友好"的对照组；但窄带 UV 端会抑制表面生物膜，模型里按 UV 份额折算。'
                    : '白色光源按黑体谱计算：色温越低，660–700nm 占比越高，叶绿素吸收越强。改造时优先把湿区换成窄带琥珀。'),
            ),
          ),
        ),
        h('div', {},
          h('div', { class: 'panel', style: 'margin-bottom:12px' },
            h('div', { class: 'panel-head' }, '光谱功率分布', h('span', { class: 'sub' }, '380–780 nm / 21 波段')),
            h('div', { class: 'panel-body' }, spdSvg),
          ),
          h('div', { class: 'panel' },
            h('div', { class: 'panel-head' }, '配光曲线', h('span', { class: 'sub' }, m.ies ? '来自 IES 文件' : '高斯光斑模型')),
            h('div', { class: 'panel-body' }, polar),
          ),
        ),
      ),
    );
  }

  private spdChart(spd: Float32Array, sag: [number, number, number]): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const W = 420;
    const H = 150;
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.style.width = '100%';
    // spectrum strip
    for (let i = 0; i < spd.length; i++) {
      const nm = BIN_WAVELENGTHS[i];
      const c = wavelengthColor(nm);
      const bar = document.createElementNS(ns, 'rect');
      const bw = W / spd.length;
      bar.setAttribute('x', String(i * bw));
      bar.setAttribute('y', String(H - 12));
      bar.setAttribute('width', String(bw));
      bar.setAttribute('height', '10');
      bar.setAttribute('fill', c);
      bar.setAttribute('opacity', '0.9');
      svg.append(bar);
    }
    const max = Math.max(...spd);
    const pts = Array.from(spd).map((v, i) => {
      const x = (i + 0.5) * (W / spd.length);
      const y = H - 18 - (v / max) * (H - 30);
      return [x, y] as const;
    });
    const line = document.createElementNS(ns, 'path');
    line.setAttribute('d', pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' '));
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', rgbCss(sag));
    line.setAttribute('stroke-width', '2');
    svg.append(line);
    const area = document.createElementNS(ns, 'path');
    area.setAttribute('d', pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ') + ` L${W},${H - 18} L0,${H - 18} Z`);
    area.setAttribute('fill', rgbCss(sag, 0.18));
    svg.append(area);
    // chlorophyll absorption overlay
    const chl = [0.02, 0.05, 0.18, 0.85, 0.86, 0.32, 0.19, 0.3, 0.62, 1.0, 0.55, 0.24, 0.22, 0.44, 0.9, 0.86, 0.45, 0.2, 0.1, 0.05, 0.02];
    const cp = document.createElementNS(ns, 'path');
    cp.setAttribute('d',
      chl.map((v, i) => {
        const x = (i + 0.5) * (W / chl.length);
        const y = H - 18 - v * (H - 30);
        return `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
      }).join(' '),
    );
    cp.setAttribute('fill', 'none');
    cp.setAttribute('stroke', '#47c88a');
    cp.setAttribute('stroke-width', '1');
    cp.setAttribute('stroke-dasharray', '3 3');
    cp.setAttribute('opacity', '0.75');
    svg.append(cp);
    const legend = document.createElementNS(ns, 'text');
    legend.setAttribute('x', '6');
    legend.setAttribute('y', '13');
    legend.setAttribute('fill', '#a9b6c3');
    legend.setAttribute('font-size', '10');
    legend.textContent = '— 灯具 SPD　┄ 叶绿素吸收';
    svg.append(legend);
    return svg;
  }

  private polarChart(dist: { at(t: number): number; halfAngle: number }): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const S = 220;
    const C = S / 2;
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${S} ${S}`);
    svg.style.cssText = 'width:100%;max-width:260px;margin:0 auto;display:block';
    for (const r of [0.25, 0.5, 0.75, 1]) {
      const c = document.createElementNS(ns, 'circle');
      c.setAttribute('cx', String(C));
      c.setAttribute('cy', String(C));
      c.setAttribute('r', String((C - 12) * r));
      c.setAttribute('fill', 'none');
      c.setAttribute('stroke', '#232c36');
      svg.append(c);
    }
    const pts: string[] = [];
    for (let a = -90; a <= 90; a += 3) {
      const t = (Math.abs(a) * Math.PI) / 180;
      const v = Math.max(0, dist.at(t));
      const r = v * (C - 12);
      const rad = (a * Math.PI) / 180;
      const x = C + Math.sin(rad) * r;
      const y = C - Math.cos(rad) * r;
      pts.push(`${a === -90 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
    }
    // close the lower half symmetrically
    const path = document.createElementNS(ns, 'path');
    const lower = pts.slice(0, -1).reverse().map((p) => p.replace(/^[ML]/, 'L'));
    path.setAttribute('d', pts.join(' ') + ' ' + lower.join(' ') + ' Z');
    path.setAttribute('fill', 'rgba(240,180,41,0.12)');
    path.setAttribute('stroke', '#f0b429');
    path.setAttribute('stroke-width', '1.6');
    svg.append(path);
    const beam = document.createElementNS(ns, 'line');
    const halfDeg = (dist.halfAngle * 180) / Math.PI;
    for (const sign of [-1, 1]) {
      const l = document.createElementNS(ns, 'line');
      const rad = (sign * halfDeg * Math.PI) / 180;
      l.setAttribute('x1', String(C));
      l.setAttribute('y1', String(C));
      l.setAttribute('x2', String(C + Math.sin(rad) * (C - 12)));
      l.setAttribute('y2', String(C - Math.cos(rad) * (C - 12)));
      l.setAttribute('stroke', '#7fb3e8');
      l.setAttribute('stroke-dasharray', '3 3');
      l.setAttribute('stroke-width', '1');
      svg.append(l);
    }
    void beam;
    const lab = document.createElementNS(ns, 'text');
    lab.setAttribute('x', '6');
    lab.setAttribute('y', '14');
    lab.setAttribute('fill', '#6f8090');
    lab.setAttribute('font-size', '10');
    lab.textContent = `半峰角 ${halfDeg.toFixed(1)}°`;
    svg.append(lab);
    return svg;
  }
}

function dt(k: string): HTMLElement {
  return h('dt', {}, k);
}
function dd(v: Node | string): HTMLElement {
  return h('dd', {}, v as Node);
}

export function rgbCss(c: [number, number, number], a = 1): string {
  return `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${a})`;
}

/** Approximate visible-spectrum colour for chart strips. */
export function wavelengthColor(nm: number): string {
  let r = 0;
  let g = 0;
  let b = 0;
  if (nm >= 380 && nm < 440) {
    r = -(nm - 440) / 60;
    b = 1;
  } else if (nm < 490) {
    g = (nm - 440) / 50;
    b = 1;
  } else if (nm < 510) {
    g = 1;
    b = -(nm - 510) / 20;
  } else if (nm < 580) {
    r = (nm - 510) / 70;
    g = 1;
  } else if (nm < 645) {
    r = 1;
    g = -(nm - 645) / 65;
  } else if (nm <= 780) {
    r = 1;
  }
  let f = 1;
  if (nm > 700) f = 0.3 + (0.7 * (780 - nm)) / 80;
  if (nm < 420) f = 0.3 + (0.7 * (nm - 380)) / 40;
  const to = (v: number) => Math.round(Math.max(0, Math.min(1, v * f)) * 255);
  return `rgb(${to(r)},${to(g)},${to(b)})`;
}
