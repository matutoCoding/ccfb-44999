import { h, fmt, toast } from '../ui/dom.ts';
import type { Page, PageCtx } from '../main.ts';
import type { InspectionPhoto, InspectionRecord, InspectionFault } from '../core/types.ts';
import { FAULT_LABELS } from './labels.ts';
import { shrinkPhoto } from '../store/db.ts';

/**
 * 巡检记录：把坏灯 / 脏灯 / 长藻的照片挂在具体灯位上，可回看历史。
 */
export class InspectPage implements Page {
  id = 'inspect';
  private container!: HTMLElement;
  private ctx: PageCtx;
  private listEl!: HTMLElement;
  private detailEl!: HTMLElement;
  private selectedLight = '';

  constructor(ctx: PageCtx) {
    this.ctx = ctx;
  }

  mount(): void {
    const { app } = this.ctx;
    this.listEl = h('div', { class: 'panel-body tight scroll', style: 'flex:1' });
    this.detailEl = h('div', { class: 'panel-body scroll', style: 'flex:1' });

    this.container.append(
      h(
        'div',
        { class: 'page-inner', style: 'grid-template-columns:280px 1fr; gap:1px; background:var(--line)' },
        h('div', { style: 'display:flex;flex-direction:column;background:var(--bg-2);min-height:0' },
          h('div', { class: 'panel-head' }, '灯位', h('div', { class: 'spacer' }),
            h('span', { class: 'sub' }, `${app.inspections.length} 条记录`)),
          this.listEl,
        ),
        h('div', { style: 'display:flex;flex-direction:column;background:var(--bg-2);min-height:0' },
          h('div', { class: 'panel-head' }, '巡检详情'),
          this.detailEl,
        ),
      ),
    );
    app.subscribe(() => this.render());
    this.render();
  }

