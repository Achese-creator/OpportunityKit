// Tests for prompt 10 (one design system, presentation only): the loading skeleton, the one header navigation, and the design tokens.
// No AI and no database: pages are rendered from fixed made-up data or read from public/. The page script runs on the stand-in page
// in tests/fake-dom.ts, which is not a browser: how the skeleton LOOKS and moves is measured by tests/browser-check.mjs.
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderBrief, renderNotFound, renderRemoved } from '../render';
import { renderBoard, renderBoardNotFound, renderBoardRemoved, renderNewBoard } from '../boardpages';
import { loadPage, parseHtml } from './fake-dom';
import { resolveTokens, rootTokens, tokenValue } from './css-tokens';

const PUBLIC = join(import.meta.dir, '..', 'public');
const read = (name: string) => readFileSync(join(PUBLIC, name), 'utf8');
const RAW = read('style.css');
const CODE = RAW.replace(/\/\*[\s\S]*?\*\//g, ''); // without comments

type Rule = { selector: string; body: string; media: string | null };
/** Every style rule with the @media block it sits in (null at the top level). @keyframes are skipped. */
function parseRules(css: string): Rule[] {
  const rules: Rule[] = [];
  const walk = (src: string, media: string | null) => {
    let i = 0;
    while (i < src.length) {
      const open = src.indexOf('{', i);
      if (open < 0) break;
      const head = src.slice(i, open).trim();
      let depth = 1, j = open + 1;
      while (j < src.length && depth > 0) { if (src[j] === '{') depth++; else if (src[j] === '}') depth--; j++; }
      const inner = src.slice(open + 1, j - 1);
      if (head.startsWith('@media')) walk(inner, head);
      else if (!head.startsWith('@')) rules.push({ selector: head.replace(/\s+/g, ' '), body: inner, media });
      i = j;
    }
  };
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ''), null);
  return rules;
}
const has = (body: string, prop: string) => new RegExp(`(?<![-\\w])${prop}\\s*:`).test(body);

