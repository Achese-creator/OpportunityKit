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
  disabled = false;
  href = '';
  download = '';
  private ownText = '';
  private listeners: Record<string, ((e: any) => void)[]> = {};
  tagName: string;
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }

  get textContent(): string { return this.ownText + this.children.map((c) => c.textContent).join(''); }
  set textContent(v: string) { this.ownText = String(v); this.children = []; }
  get lastChild(): El | null { return this.children[this.children.length - 1] ?? null; }

  appendChild(node: El) { this.append(node); return node; }
  // Plain strings become text nodes, as in a real browser (append('text', element)).
  append(...nodes: (El | string)[]) {
    for (const item of nodes) {
      const n = typeof item === 'string' ? Object.assign(new El('#text'), { ownText: item }) : item;
      n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: (El | string)[]) { this.children = []; this.ownText = ''; this.append(...nodes); }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v); if (k === 'hidden') this.hidden = true; }
  getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
  get id(): string { return this.attrs.id ?? ''; }
  prepend(...nodes: El[]) { for (const n of nodes) n.parent = this; this.children.unshift(...nodes); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  click() { this.dispatch('click', { preventDefault() {} }); }
  select() { /* nothing to select in a stand-in */ }
  get classList() {
    const self = this;
    const names = () => self.className.split(/\s+/).filter(Boolean);
    return {
      add: (n: string) => { if (!names().includes(n)) self.className = [...names(), n].join(' '); },
      remove: (n: string) => { self.className = names().filter((x) => x !== n).join(' '); },
      contains: (n: string) => names().includes(n),
      toggle: (n: string, force?: boolean) => {
        const on = force ?? !names().includes(n);
        if (on && !names().includes(n)) self.className = [...names(), n].join(' ');
        if (!on) self.className = names().filter((x) => x !== n).join(' ');
        return on;
      },
    };
  }
  focus() { this.focused = true; }
  addEventListener(type: string, fn: (e: any) => void) { (this.listeners[type] ??= []).push(fn); }
  dispatch(type: string, event: any = {}) { return Promise.all((this.listeners[type] ?? []).map((fn) => fn(event))); } // resolves when async handlers finish

  private attr(name: string): string | undefined {
    if (name in this.attrs) return this.attrs[name];
    if (name.startsWith('data-')) return this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())];
    return undefined;
  }
  // One compound selector such as "section.share", "#timeline", "li[data-index]" or "a[href]".
  private matches(part: string): boolean {
    const m = part.match(/^([a-zA-Z][\w-]*)?((?:[#.][\w-]+|\[[\w-]+(?:="[^"]*")?\])*)$/);
    if (!m) throw new Error(`fake-dom: unsupported selector "${part}"`);
    if (m[1] && this.tagName !== m[1].toUpperCase()) return false;
    for (const t of m[2].match(/[#.][\w-]+|\[[^\]]+\]/g) ?? []) {
      if (t[0] === '#') { if (this.id !== t.slice(1)) return false; }
      else if (t[0] === '.') { if (!this.className.split(/\s+/).includes(t.slice(1))) return false; }
      else {
        const [, name, value] = t.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/)!;
        const have = this.attr(name);
        if (have === undefined || (value !== undefined && have !== value)) return false;
      }
    }
    return true;
  }
  // Supports compound selectors joined by spaces (descendants), such as ".answers input".
  querySelectorAll(selector: string): El[] {
    const parts = selector.trim().split(/\s+/);
    const last = parts[parts.length - 1];
    const out: El[] = [];
    const walk = (n: El) => {
      for (const c of n.children) {
        if (c.matches(last) && (parts.length === 1 || c.hasAncestorChain(parts.slice(0, -1)))) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): El | null { return this.querySelectorAll(selector)[0] ?? null; }
  /** True when the ancestors, read from the nearest outwards, match the given parts read from the right. */
  private hasAncestorChain(parts: string[]): boolean {
    let p = this.parent;
    for (let i = parts.length - 1; i >= 0; i--) {
      while (p && !p.matches(parts[i])) p = p.parent;
      if (!p) return false;
      p = p.parent;
    }
    return true;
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
    querySelector: (sel: string) => root.querySelector(sel),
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

// ---------------------------------------------------------------------------------------------
// A small HTML parser, so tests can load the real page the server sends and run the real browser scripts against it.
// It is a stand-in, not a browser: no layout, no real events, no form restore, no page cache.

const VOID = new Set(['meta', 'link', 'input', 'br', 'img', 'hr']);
const TOKEN = /<!--[\s\S]*?-->|<!doctype[^>]*>|<(\/)?([a-zA-Z][\w-]*)((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/)?>|([^<]+)/gi;
const ATTR = /([^\s=>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

export function parseHtml(html: string): El {
  const root = new El('#document');
  const stack: El[] = [root];
  for (const m of html.matchAll(TOKEN)) {
    const top = stack[stack.length - 1];
    if (m[5] !== undefined) { // text
      const t = new El('#text');
      t.textContent = unescapeHtml(m[5]);
      top.append(t);
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      if (m[1]) { // closing tag: pop to the matching open element
        const at = stack.map((e) => e.tagName).lastIndexOf(tag.toUpperCase());
        if (at > 0) stack.length = at;
        continue;
      }
      const el = new El(tag);
      for (const a of m[3].matchAll(ATTR)) {
        const name = a[1].toLowerCase();
        const value = unescapeHtml(a[2] ?? a[3] ?? a[4] ?? '');
        el.attrs[name] = value;
        if (name === 'class') el.className = value;
        if (name === 'hidden') el.hidden = true;
        if (name === 'href') el.href = value;
        if (name.startsWith('data-')) el.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
      }
      top.append(el);
      if (!VOID.has(tag) && !m[4]) stack.push(el);
    }
  }
  return root;
}

export type StorageMode = 'ok' | 'blocked' | 'quota' | 'missing';
export type StorageCall = { op: 'get' | 'set' | 'remove'; key: string; value?: string };

/**
 * Load served HTML into a stand-in document and window.
 *  storage: 'ok' (works), 'blocked' (reading window.localStorage throws), 'quota' (writing throws), 'missing' (undefined).
 *  stored: values already in storage. calls: every storage call the page made. downloads: files the page asked the browser to save.
 */
export function loadPage(html: string, opts: { storage?: StorageMode; stored?: Record<string, string>; origin?: string; path?: string; share?: (data: any) => Promise<void> | void; clipboard?: boolean; confirm?: (q: string) => boolean } = {}) {
  const root = parseHtml(html);
  const body = root.querySelector('body') ?? root;
  const touched: string[] = [];
  const calls: StorageCall[] = [];
  const data = new Map(Object.entries(opts.stored ?? {}));
  const mode = opts.storage ?? 'ok';
  const storage = {
    getItem: (k: string) => { calls.push({ op: 'get', key: k }); return data.get(k) ?? null; },
    setItem: (k: string, v: string) => { calls.push({ op: 'set', key: k, value: String(v) }); if (mode === 'quota') throw new Error('QuotaExceededError'); data.set(k, String(v)); },
    removeItem: (k: string) => { calls.push({ op: 'remove', key: k }); data.delete(k); },
  };
  const downloads: { name: string; text: Promise<string>; type: string }[] = [];
  const blobs = new Map<string, Blob>();
  const listeners: Record<string, ((e: any) => void)[]> = {};
  const copied: string[] = [];
  const navigations: string[] = []; // addresses the page asked the browser to go to (location.replace / assign)
  const document = {
    body,
    getElementById: (id: string) => root.querySelector(`#${id}`),
    createElement: (tag: string) => new El(tag),
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    execCommand: () => true,
    get cookie() { touched.push('cookie read'); return ''; },
    set cookie(_v: string) { touched.push('cookie write'); },
  };
  const window: any = {
    location: { origin: opts.origin ?? 'https://opps.example', pathname: opts.path ?? '/r/abc-123', search: '', hash: '', replace: (u: string) => { navigations.push(u); }, assign: (u: string) => { navigations.push(u); } },
    navigator: {
      ...(opts.clipboard === false ? {} : { clipboard: { writeText: async (t: string) => { copied.push(t); } } }),
      ...(opts.share ? { share: opts.share } : {}),
    },
    confirm: opts.confirm ?? (() => true),
    Blob,
    URL: {
      createObjectURL: (b: Blob) => { const u = `blob:test/${blobs.size}`; blobs.set(u, b); return u; },
      revokeObjectURL: () => {},
    },
    addEventListener: (type: string, fn: (e: any) => void) => { (listeners[type] ??= []).push(fn); },
    dispatch: (type: string, event: any = {}) => { for (const fn of listeners[type] ?? []) fn(event); },
  };
  Object.defineProperty(window, 'localStorage', {
    get() { if (mode === 'blocked') throw new Error('SecurityError: storage is blocked'); return mode === 'missing' ? undefined : storage; },
  });
  // Clicking a download link records what would have been saved.
  const realCreate = document.createElement;
  document.createElement = (tag: string) => {
    const e = realCreate(tag);
    if (tag === 'a') e.click = () => { if (e.download) downloads.push({ name: e.download, text: blobs.get(e.href)!.text(), type: blobs.get(e.href)!.type }); e.dispatch('click', { preventDefault() {} }); };
    return e;
  };
  return {
    document, window, root, touched, calls, downloads, copied, data, navigations,
    byId: (id: string) => root.querySelector(`#${id}`)!,
    $: (sel: string) => root.querySelector(sel)!,
    $$: (sel: string) => root.querySelectorAll(sel),
    click: (id: string) => root.querySelector(`#${id}`)!.dispatch('click', { preventDefault() {} }),
    /** The person picks Yes / No / Not sure on one question, the way the browser would fire it. */
    answer(li: El, value: 'yes' | 'no' | 'unsure') {
      for (const r of li.querySelectorAll('.answers input')) r.checked = r.value === value;
      li.querySelectorAll('.answers input').find((r) => r.value === value)!.dispatch('change');
    },
    /** Make these the page globals, for scripts that read `document` and `window` directly. Call the returned function to undo. */
    install() {
      const g = globalThis as any;
      const saved = { document: g.document, window: g.window };
      g.document = document;
      g.window = window;
      return () => { g.document = saved.document; g.window = saved.window; };
    },
  };
}
