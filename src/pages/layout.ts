import { h, fmt, toast } from '../ui/dom.ts';
import type { Page, PageCtx } from '../main.ts';
import type { LightInstance, CableRun, MountType } from '../core/types.ts';
import { MOUNT_LABELS } from './labels.ts';
import { peakIntensity } from '../core/photometry.ts';

/**
 * 布灯设计：在 3D 视口里拖动/新增灯具，改安装方式与瞄准方向，画线槽走向。
 */
export class LayoutPage implements Page {
  id = 'layout';
  private container!: HTMLElement;
  private ctx: PageCtx;
  private viewport!: HTMLElement;
  private listEl!: HTMLElement;
  private propEl!: HTMLElement;
  private mode: 'select' | 'add' | 'aim' | 'run' = 'select';
  private runPoints: [number, number, number][] = [];
  private runDraftVisible = false;

  constructor(ctx: PageCtx) {
    this.ctx = ctx;
  }

  viewportSlot(): HTMLElement | null {
    return this.viewport;
  }

  mount(): void {
    const { app, viewer } = this.ctx;
    this.listEl = h('div', { class: 'panel-body tight scroll', style: 'flex:1' });
    this.propEl = h('div', { class: 'panel-body scroll', style: 'flex:1' });

    const btn = (label: string, mode: typeof this.mode) =>
      h('button', {
        class: 'btn small' + (this.mode === mode ? ' active' : ''),
        onclick: () => {
          this.mode = mode;
          this.runPoints = [];
          this.updateModeButtons();
          toast(mode === 'add' ? '点击洞壁放置灯具' : mode === 'aim' ? '选中灯具后点击目标点重瞄' : mode === 'run' ? '依次点击洞穴表面绘制线槽，双击结束' : '选择模式', 'info');
        },
      }, label);

    this.modeRow = h('div', { class: 'row wrap', style: 'padding:8px 10px;border-bottom:1px solid var(--line)' },
      btn('选择', 'select'), btn('加灯', 'add'), btn('重瞄', 'aim'), btn('画线槽', 'run'));

    this.countEl = h('span', { class: 'sub' }, `${app.project.lights.length} 具`);
    const left = h('div', { class: 'panel', style: 'min-height:0' },
      h('div', { class: 'panel-head' }, '灯具列表', h('div', { class: 'spacer' }), this.countEl),
      this.modeRow,
      this.listEl,
    );

    const right = h('div', { style: 'display:flex;flex-direction:column;gap:10px;padding:10px;background:var(--bg-2);overflow:auto;min-height:0' },
      h('div', { class: 'panel' }, h('div', { class: 'panel-head' }, '灯具属性'), this.propEl),
      h('div', { class: 'panel' }, h('div', { class: 'panel-head' }, '线槽走向'), this.runsEl = h('div', { class: 'panel-body tight' })),
    );

    this.viewport = h('div', { style: 'position:relative;min-width:0;min-height:0;background:#07090b' });
    this.container.append(
      h('div', { class: 'page-inner', style: 'grid-template-columns:250px 1fr 290px; gap:1px; background:var(--line)' }, left, this.viewport, right),
    );

    viewer.setPickHandler((point, normal, lightId) => this.onPick(point as [number, number, number] | null, normal as [number, number, number] | null, lightId));
    viewer.setDoubleClickHandler(() => {
      if (this.mode === 'run') this.finishRun();
    });
    app.subscribe(() => this.render());
    this.render();
  }

  private runsEl: HTMLElement | null = null;
  private countEl: HTMLElement | null = null;
  private modeRow: HTMLElement | null = null;

  private updateModeButtons(): void {
    if (!this.modeRow) return;
    const labels = ['选择', '加灯', '重瞄', '画线槽'];
    const modes: (typeof this.mode)[] = ['select', 'add', 'aim', 'run'];
    this.modeRow.querySelectorAll('button').forEach((b, i) => {
      b.classList.toggle('active', modes[i] === this.mode);
      void labels;
    });
  }

  private onPick(point: [number, number, number] | null, normal: [number, number, number] | null, lightId: string | null): void {
    const app = this.ctx.app;
    if (this.mode === 'select') {
      if (lightId) app.select(lightId);
      return;
    }
    if (this.mode === 'add' && point && normal) {
      // Place a light at the picked point, pushed off the wall along its normal.
      const m = app.project.models.find((x) => x.beamAngle <= 40) ?? app.project.models[0];
      const off = 0.22;
      const pos: [number, number, number] = [point[0] + normal[0] * off, point[1] + normal[1] * off, point[2] + normal[2] * off];
      // Aim across the passage: opposite the surface normal, tilted up a touch.
      const dir = normalize([-normal[0], Math.max(0.25, -normal[1] * 0.6 + 0.3), -normal[2]]);
      const n = app.project.lights.length + 1;
      const zone = app.project.zones[Math.min(app.project.zones.length - 1, Math.floor((point[2] / 80) * app.project.zones.length))];
      const light: LightInstance = {
        id: 'lamp-' + Date.now().toString(36).slice(-5),
        modelId: m.id,
        pos,
        dir,
        mount: 'clip',
        level: 0.9,
        label: 'L' + String(n).padStart(2, '0'),
        groupId: zone.id.replace('z-', 'g-'),
        zoneId: zone.id,
        enabled: true,
      };
      app.addLight(light);
      app.select(light.id);
      toast(`已放置 ${light.label}`, 'ok');
      return;
    }
    if (this.mode === 'aim' && point) {
      const l = app.lightById(app.selectedLightId);
      if (!l) {
        toast('先选中一盏灯', 'warn');
        return;
      }
      const dir = normalize([point[0] - l.pos[0], point[1] - l.pos[1], point[2] - l.pos[2]]);
      app.updateLight(l.id, { dir });
      toast(`已重瞄 ${l.label}`, 'ok');
      return;
    }
    if (this.mode === 'run' && point) {
      this.runPoints.push(point);
      this.ctx.viewer.setRunDraft(this.runPoints);
      return;
    }
  }

