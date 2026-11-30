/** Tiny DOM helpers so pages stay declarative without a framework. */

type Attrs = Record<string, string | number | boolean | EventListener | undefined | null>;
type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false || v === undefined || v === null) continue;
      if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      } else if (k === 'class') {
        el.className = String(v);
      } else if (k === 'html') {
        el.innerHTML = String(v);
      } else if (k === 'style' && typeof v === 'string') {
        el.setAttribute('style', v);
      } else if (k === 'value' && el instanceof HTMLInputElement) {
        el.value = String(v);
      } else if (v === true) {
        el.setAttribute(k, '');
      } else {
        el.setAttribute(k, String(v));
      }
    }
  }
  for (const c of children.flat(3)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(typeof c === 'string' || typeof c === 'number' ? String(c) : c);
  }
  return el;
}

export const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T | null =>
  root.querySelector<T>(sel);

export function fmt(n: number, digits = 1): string {
  if (!Number.isFinite(n)) return '–';
  return n.toFixed(digits);
}

export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('zh-CN');
}

export function minutesToClock(m: number): string {
  const hh = Math.floor(m / 60) % 24;
  const mm = Math.round(m % 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function clockToMinutes(s: string): number {
  const [a, b] = s.split(':').map(Number);
  return (a || 0) * 60 + (b || 0);
}

export function debounce<T extends (...args: never[]) => void>(fn: T, ms: number): T & { flush: () => void } {
  let timer: number | null = null;
  let lastArgs: unknown[] | null = null;
  const wrapped = ((...args: unknown[]) => {
    lastArgs = args;
    if (timer !== null) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      (fn as unknown as (...a: unknown[]) => void)(...(lastArgs ?? []));
    }, ms);
  }) as unknown as T & { flush: () => void };
  wrapped.flush = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    if (lastArgs) (fn as unknown as (...a: unknown[]) => void)(...lastArgs);
  };
  return wrapped;
}

/** Small sparkline / bar drawing used by several pages. */
export function svgLine(
  points: number[],
  w: number,
  h: number,
  color: string,
  fill = false,
  maxOverride?: number,
): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('class', 'spark');
  const max = maxOverride ?? Math.max(1e-6, ...points);
  const min = Math.min(0, ...points);
  const span = max - min || 1;
  const step = points.length > 1 ? w / (points.length - 1) : w;
  const coords = points.map((p, i) => [i * step, h - ((p - min) / span) * (h - 2) - 1]);
  const d = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  if (fill) {
    const area = document.createElementNS(ns, 'path');
    area.setAttribute('d', `${d} L${w},${h} L0,${h} Z`);
    area.setAttribute('fill', color);
    area.setAttribute('opacity', '0.14');
    svg.append(area);
  }
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', color);
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

export function toast(msg: string, kind: 'info' | 'ok' | 'warn' = 'info'): void {
  const host = $('#toasts');
  if (!host) return;
  const el = h('div', { class: `toast toast-${kind}` }, msg);
  host.append(el);
  setTimeout(() => el.classList.add('out'), 2600);
  setTimeout(() => el.remove(), 3200);
}
