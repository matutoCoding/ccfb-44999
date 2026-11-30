import { h, fmt, minutesToClock, clockToMinutes } from '../ui/dom.ts';
import type { Page, PageCtx } from '../main.ts';
import type { ScheduleSlot } from '../core/types.ts';
import { svgLine } from '../ui/dom.ts';

/**
 * 时段与能耗：按游客到达波次分区亮灯，排开灯时段，算省电量。
 */
export class SchedulePage implements Page {
  id = 'schedule';
  private container!: HTMLElement;
  private ctx: PageCtx;
  private timelineEl!: HTMLElement;
  private zonesEl!: HTMLElement;
  private slotsEl!: HTMLElement;
  private energyEl!: HTMLElement;

  constructor(ctx: PageCtx) {
    this.ctx = ctx;
  }

  mount(): void {
    const { app } = this.ctx;
    this.timelineEl = h('div', { style: 'padding:12px' });
    this.zonesEl = h('div', { class: 'panel-body tight scroll', style: 'flex:1' });
    this.slotsEl = h('div', { class: 'panel-body scroll', style: 'flex:1' });
    this.energyEl = h('div', { style: 'padding:10px' });

    this.container.append(
      h(
        'div',
        { class: 'page-inner', style: 'grid-template-columns:1fr 340px; gap:1px; background:var(--line)' },
        h('div', { style: 'display:flex;flex-direction:column;background:var(--bg-2);min-height:0' },
          h('div', { class: 'panel-head' }, '全天时间轴', h('div', { class: 'spacer' }), h('span', { class: 'sub' }, '分区追光 + 能耗')),
          this.timelineEl,
          h('div', { class: 'panel', style: 'flex:1;margin:0 8px 8px' },
            h('div', { class: 'panel-head' }, '分区到访时序'),
            this.zonesEl,
          ),
        ),
        h('div', { style: 'display:flex;flex-direction:column;background:var(--bg-2);min-height:0' },
          h('div', { class: 'panel' }, h('div', { class: 'panel-head' }, '开灯时段'), this.slotsEl),
          h('div', { class: 'panel', style: 'flex:1' }, h('div', { class: 'panel-head' }, '省电核算'), this.energyEl),
        ),
      ),
    );
    app.subscribe(() => this.render());
    this.render();
  }