const hex = (v: string) => { const m = v.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i); if (!m) throw new Error(`not a hex colour: ${v}`); return m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1]; };
const lum = (v: string) => {
  const h = hex(v);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const token = (name: string) => { const v = tokenValue(RAW, name); expect(v, `--${name}`).not.toBeNull(); return v!; };

// ---- The loading skeleton on the workspace

describe('loading skeleton', () => {
  const html = read('workspace.html');

  test('it sits in the paste form under the status message, is hidden from screen readers, and holds no text or controls', () => {
    const root = parseHtml(html);
    const skeletons = root.querySelectorAll('.skeleton');
    expect(skeletons).toHaveLength(1);
    const sk = skeletons[0];
    expect(sk.getAttribute('aria-hidden')).toBe('true');
    expect(sk.textContent.trim()).toBe('');
    for (const tag of ['a', 'button', 'input', 'textarea', 'select', 'img']) expect(sk.querySelectorAll(tag), tag).toHaveLength(0);
    expect(root.querySelector('#form')!.querySelectorAll('.skeleton')).toHaveLength(1);
    expect(html.indexOf('id="message"')).toBeLessThan(html.indexOf('class="skeleton"')); // under the status message
  });

  test('the status message stays the live announcement', () => {
    const root = parseHtml(html);
    const message = root.querySelector('#message')!;
    expect(message.getAttribute('role')).toBe('status');
    expect(message.getAttribute('aria-live')).toBe('polite');
    expect(root.querySelector('#text')!.getAttribute('aria-describedby')).toBe('counter note message');
    expect(root.querySelectorAll('[role="status"]').some((e) => e.className.includes('skeleton'))).toBe(false);
  });

  test('the stylesheet shows it only while the form is busy', () => {
    const rules = parseRules(RAW);
    const base = rules.filter((r) => r.selector === '.skeleton' && r.media === null);
    expect(base).toHaveLength(1);
    expect(base[0].body).toMatch(/display:\s*none/);
    // Every rule that could show it is keyed to the busy form.
    const showing = rules.filter((r) => /\.skeleton(?![-\w])/.test(r.selector) && /display:\s*(?!none\b)[a-z]/.test(r.body));
    expect(showing.length).toBeGreaterThan(0);
    for (const r of showing) expect(r.selector, r.selector).toContain('#form[aria-busy="true"]');
  });

  test('it moves only when motion is welcome; with reduced motion it is still', () => {
    const rules = parseRules(RAW);
    const animated = rules.filter((r) => has(r.body, 'animation') || has(r.body, 'animation-name'));
    expect(animated.length).toBeGreaterThan(0); // the shimmer exists
    for (const r of animated) {
      expect(r.media, r.selector).toMatch(/prefers-reduced-motion:\s*no-preference/);
      expect(r.selector).toContain('.skeleton');
    }
    // Outside that block no skeleton rule animates or transitions, so under reduced motion it is a still picture.
    for (const r of rules.filter((r) => r.selector.includes('skeleton') && !/no-preference/.test(r.media ?? ''))) {
      for (const p of ['animation', 'animation-name', 'transition', 'transition-property']) expect(has(r.body, p), `${r.selector} ${p}`).toBe(false);
    }
    // And the reduce block switches off any animation that could still apply.
    expect(CODE).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\{[^}]*animation-duration:\s*\.01ms\s*!important/);
  });

  describe('with the real page script', () => {
    const realFetch = globalThis.fetch;
    let undo: (() => void) | null = null;
    afterEach(() => { undo?.(); undo = null; globalThis.fetch = realFetch; delete (globalThis as any).location; });
    let loads = 0;

    async function open() {
      const page = loadPage(html);
      undo = page.install();
      const pending: ((r: Response) => void)[] = [];
      globalThis.fetch = (() => new Promise<Response>((resolve) => { pending.push(resolve); })) as any;
      (globalThis as any).location = { assign: () => {} };
      await import(`${join(PUBLIC, 'home.js')}?redesign=${++loads}`);
      return { page, pending, form: page.byId('form'), message: page.byId('message') };
    }

    test('while creating, the form is busy (which shows the skeleton) and the status text says it can take up to a minute', async () => {
      const { page, pending, form, message } = await open();
      expect(form.getAttribute('aria-busy')).not.toBe('true'); // nothing is shown before a submit
      page.byId('text').value = 'An announcement';
      const done = form.dispatch('submit', { preventDefault() {} });
      expect(form.getAttribute('aria-busy')).toBe('true');
      expect(message.textContent).toBe('Reading the announcement. This can take up to a minute.');
      pending[0](new Response(JSON.stringify({ error: 'The daily limit has been reached.' }), { status: 429, headers: { 'content-type': 'application/json' } }));
      await done;
      expect(form.getAttribute('aria-busy')).toBe('false'); // the skeleton goes away again
      expect(message.textContent).toBe('The daily limit has been reached.');
      expect(message.className).toContain('error');
    });

    test('an empty submit never shows the skeleton', async () => {
      const { form, message } = await open();
      await form.dispatch('submit', { preventDefault() {} });
      expect(form.getAttribute('aria-busy')).not.toBe('true');
      expect(message.textContent).toBe('Paste an announcement first.');
    });
  });
});

// ---- One header navigation on every page

