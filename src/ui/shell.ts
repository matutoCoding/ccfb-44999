/** Global app shell: sidebar nav, workspace area, status bar, toasts. */
import { h } from './dom.ts';

export interface AppShell {
  el: HTMLDivElement;
  pageHost: HTMLDivElement;
  status: HTMLDivElement;
  setPage(id: string): void;
  setStatus(text: string, kind?: 'idle' | 'busy' | 'ok' | 'warn'): void;
  pageStats: HTMLDivElement;
}

const PAGES = [
  { id: 'cave', label: '洞穴模型', icon: '⛰' },
  { id: 'library', label: '灯具库', icon: '💡' },
  { id: 'layout', label: '布灯设计', icon: '📍' },
  { id: 'preview', label: '效果预览', icon: '✨' },
  { id: 'glare', label: '眩光巡检', icon: '👁' },
  { id: 'algae', label: '藻类风险', icon: '🟢' },
  { id: 'schedule', label: '时段与能耗', icon: '⏱' },
  { id: 'inspect', label: '巡检记录', icon: '📋' },
];

export function buildShell(root: HTMLElement): AppShell {
  const navButtons = new Map<string, HTMLButtonElement>();
  const nav = h('div', { class: 'nav-list' });
  for (const p of PAGES) {
    const b = h(
      'button',
      { class: 'nav-btn', type: 'button', onclick: () => shell.setPage(p.id) },
      h('span', { class: 'nav-ico' }, p.icon),
      h('span', { class: 'nav-label' }, p.label),
    );
    navButtons.set(p.id, b);
    nav.append(b);
  }

  const pageStats = h('div', { class: 'page-stats' });
  const header = h(
    'header',
    { class: 'topbar' },
    h('div', { class: 'brand' }, h('span', { class: 'brand-dot' }), '溶洞景观照明设计系统'),
    h('div', { class: 'topbar-sub' }, '青龙洞 · 灯光改造方案'),
    pageStats,
  );

  const pageHost = h('div', { class: 'page-host' });
  const status = h('div', { class: 'statusbar' }, h('span', { class: 'status-text' }, '就绪'));
  const toasts = h('div', { id: 'toasts', class: 'toasts' });

  const sidebar = h(
    'aside',
    { class: 'sidebar' },
    nav,
    h(
      'div',
      { class: 'sidebar-foot' },
      h('div', { class: 'legend-title' }, '图例'),
      h(
        'div',
        { class: 'legend' },
        legendChip('#47c88a', '藻类安全'),
        legendChip('#e8d44d', '关注'),
        legendChip('#f5a524', '预警'),
        legendChip('#e5484d', '超标'),
      ),
    ),
  );

  const el = h(
    'div',
    { class: 'app' },
    header,
    h('div', { class: 'body' }, sidebar, pageHost),
    status,
    toasts,
  );
  root.append(el);

  let current = '';
  const shell: AppShell = {
    el,
    pageHost,
    status,
    pageStats,
    setPage(id: string) {
      current = id;
      for (const [pid, b] of navButtons) b.classList.toggle('active', pid === id);
      window.dispatchEvent(new CustomEvent('app:navigate', { detail: id }));
    },
    setStatus(text: string, kind: 'idle' | 'busy' | 'ok' | 'warn' = 'idle') {
      const t = status.querySelector('.status-text');
      if (t) t.textContent = text;
      status.dataset.kind = kind;
    },
  };
  Object.defineProperty(shell, 'current', { get: () => current });
  return shell;
}

function legendChip(color: string, label: string): HTMLElement {
  return h(
    'div',
    { class: 'legend-row' },
    h('span', { class: 'legend-dot', style: `background:${color}` }),
    h('span', {}, label),
  );
}