  private render(): void {
    const app = this.ctx.app;
    const r = app.result;
    const sch = app.activeSchedule();
    // ---- timeline ----
    const open = sch.openMinute;
    const close = sch.closeMinute;
    const span = Math.max(1, close - open);
    const H = 340;
    const W = 720;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.style.width = '100%';
    // hour grid
    for (let m = Math.ceil(open / 60) * 60; m <= close; m += 60) {
      const x = ((m - open) / span) * W;
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', String(x));
      line.setAttribute('x2', String(x));
      line.setAttribute('y1', '24');
      line.setAttribute('y2', String(H - 22));
      line.setAttribute('stroke', '#1d252e');
      svg.append(line);
      const txt = document.createElementNS(ns, 'text');
      txt.setAttribute('x', String(x + 3));
      txt.setAttribute('y', '14');
      txt.setAttribute('fill', '#6f8090');
      txt.setAttribute('font-size', '10');
      txt.textContent = minutesToClock(m);
      svg.append(txt);
    }
    // one row per zone: windows + waves
    const zones = app.project.zones;
    const rowH = Math.min(38, (H - 40) / Math.max(1, zones.length));
    zones.forEach((z, i) => {
      const y = 26 + i * rowH;
      const label = document.createElementNS(ns, 'text');
      label.setAttribute('x', '2');
      label.setAttribute('y', String(y + rowH * 0.62));
      label.setAttribute('fill', '#a9b6c3');
      label.setAttribute('font-size', '11');
      label.textContent = z.name;
      svg.append(label);
      const x0 = 62;
      const trackW = W - x0 - 8;
      const bg = document.createElementNS(ns, 'rect');
      bg.setAttribute('x', String(x0));
      bg.setAttribute('y', String(y + 4));
      bg.setAttribute('width', String(trackW));
      bg.setAttribute('height', String(rowH - 8));
      bg.setAttribute('fill', '#131920');
      bg.setAttribute('rx', '3');
      svg.append(bg);
      const timing = r?.zoneTiming.find((t) => t.zoneId === z.id);
      for (const w of timing?.onWindows ?? []) {
        const a = Math.max(open, w.startMin);
        const b = Math.min(close, w.endMin);
        if (b <= a) continue;
        const x = x0 + ((a - open) / span) * trackW;
        const ww = Math.max(2, ((b - a) / span) * trackW);
        const rect = document.createElementNS(ns, 'rect');
        rect.setAttribute('x', String(x));
        rect.setAttribute('y', String(y + 5));
        rect.setAttribute('width', String(ww));
        rect.setAttribute('height', String(rowH - 10));
        rect.setAttribute('fill', z.color);
        rect.setAttribute('opacity', '0.55');
        rect.setAttribute('rx', '3');
        svg.append(rect);
      }
      const lit = document.createElementNS(ns, 'text');
      lit.setAttribute('x', String(W - 6));
      lit.setAttribute('y', String(y + rowH * 0.62));
      lit.setAttribute('fill', '#6f8090');
      lit.setAttribute('font-size', '9.5');
      lit.setAttribute('text-anchor', 'end');
      lit.textContent = `${fmt(((timing?.litMinutes ?? 0) / 60), 1)} h`;
      svg.append(lit);
    });
    // wave ticks
    for (const w of app.project.waves) {
      const m = open + w.atMinute;
      if (m < open || m > close) continue;
      const x = 62 + ((m - open) / span) * (W - 70);
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', String(x));
      line.setAttribute('x2', String(x));
      line.setAttribute('y1', String(H - 34));
      line.setAttribute('y2', String(H - 16));
      line.setAttribute('stroke', '#f0b429');
      line.setAttribute('stroke-width', '2');
      svg.append(line);
      const t = document.createElementNS(ns, 'text');
      t.setAttribute('x', String(x));
      t.setAttribute('y', String(H - 5));
      t.setAttribute('fill', '#f0b429');
      t.setAttribute('font-size', '9');
      t.setAttribute('text-anchor', 'middle');
      t.textContent = String(w.groupSize);
      svg.append(t);
    }
    const cap = document.createElementNS(ns, 'text');
    cap.setAttribute('x', '62');
    cap.setAttribute('y', String(H - 5));
    cap.setAttribute('fill', '#f0b429');
    cap.setAttribute('font-size', '9.5');
    cap.textContent = `▼ 游客到达波次（数字=团体人数），共 ${app.project.waves.length} 波`;
    svg.append(cap);

    this.timelineEl.replaceChildren(svg);

    // ---- zone table ----
    this.zonesEl.replaceChildren(
      ...app.project.zones.map((z) => {
        const timing = r?.zoneTiming.find((t) => t.zoneId === z.id);
        const lit = timing?.litMinutes ?? 0;
        const allDay = close - open;
        return h('div', { style: 'padding:6px 2px;border-bottom:1px solid rgba(35,44,54,.6)' },
          h('div', { class: 'row' },
            h('span', { class: 'legend-dot', style: `background:${z.color}` }),
            h('span', { style: 'flex:1;font-size:12px' }, z.name),
            h('span', { class: 'num small' }, `${fmt(lit / 60, 2)} h / ${fmt(allDay / 60, 1)} h`),
          ),
          h('div', { class: 'bar', style: 'margin-top:4px', title: `亮灯 ${lit.toFixed(0)} 分钟 / 营业 ${allDay} 分钟` },
            h('i', { style: `width:${Math.max(1.5, Math.min(100, (lit / Math.max(1, allDay)) * 100))}%;background:${z.color}` }),
          ),
          h('div', { class: 'small muted', style: 'margin-top:2px' },
            `预亮偏移 ${z.tourOffset}s · 停留 ${z.dwellMin} 分 ${z.dwellSec} 秒`),
        );
      }),
    );

    // ---- slots editor ----
    this.slotsEl.replaceChildren(
      h('div', { class: 'row', style: 'margin-bottom:8px' },
        h('span', { class: 'small muted' }, '营业'),
        timeInput(sch.openMinute, (m) => {
          app.updateSchedule((s) => {
            s.openMinute = m;
          });
        }),
        h('span', { class: 'small muted' }, '—'),
        timeInput(sch.closeMinute, (m) => {
          app.updateSchedule((s) => {
            s.closeMinute = m;
          });
        }),
      ),
      ...sch.slots.map((slot, i) =>
        h('div', { class: 'row', style: 'margin-bottom:5px;gap:6px;flex-wrap:wrap' },
          timeInput(slot.start, (m) => app.updateSchedule((s) => {
            s.slots[i].start = m;
          })),
          timeInput(slot.end, (m) => app.updateSchedule((s) => {
            s.slots[i].end = m;
          })),
          h('select', {
            style: 'width:88px',
            onchange: (e: Event) => app.updateSchedule((s) => {
              s.slots[i].groupId = (e.target as HTMLSelectElement).value;
            }),
          },
            h('option', { value: '*', selected: slot.groupId === '*' }, '全部分区'),
            ...app.project.groups.map((g) => h('option', { value: g.id, selected: slot.groupId === g.id }, g.name)),
          ),
          h('input', {
            type: 'number',
            min: 0,
            max: 100,
            step: 5,
            value: String(Math.round(slot.level * 100)),
            style: 'width:64px',
            onchange: (e: Event) => app.updateSchedule((s) => {
              s.slots[i].level = Number((e.target as HTMLInputElement).value) / 100;
            }),
          }),
          h('span', { class: 'small muted' }, '%'),
          h('button', {
            class: 'btn small ghost',
            onclick: () => app.updateSchedule((s) => {
              s.slots.splice(i, 1);
            }),
          }, '×'),
        ),
      ),
      h('button', {
        class: 'btn small',
        onclick: () => app.updateSchedule((s) => {
          const last = s.slots[s.slots.length - 1];
          const start = last ? last.end : s.openMinute;
          s.slots.push({ start, end: Math.min(s.closeMinute, start + 60), groupId: '*', level: 0.8 } as ScheduleSlot);
        }),
      }, '+ 添加时段'),
      h('div', { class: 'hint' }, '时段按组生效，同一组多条时段取并集；超出营业时间的部分会被裁掉。'),
    );

    // ---- energy ----
    const kwh = r?.energy.kwh ?? 0;
    const base = r?.energy.baselineKwh ?? 0;
    const save = base > 0 ? (1 - kwh / base) * 100 : 0;
    const openHours = (close - open) / 60;
    const co2 = (base - kwh) * 0.581;
    this.energyEl.replaceChildren(
      h('div', { class: 'stat-grid' },
        h('div', { class: 'stat' }, h('div', { class: 'lab' }, '本方案'), h('div', { class: 'val' }, fmt(kwh, 2), h('span', { class: 'unit' }, 'kWh/日'))),
        h('div', { class: 'stat' }, h('div', { class: 'lab' }, '全时段基准'), h('div', { class: 'val' }, fmt(base, 2), h('span', { class: 'unit' }, 'kWh/日'))),
        h('div', { class: 'stat ok' }, h('div', { class: 'lab' }, '节省'), h('div', { class: 'val' }, fmt(save, 0), h('span', { class: 'unit' }, '%'))),
      ),
      h('div', { style: 'margin-top:10px' },
        barCompare('方案用电', kwh, '#f0b429'),
        barCompare('全时段基准', base, '#4a5a68'),
      ),
      h('dl', { class: 'kv', style: 'margin-top:8px' },
        h('dt', {}, '营业时长'), h('dd', {}, `${fmt(openHours, 1)} h`),
        h('dt', {}, '年省电'), h('dd', {}, `${fmt((base - kwh) * 365, 0)} kWh`),
        h('dt', {}, '年减碳'), h('dd', {}, `${fmt(co2 * 365, 0)} kg CO₂`),
        h('dt', {}, '单日租金电费'), h('dd', {}, `¥ ${fmt(kwh * 0.85, 0)}`),
      ),
      h('div', { class: 'hint' }, '追光方案省电主要来自三处：闭馆前后的低谷调光、非热点区域的分时熄灭、LED 替换卤素后的光效提升（按 85 lm/W 估算）。'),
    );
  }

  onShow(): void {
    this.render();
  }

  onUpdate(): void {
    this.render();
  }
}

function barCompare(label: string, value: number, color: string): HTMLElement {
  const max = Math.max(1e-6, value);
  return h('div', { style: 'margin:6px 0' },
    h('div', { class: 'row small', style: 'margin-bottom:3px' },
      h('span', { class: 'muted', style: 'flex:1' }, label),
      h('span', { class: 'num' }, `${value.toFixed(2)} kWh`),
    ),
    h('div', { class: 'bar' }, h('i', { style: `width:${Math.min(100, (value / max) * 100)}%;background:${color}` })),
  );
}

function timeInput(value: number, onChange: (m: number) => void): HTMLElement {
  const inp = h('input', { type: 'time', value: minutesToClock(value), style: 'width:96px' });
  inp.addEventListener('change', () => onChange(clockToMinutes(inp.value)));
  return inp;
}