  private finishRun(): void {
    if (this.runPoints.length < 2) {
      this.runPoints = [];
      this.ctx.viewer.setRunDraft([]);
      return;
    }
    const app = this.ctx.app;
    const run: CableRun = {
      id: 'run-' + Date.now().toString(36).slice(-5),
      name: `线槽 ${app.project.runs.length + 1}`,
      points: this.runPoints.slice(),
      lift: 0.3,
      visible: true,
    };
    app.setRuns([...app.project.runs, run]);
    this.runPoints = [];
    this.ctx.viewer.setRunDraft([]);
    this.ctx.viewer.setCableRuns(app.project.runs);
    toast('线槽已保存', 'ok');
  }

  private render(): void {
    const app = this.ctx.app;
    const lights = app.project.lights;
    if (!this.container) return;
    if (this.countEl) this.countEl.textContent = `${lights.length} 具`;
    this.listEl.replaceChildren(
      ...lights.map((l) => {
        const g = app.groupFor(l);
        const m = app.modelFor(l);
        return h(
          'div',
          {
            class: 'list-item' + (l.id === app.selectedLightId ? ' selected' : ''),
            style: 'padding:5px 8px',
            onclick: () => app.select(l.id),
            ondblclick: () => this.ctx.viewer.focusOn(l.pos),
          },
          h('div', { class: 'row' },
            h('span', { class: 'legend-dot', style: `background:${g?.color ?? '#888'}` }),
            h('span', { style: 'font-weight:600;width:38px' }, l.label),
            h('span', { class: 'small muted', style: 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, m?.name ?? '—'),
            h('span', { class: 'small num muted' }, `${fmt(l.level * 100, 0)}%`),
          ),
        );
      }),
      ...(lights.length === 0 ? [h('div', { class: 'muted small', style: 'padding:8px' }, '点击「加灯」放置第一盏灯具')] : []),
    );

    this.renderProps();
    if (this.runsEl) {
      this.runsEl.replaceChildren(
        ...app.project.runs.map((r) =>
          h('div', { class: 'row', style: 'padding:4px 0;border-bottom:1px solid rgba(35,44,54,.5)' },
            h('input', {
              type: 'checkbox',
              checked: r.visible,
              onchange: (e: Event) => {
                r.visible = (e.target as HTMLInputElement).checked;
                app.setRuns([...app.project.runs]);
                this.ctx.viewer.setCableRuns(app.project.runs);
              },
            }),
            h('span', { style: 'flex:1;font-size:12px' }, r.name),
            h('span', { class: 'small muted mono' }, `${r.points.length} 点`),
            h('button', {
              class: 'btn small ghost danger',
              onclick: () => {
                app.setRuns(app.project.runs.filter((x) => x.id !== r.id));
                this.ctx.viewer.setCableRuns(app.project.runs);
              },
            }, '删除'),
          ),
        ),
        this.runDraftVisible
          ? h('div', { class: 'hint' }, `正在绘制：已 ${this.runPoints.length} 点，双击视口结束`)
          : h('div', { class: 'small muted' }, '切到「画线槽」，在洞穴表面依次点击，双击结束。'),
        h('div', { class: 'hint' }, '线槽方向贴着游步道一侧走，避免横穿步道；主厅段沿洞壁向上 0.35m 走桥架。'),
      );
    }
  }

  private renderProps(): void {
    const app = this.ctx.app;
    const l = app.lightById(app.selectedLightId);
    if (!l) {
      this.propEl.replaceChildren(h('div', { class: 'muted small' }, '未选中灯具'));
      return;
    }
    const m = app.modelFor(l);
    const dist = m ? peakIntensity(m, m.lumens, l.level) : 0;
    const field = (label: string, node: Node, hint?: string) =>
      h('div', { class: 'field' }, h('label', {}, label), node, hint ? h('div', { class: 'small muted' }, hint) : null);

    const modelSel = h('select', {},
      ...app.project.models.map((mm) => h('option', { value: mm.id, selected: mm.id === l.modelId }, `${mm.name} · ${fmt(mm.beamAngle, 0)}°`)),
    );
    modelSel.addEventListener('change', () => app.updateLight(l.id, { modelId: modelSel.value }));

    const groupSel = h('select', {},
      ...app.project.groups.map((g) => h('option', { value: g.id, selected: g.id === l.groupId }, g.name)),
    );
    groupSel.addEventListener('change', () => app.updateLight(l.id, { groupId: groupSel.value }));

    const zoneSel = h('select', {},
      ...app.project.zones.map((z) => h('option', { value: z.id, selected: z.id === l.zoneId }, z.name)),
    );
    zoneSel.addEventListener('change', () => app.updateLight(l.id, { zoneId: zoneSel.value }));

    const mountSel = h('select', {},
      ...Object.entries(MOUNT_LABELS).map(([v, lab]) => h('option', { value: v, selected: l.mount === v }, lab)),
    );
    mountSel.addEventListener('change', () => app.updateLight(l.id, { mount: mountSel.value as MountType }));

    const level = h('input', { type: 'range', min: 0, max: 100, value: String(Math.round(l.level * 100)) });
    const levelVal = h('span', { class: 'num small muted' }, `${Math.round(l.level * 100)}%`);
    level.addEventListener('input', () => {
      levelVal.textContent = `${level.value}%`;
      app.updateLight(l.id, { level: Number(level.value) / 100 });
    });

    const enabled = h('input', { type: 'checkbox', checked: l.enabled });
    enabled.addEventListener('change', () => app.updateLight(l.id, { enabled: enabled.checked }));

    const del = h('button', { class: 'btn small danger' }, '删除');
    del.addEventListener('click', () => {
      app.removeLight(l.id);
      this.ctx.viewer.setLights(app.project.lights, () => [1, 0.86, 0.6]);
    });

    // Aim sliders: azimuth + elevation in world space around the fixture.
    const az = (Math.atan2(l.dir[0], l.dir[2]) * 180) / Math.PI;
    const el = (Math.asin(Math.max(-1, Math.min(1, l.dir[1]))) * 180) / Math.PI;
    const aimAz = h('input', { type: 'range', min: -180, max: 180, value: String(Math.round(az)) });
    const aimEl = h('input', { type: 'range', min: -80, max: 80, value: String(Math.round(el)) });
    const applyAim = () => {
      const a = (Number(aimAz.value) * Math.PI) / 180;
      const e = (Number(aimEl.value) * Math.PI) / 180;
      const dir = normalize([Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)]);
      app.updateLight(l.id, { dir });
    };
    aimAz.addEventListener('input', applyAim);
    aimEl.addEventListener('input', applyAim);

    this.propEl.replaceChildren(
      h('div', { class: 'row', style: 'margin-bottom:8px' },
        h('input', { type: 'text', value: l.label, style: 'width:70px', onchange: (e: Event) => app.updateLight(l.id, { label: (e.target as HTMLInputElement).value }) }),
        h('span', { class: 'small muted' }, l.pos.map((v) => v.toFixed(1)).join(', ')),
      ),
      field('灯具型号', modelSel, m ? `${fmt(m.lumens, 0)} lm · ${fmt(m.watts, 0)} W · ${fmt(m.cct, 0)}K` : ''),
      h('div', { class: 'field-row' }, field('分组', groupSel), field('分区', zoneSel)),
      field('安装方式', mountSel),
      h('div', { class: 'field' },
        h('label', {}, '调光'),
        h('div', { class: 'row' }, level, levelVal),
      ),
      h('div', { class: 'field' },
        h('label', {}, '瞄准方位角'),
        h('div', { class: 'row' }, aimAz, h('span', { class: 'small muted num' }, `${Math.round(az)}°`)),
      ),
      h('div', { class: 'field' },
        h('label', {}, '瞄准俯仰角'),
        h('div', { class: 'row' }, aimEl, h('span', { class: 'small muted num' }, `${Math.round(el)}°`)),
      ),
      h('dl', { class: 'kv' },
        h('dt', {}, '峰值光强'), h('dd', {}, `${fmt(dist, 0)} cd`),
        h('dt', {}, '轴向照度 @2m'), h('dd', {}, `${fmt(dist / 4, 0)} lx`),
      ),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('label', { class: 'row small', style: 'gap:6px' }, enabled, '启用'),
        h('div', { class: 'spacer' }),
        del,
      ),
      h('div', { class: 'hint' }, l.mount === 'hide'
        ? '藏石式：灯体藏在钟乳石背后做背光，游客看不到光源本体，但要注意别让光溢到滴水尖端。'
        : l.mount === 'ground'
          ? '地面埋灯：上照洗壁，灯具需 IP68 与防眩格栅，避免直射游客眼睛。'
          : l.mount === 'recessed'
            ? '嵌入岩体：需在岩壁上开凿灯槽，注意保护原有石花。'
            : '贴壁式：最常用，调整支架即可改角度。'),
    );
  }

  onShow(): void {
    this.ctx.viewer.setCableRuns(this.ctx.app.project.runs);
    this.container?.querySelector('canvas')?.focus?.();
  }

  onHide(): void {
    if (this.mode === 'run') this.finishRun();
    this.mode = 'select';
  }

  updateRunDraft(n: number): void {
    this.runDraftVisible = n >= 0;
  }
}

function normalize(v: number[]): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