describe('header navigation', () => {
  const NAV = [['/', 'Home'], ['/workspace', 'Create a brief'], ['/boards/new', 'Boards'], ['/library', 'My library']];
  const f = (value: string | null, quote: string | null, status: string) => ({ value, quote, status });
  const brief = renderBrief({
    id: 'abc123', original_text: 'Lantern Hackathon. Submit by 12 December 2026.', format_version: 2, created_at: '2026-12-01T10:00:00Z',
    fields_json: JSON.stringify({ title: f('Lantern Hackathon', 'Lantern Hackathon', 'verified'), deadline: f('12 December 2026', 'Submit by 12 December 2026.', 'verified') }),
    analysis_json: JSON.stringify({ rules: [], documents: [], fees: { value: null }, unstated: {} }),
  });
  const board = renderBoard({ id: 'board-1', title: 'Campus opportunities', description: '', created_at: 'x', updated_at: 'x' } as any, [], null, Date.UTC(2026, 11, 3));
  // [page, the link marked, how it is marked]
  const pages: [string, string, string | null, string | null][] = [
    ['landing', read('index.html'), '/', 'page'],
    ['workspace', read('workspace.html'), '/workspace', 'page'],
    ['library', read('library.html'), '/library', 'page'],
    ['create a board', renderNewBoard(''), '/boards/new', 'page'],
    ['board', board, '/boards/new', 'true'],
    ['board removed', renderBoardRemoved(), '/boards/new', 'true'],
    ['board not found', renderBoardNotFound(), '/boards/new', 'true'],
    ['brief', brief, null, null],
    ['brief removed', renderRemoved(), null, null],
    ['brief not found', renderNotFound(), null, null],
  ];

  test('every page has the same four links in the same order, with at most the right one marked as current', () => {
    for (const [name, html, href, current] of pages) {
      const root = parseHtml(html);
      const navs = root.querySelectorAll('nav');
      expect(navs, name).toHaveLength(1);
      expect(navs[0].getAttribute('aria-label'), name).toBe('Main navigation');
      const links = navs[0].querySelectorAll('a');
      expect(links.map((a) => [a.href, a.textContent]), name).toEqual(NAV);
      for (const a of links) expect(a.className, name).toBe('nav-link');
      const marked = links.filter((a) => a.getAttribute('aria-current') !== undefined && a.getAttribute('aria-current') !== null);
      expect(marked.map((a) => [a.href, a.getAttribute('aria-current')]), name).toEqual(href === null ? [] : [[href, current]]);
    }
  });

  test('the header markup is identical on the static and the server-made pages, apart from the marked link', () => {
    const header = (html: string) => (html.match(/<header class="site-head">[\s\S]*?<\/header>/)?.[0] ?? '').replace(/ aria-current="[^"]*"/g, '').replace(/\s+/g, ' ').replace(/> </g, '><');
    const reference = header(brief);
    expect(reference).toContain('Main navigation');
    for (const [name, html] of pages) expect(header(html), name).toBe(reference);
  });

  test('the active link has a visible style that is not colour alone', () => {
    const active = parseRules(RAW).filter((r) => /\.nav-link\[aria-current\]/.test(r.selector));
    expect(active.length).toBeGreaterThan(0);
    expect(active.some((r) => /text-decoration:\s*underline/.test(r.body) && /text-decoration-thickness:\s*[2-9]px/.test(r.body))).toBe(true);
  });
});

// ---- Design tokens

