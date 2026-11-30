// 页面路由：哈希驱动，每个页面是一个 render(container) 函数 + 可选 dispose
export interface PageModule {
  title: string;
  icon: string;
  render: (container: HTMLElement) => void | (() => void);
}

const pages = new Map<string, PageModule>();
let currentCleanup: (() => void) | null = null;
let container: HTMLElement | null = null;
const navListeners = new Set<(id: string) => void>();

export function registerPage(id: string, mod: PageModule): void {
  pages.set(id, mod);
}

export function pageIds(): string[] {
  return [...pages.keys()];
}

export function getPage(id: string): PageModule | undefined {
  return pages.get(id);
}

export function currentPageId(): string {
  return location.hash.replace("#/", "") || pageIds()[0];
}

export function navigate(id: string): void {
  location.hash = `#/${id}`;
}

export function onNavigate(fn: (id: string) => void): () => void {
  navListeners.add(fn);
  return () => navListeners.delete(fn);
}

export function startRouter(mountEl: HTMLElement): void {
  container = mountEl;
  window.addEventListener("hashchange", renderCurrent);
  renderCurrent();
}

function renderCurrent(): void {
  if (!container) return;
  currentCleanup?.();
  currentCleanup = null;
  const id = currentPageId();
  const mod = pages.get(id) ?? pages.get(pageIds()[0])!;
  container.replaceChildren();
  const cleanup = mod.render(container);
  if (typeof cleanup === "function") currentCleanup = cleanup;
  navListeners.forEach((fn) => fn(id));
}
