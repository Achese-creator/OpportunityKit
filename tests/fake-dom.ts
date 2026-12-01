// A very small stand-in for the browser page, just big enough to run public/check.js for real in tests.
// It is built from the HTML the app actually serves, so the page markup and the script are exercised together.
// It is not a real browser: it cannot tell us about form restore, the page cache or layout on a real device.

const unescapeHtml = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export class El {
  children: El[] = [];
  parent: El | null = null;
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  className = '';
  hidden = false;
  checked = false;
  type = '';
  name = '';
  value = '';
  autocomplete = '';
  focused = false;
  private ownText = '';
  private listeners: Record<string, ((e: any) => void)[]> = {};
  tagName: string;
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }

  get textContent(): string { return this.ownText + this.children.map((c) => c.textContent).join(''); }
  set textContent(v: string) { this.ownText = String(v); this.children = []; }
  get lastChild(): El | null { return this.children[this.children.length - 1] ?? null; }

  append(...nodes: El[]) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  replaceChildren(...nodes: El[]) { this.children = []; this.ownText = ''; this.append(...nodes); }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); }
  focus() { this.focused = true; }
  addEventListener(type: string, fn: (e: any) => void) { (this.listeners[type] ??= []).push(fn); }
  dispatch(type: string, event: any = {}) { for (const fn of this.listeners[type] ?? []) fn(event); }

  private matches(part: string): boolean {
    if (part.startsWith('.')) return this.className.split(/\s+/).includes(part.slice(1));
    return this.tagName === part.toUpperCase();
  }
  // Supports only what check.js uses: ".cls", "tag" and a two-part descendant like ".answers input".
  querySelectorAll(selector: string): El[] {
    const parts = selector.trim().split(/\s+/);
    const last = parts[parts.length - 1];
    const out: El[] = [];
    const walk = (n: El) => {
      for (const c of n.children) {
        if (c.matches(last) && (parts.length === 1 || c.hasAncestor(parts[0]))) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): El | null { return this.querySelectorAll(selector)[0] ?? null; }
  private hasAncestor(part: string): boolean {
    for (let p = this.parent; p; p = p.parent) if (p.matches(part)) return true;
    return false;
  }
}

function make(tag: string, className = '', text?: string): El {
  const e = new El(tag);
  e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Build the page from the real served HTML. `touched` records anything check.js should never use. */
export function buildPage(html: string) {
  const touched: string[] = [];
  const byId = new Map<string, El>();
  const root = make('body');
  for (const id of ['check-panel', 'open-check', 'result', 'see-result', 'start-over']) {
    const e = make('div');
    byId.set(id, e);
    root.append(e);
  }
  const list = make('ol', 'questions');
  root.append(list);
  const re = /<li class="q"((?:\s+data-[a-z-]+="[^"]*")+)>\s*<p class="q-text">([\s\S]*?)<\/p>/g;
  for (const m of html.matchAll(re)) {
    const li = make('li', 'q');
    for (const a of m[1].matchAll(/data-([a-z-]+)="([^"]*)"/g)) {
      li.dataset[a[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = unescapeHtml(a[2]);
    }
    li.append(make('p', 'q-text', unescapeHtml(m[2])), make('div', 'answers'));
    list.append(li);
  }
  const windowListeners: Record<string, ((e: any) => void)[]> = {};
  const document = {
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => make(tag),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    get cookie() { touched.push('cookie read'); return ''; },
    set cookie(_v: string) { touched.push('cookie write'); },
  };
  const window = {
    addEventListener: (type: string, fn: (e: any) => void) => { (windowListeners[type] ??= []).push(fn); },
    dispatch: (type: string, event: any = {}) => { for (const fn of windowListeners[type] ?? []) fn(event); },
  };
  return {
    document, window, touched,
    questions: list.children,
    byId: (id: string) => byId.get(id)!,
    radios: (li: El) => li.querySelectorAll('.answers input'),
    /** The person picks Yes / No / Not sure on one question, the way the browser would fire it. */
    answer(li: El, value: 'yes' | 'no' | 'unsure') {
      for (const r of li.querySelectorAll('.answers input')) r.checked = r.value === value;
      li.querySelectorAll('.answers input').find((r) => r.value === value)!.dispatch('change');
    },
    click: (id: string) => byId.get(id)!.dispatch('click'),
  };
}