  private render(): void {
    const app = this.ctx.app;
    const lights = app.project.lights;
    const byLight = new Map<string, InspectionRecord[]>();
    for (const r of app.inspections) {
      let arr = byLight.get(r.lightId);
      if (!arr) {
        arr = [];
        byLight.set(r.lightId, arr);
      }
      arr.push(r);
    }
    if (!this.selectedLight && lights.length) this.selectedLight = lights[0].id;

    this.listEl.replaceChildren(
      ...lights.map((l) => {
        const recs = byLight.get(l.id) ?? [];
        const last = recs[recs.length - 1];
        const fault = last?.fault ?? 'none';
        return h(
          'div',
          {
            class: 'list-item' + (l.id === this.selectedLight ? ' selected' : ''),
            style: 'padding:5px 8px',
            onclick: () => {
              this.selectedLight = l.id;
              this.render();
              this.ctx.viewer.focusOn(l.pos);
            },
          },
          h('div', { class: 'row' },
            h('span', { class: 'legend-dot', style: `background:${faultColor(fault)}` }),
            h('span', { style: 'font-weight:600;width:36px' }, l.label),
            h('span', { class: 'small muted', style: 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, app.modelFor(l)?.name ?? ''),
            recs.length ? h('span', { class: 'chip' }, `${recs.length}`) : h('span', { class: 'chip' }, '未巡检'),
          ),
        );
      }),
    );
    this.renderDetail();
  }

  private renderDetail(): void {
    const app = this.ctx.app;
    const light = app.lightById(this.selectedLight);
    if (!light) {
      this.detailEl.replaceChildren(h('div', { class: 'muted' }, '选择一个灯位查看记录'));
      return;
    }
    const recs = app.inspections.filter((r) => r.lightId === light.id).sort((a, b) => a.at - b.at);
    const form = this.buildForm(light.id);
    // childhood gallery
    const gallery = recs.slice().reverse().map((r) => this.renderRecord(r));
    this.detailEl.replaceChildren(
      h('div', { class: 'row', style: 'margin-bottom:10px;gap:10px;flex-wrap:wrap' },
        h('span', { class: 'pill' }, `灯位 ${light.label}`),
        h('span', { class: 'pill' }, app.modelFor(light)?.name ?? '—'),
        h('span', { class: 'pill' }, `${fmt(light.level * 100, 0)}% 调光`),
        h('span', { class: 'pill' }, light.enabled ? '启用' : '停用'),
        h('div', { class: 'spacer' }),
        h('button', {
          class: 'btn small',
          onclick: () => {
            this.ctx.viewer.focusOn(light.pos);
            toast('已在三维视图中定位该灯位', 'info');
          },
        }, '三维定位'),
      ),
      form,
      h('div', { class: 'sep' }),
      h('div', { style: 'font-weight:600;font-size:12.5px;margin-bottom:8px' }, `历史记录 (${recs.length})`),
      ...(recs.length === 0 ? [h('div', { class: 'muted small' }, '该灯位还没有巡检记录。')] : []),
      ...gallery,
    );
  }

  private buildForm(lightId: string): HTMLElement {
    const app = this.ctx.app;
    const light = app.lightById(lightId)!;
    const faultSel = h('select', {},
      ...Object.entries(FAULT_LABELS).map(([v, lab]) => h('option', { value: v, selected: v === 'none' }, lab)),
    );
    const inspector = h('input', { type: 'text', placeholder: '巡检员', value: '张工' });
    const note = h('textarea', { rows: 2, placeholder: '备注：如「光斑偏移到石幔下沿」「灯罩内积水」' });
    const lux = h('input', { type: 'number', placeholder: '实测照度 lx（选填）', step: 1, min: 0 });
    const photos: InspectionPhoto[] = [];
    const photoRow = h('div', { class: 'row wrap', style: 'gap:6px;margin-top:6px' });
    const fileInput = h('input', { type: 'file', accept: 'image/*', multiple: true, style: 'display:none' });
    fileInput.addEventListener('change', async () => {
      for (const f of Array.from(fileInput.files ?? [])) {
        try {
          const dataUrl = await shrinkPhoto(f);
          photos.push({ id: 'p' + Math.random().toString(36).slice(2, 7), name: f.name, dataUrl, takenAt: Date.now(), note: '' });
        } catch {
          toast(`照片处理失败：${f.name}`, 'warn');
        }
      }
      fileInput.value = '';
      renderThumbs();
    });
    const renderThumbs = () => {
      photoRow.replaceChildren(
        ...photos.map((p, i) =>
          h('div', { style: 'position:relative' },
            h('img', { src: p.dataUrl, style: 'width:64px;height:64px;object-fit:cover;border-radius:5px;border:1px solid var(--line-2)' }),
            h('button', {
              class: 'btn small ghost danger',
              style: 'position:absolute;top:-6px;right:-6px;padding:0 5px;line-height:16px',
              onclick: () => {
                photos.splice(i, 1);
                renderThumbs();
              },
            }, '×'),
          ),
        ),
        h('button', {
          class: 'btn small',
          style: 'height:64px;width:64px',
          onclick: () => fileInput.click(),
        }, '+ 照片'),
      );
    };
    renderThumbs();

    const submit = h('button', { class: 'btn primary small' }, '保存巡检记录');
    submit.addEventListener('click', () => {
      const rec: InspectionRecord = {
        id: 'ins-' + Date.now().toString(36),
        lightId,
        at: Date.now(),
        inspector: inspector.value.trim() || '未署名',
        fault: faultSel.value as InspectionFault,
        note: note.value.trim(),
        measuredLux: lux.value ? Number(lux.value) : undefined,
        photos: photos.slice(),
      };
      app.project.inspections.push(rec);
      // Fault knock-on: a dead lamp is switched off, a dirty lamp loses output.
      if (rec.fault === 'dead') app.updateLight(lightId, { enabled: false });
      if (rec.fault === 'dirty') app.updateLight(lightId, { level: Math.max(0.2, light.level * 0.7) });
      app.markDirty({ save: true });
      toast('巡检记录已保存，并联动物理状态', 'ok');
      this.render();
    });

    return h('div', { style: 'background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px' },
      h('div', { class: 'field-row' },
        h('div', { class: 'field' }, h('label', {}, '状态'), faultSel),
        h('div', { class: 'field' }, h('label', {}, '巡检员'), inspector),
      ),
      h('div', { class: 'field' }, h('label', {}, '实测照度'), lux),
      h('div', { class: 'field' }, h('label', {}, '备注'), note),
      h('div', { class: 'row' },
        h('span', { class: 'small muted' }, '照片'),
        photoRow,
      ),
      fileInput,
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('div', { class: 'spacer' }),
        submit,
      ),
      h('div', { class: 'hint' }, '照片会实时压到 900px、JPEG 72%，原图不会写进数据库，避免 IndexedDB 被撑爆。'),
    );
  }

  private renderRecord(r: InspectionRecord): HTMLElement {
    return h('div', { style: 'border:1px solid var(--line);border-radius:8px;padding:9px;margin-bottom:8px;background:var(--bg)' },
      h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
        h('span', { class: 'pill ' + (r.fault === 'none' ? 'ok' : r.fault === 'dead' || r.fault === 'algae' ? 'risk' : 'warn') }, FAULT_LABELS[r.fault] ?? r.fault),
        h('span', { class: 'small muted' }, new Date(r.at).toLocaleString('zh-CN')),
        h('span', { class: 'small muted' }, r.inspector),
        r.measuredLux !== undefined ? h('span', { class: 'small muted mono' }, `${fmt(r.measuredLux, 0)} lx`) : null,
      ),
      r.note ? h('div', { class: 'small', style: 'margin-top:5px;color:var(--fg-2)' }, r.note) : null,
      r.photos.length
        ? h('div', { class: 'row wrap', style: 'gap:6px;margin-top:7px' },
            ...r.photos.map((p) =>
              h('img', {
                src: p.dataUrl,
                title: p.name,
                style: 'width:84px;height:84px;object-fit:cover;border-radius:5px;border:1px solid var(--line-2);cursor:zoom-in',
                onclick: () => window.open(p.dataUrl, '_blank'),
              }),
            ),
          )
        : null,
    );
  }

  onShow(): void {
    this.render();
  }

  onUpdate(): void {
    this.render();
  }
}

function faultColor(f: InspectionFault): string {
  return f === 'dead' || f === 'algae' ? 'var(--risk)' : f === 'dirty' || f === 'aim' || f === 'cable' ? 'var(--warn)' : 'var(--ok)';
}