describe('design tokens', () => {
  const root = rootTokens(RAW);
  const rootBlock = CODE.match(/:root\s*\{[^{}]*\}/)![0];
  const outside = CODE.replace(rootBlock, '');

  test('every colour is defined once, in :root; rules outside it use tokens only', () => {
    expect(outside.match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/gi)).toBeNull();
    // The check itself must be able to fail.
    expect((outside + '\n.x { color: #123456; }').match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/gi)).not.toBeNull();
  });

  test('success, warning, danger and info each have text, background, border and solid colours, and their text reads on every surface', () => {
    const surfaces = ['surface-page', 'surface-raised', 'surface-sunken'].map(token);
    for (const family of ['success', 'warning', 'danger', 'info']) {
      const [text, bg, , solid] = ['text', 'bg', 'border', 'solid'].map((v) => token(`${family}-${v}`));
      expect(ratio(text, bg), `${family} text on its background`).toBeGreaterThanOrEqual(4.5);
      for (const s of surfaces) expect(ratio(text, s), `${family} text on ${s}`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(token('text-on-solid'), solid), `white on ${family} solid`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(token('text'), bg), `body text on ${family} background`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('neutral text, the accent, focus and control borders meet their contrast floors', () => {
    const surfaces = ['surface-page', 'surface-raised', 'surface-sunken', 'surface-hover', 'surface-selected'];
    for (const t of ['text', 'text-soft', 'text-muted']) for (const s of surfaces) expect(ratio(token(t), token(s)), `${t} on ${s}`).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token('neutral-text'), token('neutral-bg'))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token('accent-text'), token('accent'))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token('accent-text'), token('accent-hover'))).toBeGreaterThanOrEqual(4.5);
    for (const s of ['surface-page', 'surface-raised', 'surface-selected']) {
      expect(ratio(token('border-control'), token(s)), `control border on ${s}`).toBeGreaterThanOrEqual(3);
      expect(ratio(token('border-control-hover'), token(s)), `hover border on ${s}`).toBeGreaterThanOrEqual(3);
      expect(ratio(token('focus'), token(s)), `focus ring on ${s}`).toBeGreaterThanOrEqual(3);
    }
    // Disabled buttons: muted text on the disabled fill still reads.
    expect(ratio(token('text-muted'), token('surface-hover'))).toBeGreaterThanOrEqual(4.5);
  });

  test('every font size is a type-scale token, and the scale keeps the floors (16px body, nothing under 12px)', () => {
    const sizes = [...outside.matchAll(/(?<![-\w])font-size:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(sizes.length).toBeGreaterThan(20);
    for (const v of sizes) expect(v, v).toMatch(/^var\(--text-[\w-]+\)$/);
    const scale = [...root.keys()].filter((k) => k.startsWith('text-') && !/^text-(on-solid|soft|muted)$/.test(k));
    for (const k of scale) {
      const v = tokenValue(RAW, k)!;
      const min = v.match(/^clamp\(\s*([\d.]+)px/)?.[1] ?? v.match(/^([\d.]+)px$/)?.[1];
      expect(min, `--${k}: ${v}`).toBeDefined();
      expect(Number(min), `--${k}`).toBeGreaterThanOrEqual(12);
    }
    expect(token('text-base')).toBe('16px');
    expect(resolveTokens(RAW)).toMatch(/\nbody\s*\{[^}]*font-size:\s*16px/);
  });

  test('depth is one raised level, from a token; other shadows are only inset borders', () => {
    const shadows = [...outside.matchAll(/(?<![-\w])box-shadow:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(shadows).toContain('var(--shadow-raised)');
    for (const v of shadows) expect(v, v).toMatch(/^(var\(--shadow-(raised|none)\)|inset 0 0 0 1px var\(--[\w-]+\))$/);
    expect(CODE).not.toMatch(/gradient|text-shadow/i);
  });

  test('the evidence highlight is used in one place only: verified quotes', () => {
    const uses = parseRules(RAW).filter((r) => r.body.includes('var(--evidence-highlight)'));
    expect(uses.map((r) => r.selector)).toEqual(['.evidence mark']);
    expect(token('evidence-highlight').toLowerCase()).toBe('#e7f5b4');
    // Nothing else may use the same colour under another name.
    const same = [...root.entries()].filter(([k]) => k !== 'evidence-highlight' && /^#/.test(tokenValue(RAW, k) ?? '') && hex(tokenValue(RAW, k)!) === 'e7f5b4');
    expect(same).toEqual([]);
  });

  test('every page keeps one content width and the header has the same width on every page', () => {
    for (const html of [read('index.html'), read('workspace.html'), read('library.html'), renderRemoved(), renderNewBoard('')]) {
      expect(html).toMatch(/<div class="inner bar">/);
    }
    for (const html of [read('library.html'), renderRemoved(), renderNewBoard('')]) expect(html).toMatch(/<main[^>]*class="inner narrow wrap"/);
  });
});
