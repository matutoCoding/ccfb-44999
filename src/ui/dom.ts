// 极简 DOM 构建辅助：h(tag, props, ...children)，避免引入框架
export type Child = Node | string | number | null | undefined | false;
export type Props = Record<string, unknown> & {
  class?: string;
  style?: string | Partial<CSSStyleDeclaration>;
  dataset?: Record<string, string>;
  on?: Record<string, EventListenerOrEventListenerObject>;
};

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined) continue;
    if (key === "class") el.className = String(value);
    else if (key === "style" && typeof value === "object") Object.assign(el.style, value);
    else if (key === "dataset" && typeof value === "object") Object.assign(el.dataset, value);
    else if (key === "on" && typeof value === "object") {
      for (const [evt, handler] of Object.entries(value)) {
        if (handler) el.addEventListener(evt, handler as EventListener);
      }
    } else if (key.startsWith("on") && typeof value === "function") {
      el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (key === "html") el.innerHTML = String(value);
    else if (key === "value" || key === "checked" || key === "disabled" || key === "selected") {
      (el as unknown as Record<string, unknown>)[key] = value;
    } else {
      el.setAttribute(key, String(value));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export function clear(el: HTMLElement): void {
  el.replaceChildren();
}

export function mount(el: HTMLElement, node: Node): void {
  el.replaceChildren(node);
}

/** 数字输入框 */
export function numberInput(value: number, step: number, onChange: (v: number) => void, opts: { min?: number; max?: number; suffix?: string } = {}): HTMLElement {
  const input = h("input", {
    type: "number",
    value: String(round(value)),
    step: String(step),
    ...(opts.min !== undefined ? { min: opts.min } : {}),
    ...(opts.max !== undefined ? { max: opts.max } : {}),
    onchange: (e: Event) => {
      const v = parseFloat((e.target as HTMLInputElement).value);
      if (!Number.isNaN(v)) onChange(v);
    },
  }) as HTMLInputElement;
  if (opts.suffix) {
    return h("label", { class: "num-field" }, input, h("span", { class: "suffix" }, opts.suffix));
  }
  return input;
}

export function round(v: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

export function slider(value: number, min: number, max: number, step: number, onInput: (v: number) => void): HTMLInputElement {
  return h("input", {
    type: "range",
    min: String(min),
    max: String(max),
    step: String(step),
    value: String(value),
    oninput: (e: Event) => onInput(parseFloat((e.target as HTMLInputElement).value)),
  }) as HTMLInputElement;
}

export function select(value: string, options: { value: string; label: string }[], onChange: (v: string) => void): HTMLSelectElement {
  const s = h(
    "select",
    { onchange: (e: Event) => onChange((e.target as HTMLSelectElement).value) },
    ...options.map((o) => h("option", { value: o.value, selected: o.value === value }, o.label))
  ) as HTMLSelectElement;
  return s;
}

export function badge(text: string, kind: "ok" | "warn" | "danger" | "info" | "muted"): HTMLElement {
  return h("span", { class: `badge badge-${kind}` }, text);
}

export function toast(message: string, kind: "info" | "error" | "ok" = "info"): void {
  const box = document.getElementById("toast-stack")!;
  const t = h("div", { class: `toast toast-${kind}` }, message);
  box.append(t);
  setTimeout(() => {
    t.classList.add("toast-out");
    setTimeout(() => t.remove(), 350);
  }, 3200);
}

export function fmt(n: number | undefined, digits = 1): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  return n.toLocaleString("zh-CN", { maximumFractionDigits: digits, minimumFractionDigits: 0 });
}
