// Tests for prompt 5 (landing page and interface). STUBBED AI only and a separate temporary database for every app:
// nothing here calls a real model or touches the production database or its daily allowance.
//
// What these are, so the results are not over-read:
//  - "executed": the real createApp and the real browser scripts from public/ run by Bun, on the small stand-in page in
//    tests/fake-dom.ts. That is not a real browser, so none of this says how a page LOOKS, wraps, or feels on a phone.
//  - "source text": a few tests read style.css or index.html as text. They prove what the file says, not how a browser draws it.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app';
import { esc, renderNotFound, renderRemoved } from '../render';
import { loadPage, parseHtml, type El } from './fake-dom';
import { resolveTokens } from './css-tokens';

const PUBLIC = join(import.meta.dir, '..', 'public');
const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'opportunitykit-design-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const EXAMPLE = `Lantern Hackathon (fictional)
Open to current university students or people who graduated in 2026.
Applicants must be at least 18. Design experience is preferred but not required.
Submit a CV and a project idea.
There is a $10 application fee. Submit by 12 December 2026.
Apply at https://example.org/lantern`;
const f = (value: string | null, quote: string | null) => ({ value, quote });
const rule = (o: Record<string, unknown>) => ({ id: 'r1', requirement: 'University student', quote: 'Open to current university students or people who graduated in 2026.', mandatory: true, ambiguous: false, question: 'Are you a current university student?', passing_answer: 'yes', any_group: 'status', ...o });
const REPLY = JSON.stringify({
  title: f('Lantern Hackathon (fictional)', 'Lantern Hackathon (fictional)'),
  organisation: f(null, null),
  type: f('hackathon', 'Hackathon'),
  deadline: f('12 December 2026', 'Submit by 12 December 2026.'),
  application_link: f('https://example.org/lantern', 'Apply at https://example.org/lantern'),
  rules: [
    rule({}),
    rule({ id: 'r2', requirement: 'Graduated in 2026', question: 'Did you graduate in 2026?' }),
    rule({ id: 'r3', requirement: 'At least 18', quote: 'Applicants must be at least 18.', question: 'Are you at least 18 years old?', any_group: null }),
  ],
  documents: [
    { name: 'CV', quote: 'Submit a CV and a project idea.' },
    { name: 'Passport photo', quote: 'a photo that is not in the text' }, // not in the announcement: unverified
  ],
  fees: f('$10 application fee', 'There is a $10 application fee.'),
  unstated: { age: false, location_nationality: true, education: false, experience: false },
});

function makeApp() {
  const db = new Database(join(tmp(), 'test.db'), { create: true });
  let calls = 0;
  const app = createApp({ db, complete: async () => { calls++; return REPLY; }, dailyLimit: 20, publicDir: PUBLIC });
  return { app, db, calls: () => calls };
}
type App = ReturnType<typeof makeApp>['app'];
const get = (app: App, path: string, accept = 'text/html') => app.fetch(new Request(`http://localhost${path}`, { headers: { accept } }));
async function brief() {
  const env = makeApp();
  const res = await env.app.fetch(new Request('http://localhost/api/briefs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: EXAMPLE }) }));
  const created = await res.json() as any;
  return { ...env, id: created.id as string, html: await (await get(env.app, `/r/${created.id}`)).text() };
}
// ---- Stylesheet helpers (source text). They read the CSS rule by rule, so a test can say which rule breaks which requirement.
type Rule = { selector: string; body: string; media: string | null };
function parseRules(css: string): Rule[] {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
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
  walk(code, null);
  return rules;
}
const decls = (body: string, prop: string): string[] => [...body.matchAll(new RegExp(`(?<![-\\w])${prop}\\s*:\\s*([^;]+)`, 'g'))].map((m) => m[1].replace(/\s*!important\s*$/, '').trim());
/** A length in px. clamp() counts as its smallest value. Anything else (vw, %, var()) returns null: it cannot be judged from the text. */
function sizePx(v: string): number | null {
  const clamp = v.match(/^clamp\(\s*([^,]+),/);
  if (clamp) return sizePx(clamp[1].trim());
  const m = v.match(/^(-?[\d.]+)(px|rem|em)$/);
  return m ? parseFloat(m[1]) * (m[2] === 'px' ? 1 : 16) : null;
}
/** No text under 12px anywhere, and every all-caps rule sets its own size so it cannot quietly inherit a small one. */
function smallTextViolations(css: string): string[] {
  const out: string[] = [];
  for (const r of parseRules(css)) {
    for (const v of decls(r.body, 'font-size')) {
      const px = sizePx(v);
      if (px === null) out.push(`${r.selector}: font-size ${v} cannot be checked`);
      else if (px < 12) out.push(`${r.selector}: font-size ${v} is under 12px`);
    }
    if (/text-transform:\s*uppercase/.test(r.body) && decls(r.body, 'font-size').length === 0) out.push(`${r.selector}: all-caps text sets no font-size of its own`);
    if (/(?<![-\w])font:\s*[^;]*?\b(\d+(\.\d+)?)px/.test(r.body)) out.push(`${r.selector}: the font shorthand hides a size from this check`);
  }
  return out;
}
/** Body text is 16px or more at every width, phones included. At least one plain body rule must set it. */
function bodySizeViolations(css: string): string[] {
  const bodies = parseRules(css).filter((r) => r.selector === 'body');
  const sizes = bodies.flatMap((r) => decls(r.body, 'font-size').map((v) => ({ v, px: sizePx(v), media: r.media })));
  const out: string[] = [];
  if (!sizes.some((x) => x.media === null)) out.push('no base body font-size');
  for (const x of sizes) if (x.px === null || x.px < 16) out.push(`body font-size ${x.v}${x.media ? ` inside ${x.media}` : ''} is under 16px`);
  return out;
}
const HIGHLIGHT = '#e7f5b4';
/** Only verified evidence is highlighted. An unverified quote must get no highlight and no highlight or lime colour on its own styling. */
function highlightViolations(css: string): string[] {
  const rules = parseRules(css);
  const out: string[] = [];
  if (!rules.some((r) => /\.evidence mark$/.test(r.selector) && decls(r.body, 'background').some((v) => v.toLowerCase() === HIGHLIGHT))) out.push('the verified-evidence highlight is missing');
  const doubtMark = rules.filter((r) => /\.doubt mark/.test(r.selector));
  if (doubtMark.length === 0) out.push('nothing stops a <mark> inside an unverified quote from being highlighted');
  for (const r of doubtMark) if (!decls(r.body, 'background').every((v) => /^(transparent|none)$/i.test(v)) || decls(r.body, 'background').length === 0) out.push(`${r.selector} must keep the background transparent`);
  const doubt = rules.filter((r) => /\.evidence \.doubt$/.test(r.selector));
  if (doubt.length === 0 || !doubt.some((r) => decls(r.body, 'background').length > 0 && decls(r.body, 'border-left-color').length > 0)) out.push('an unverified quote needs its own background and border colour');
  for (const r of rules.filter((r) => /\.doubt|\.badge\.warn|\.warn-note/.test(r.selector))) if (/#e7f5b4|#d5f36a|#b8dc42|var\(--lime/i.test(r.body)) out.push(`${r.selector} uses the highlight or a lime colour`);
  return out;
}
/** The narrowest phone the layout promises to fit is 360px, with 16px margins. No fixed width may be wider than that (prompt 10
 *  removed the decorative hero ring, which used to be the one clipped exception). */
const PHONE_CONTENT = 360 - 32;
function fixedWidthViolations(css: string): string[] {
  const rules = parseRules(css);
  const out: string[] = [];
  for (const r of rules) {
    for (const prop of ['width', 'min-width', 'flex-basis']) for (const v of decls(r.body, prop)) {
      const px = v.match(/^([\d.]+)px$/);
      if (px && parseFloat(px[1]) > PHONE_CONTENT) out.push(`${r.selector}: ${prop} ${v} is wider than a 360px phone's ${PHONE_CONTENT}px of content`);
    }
    for (const v of decls(r.body, 'grid-template-columns')) for (const m of v.matchAll(/([\d.]+)px/g)) if (parseFloat(m[1]) > PHONE_CONTENT) out.push(`${r.selector}: grid column ${m[0]} is wider than a 360px phone`);
    for (const v of decls(r.body, 'grid-template-columns')) {
      // Columns that are all fixed pixel widths cannot shrink, so together they must fit too.
      if (/^(\s*[\d.]+px\s*)+$/.test(v)) { const total = [...v.matchAll(/([\d.]+)px/g)].reduce((n, m) => n + parseFloat(m[1]), 0); if (total > PHONE_CONTENT) out.push(`${r.selector}: fixed columns add up to ${total}px, wider than a 360px phone`); }
    }
  }
  return out;
}

/** The inside of every "@media <query> { ... }" block, with where it starts and ends in the text. */
function mediaBlocks(code: string, query: RegExp): { start: number; end: number; inner: string }[] {
  const out: { start: number; end: number; inner: string }[] = [];
  for (const m of code.matchAll(/@media[^{]*\{/g)) {
    if (!query.test(m[0])) continue;
    let depth = 1, j = m.index! + m[0].length;
    while (j < code.length && depth > 0) { if (code[j] === '{') depth++; else if (code[j] === '}') depth--; j++; }
    out.push({ start: m.index!, end: j, inner: code.slice(m.index! + m[0].length, j - 1) });
  }
  return out;
}
/** Animation is allowed only inside @media (prefers-reduced-motion: no-preference). Anything else that animates is reported. */
function motionViolations(code: string): string[] {
  let rest = code;
  for (const b of mediaBlocks(code, /prefers-reduced-motion:\s*no-preference/).reverse()) rest = rest.slice(0, b.start) + rest.slice(b.end);
  const out: string[] = [];
  if (/@keyframes/.test(rest)) out.push('@keyframes outside the no-preference block');
  for (const m of rest.matchAll(/(?<![-\w])animation(-name)?\s*:\s*([^;}]+)/g)) if (!/^none$/i.test(m[2].trim())) out.push(`animation outside the no-preference block: ${m[0]}`);
  return out;
}

let loads = 0;
const loadScript = (name: string) => import(`${join(PUBLIC, name)}?design=${++loads}`);

// ---- Landing page

describe('landing page', () => {
  test('the workspace comes in the required order: identity, heading, paste box, count, public warning, actions (source text)', async () => {
    const { app } = makeApp();
    const html = await (await get(app, '/workspace')).text();
    const at = (s: string) => { const i = html.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; };
    const order = [
      'class="brand"', 'Create an opportunity brief', 'id="text"', 'id="counter"', "Briefs are public to anyone with the link.",
      'Create opportunity brief',
    ].map(at); // the "Try an example" button and the footer are checked in their own tests below
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test('the landing page comes in the required order and has no paste form (source text)', async () => {
    const { app } = makeApp();
    const html = await (await get(app, '/')).text();
    const at = (s: string) => { const i = html.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; };
    const order = [
      'class="brand"', 'Paste once. Your whole group knows who can apply.', 'Create an opportunity brief', 'id="how-title"', 'id="why-title"',
      'id="limits-title"', 'id="closing-title"',
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    for (const gone of ['id="text"', 'id="form"', 'id="counter"', 'id="submit"', '<form', '<textarea']) expect(html, gone).not.toContain(gone);
  });

  test('the limitations section keeps the honesty statements (source text)', async () => {
    const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8');
    // The redesign moved these into "Privacy and limitations" and reworded them; each statement is still required.
    for (const s of ['AI can make mistakes.', 'Missing details are not invented.', 'Source evidence is not independent verification.', 'Briefs are public to anyone with the link.', 'does not verify announcements with their organisers']) expect(html).toContain(s);
  });

  // The fictional Lantern example was removed from the landing page on purpose. These two tests used to cover it; they now guard
  // what is still true without it: no pretend brief, and no highlighted text outside a real brief's verified evidence.
  test('the landing page has no fictional example and no highlighted text', () => {
    const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8');
    const root = parseHtml(html);
    expect(root.querySelectorAll('.demo')).toHaveLength(0);
    expect(root.querySelectorAll('mark')).toHaveLength(0); // a highlight means "verified quote" and exists only on a real brief
    expect(root.querySelectorAll('blockquote')).toHaveLength(0);
    for (const gone of ['Fictional example', 'Lantern']) expect(html, gone).not.toContain(gone);
  });

  test('the landing page and workspace carry nothing that could create a brief, call anything or store anything except the workspace form', () => {
    const landing = parseHtml(readFileSync(join(PUBLIC, 'index.html'), 'utf8'));
    for (const tag of ['form', 'button', 'input', 'textarea', 'script', 'img', 'iframe']) expect(landing.querySelectorAll(tag).length, tag).toBe(0);
    const workspace = parseHtml(readFileSync(join(PUBLIC, 'workspace.html'), 'utf8'));
    for (const tag of ['img', 'iframe']) expect(workspace.querySelectorAll(tag).length, tag).toBe(0);
    expect(workspace.querySelectorAll('button')).toHaveLength(1); // only the submit button
  });

  test('loading the workspace makes no request, and the page loads only its own script and stylesheet', async () => {
    const { app, calls } = makeApp();
    const html = await (await get(app, '/workspace')).text();
    const page = loadPage(html);
    const undo = page.install();
    const realFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (() => { requests++; return Promise.reject(new Error('no request expected')); }) as any;
    try { await loadScript('home.js'); } finally { globalThis.fetch = realFetch; undo(); }
    expect(requests).toBe(0);
    expect(calls()).toBe(0); // no AI call, so no daily allowance used
    expect([...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1])).toEqual(['/home.js']);
    expect([...html.matchAll(/<link[^>]*href="([^"]+)"/g)].map((m) => m[1])).toEqual(['/style.css']);
    expect(html).not.toMatch(/<img|<iframe|https?:\/\/[^"\s]*\.(png|jpe?g|gif|svg|woff2?)/i);
  });

  test('loading the landing page runs no script and makes no request: it uses no AI, no records and no allowance', async () => {
    const { app, db, calls } = makeApp();
    const before = (db.query('SELECT name FROM sqlite_master').all() as { name: string }[]).map((r) => r.name).sort();
    const res = await get(app, '/');
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).not.toMatch(/<script/i); // nothing to run, so nothing can call anything
    expect([...html.matchAll(/<link[^>]*href="([^"]+)"/g)].map((m) => m[1])).toEqual(['/style.css']);
    expect(html).not.toMatch(/<img|<iframe|<form|<button|<input|<textarea|https?:\/\/[^"\s]*\.(png|jpe?g|gif|svg|woff2?)/i);
    expect(calls()).toBe(0); // the stubbed AI was never asked
    const tables = (db.query('SELECT name FROM sqlite_master').all() as { name: string }[]).map((r) => r.name).sort();
    expect(tables).toEqual(before); // serving it created nothing
    for (const t of tables.filter((n) => !n.startsWith('sqlite_'))) expect((db.query(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number }).n, t).toBe(0);
  });
});

// ---- Brief page

describe('brief page markup', () => {
  test('a verified quote is highlighted (<mark>) and an unverified one is not', async () => {
    const { html } = await brief();
    const root = parseHtml(html);
    const marks = root.querySelectorAll('mark');
    expect(marks.length).toBeGreaterThan(0);
    for (const m of marks) expect(m.parent!.tagName, 'a highlight is always inside a quote').toBe('BLOCKQUOTE');
    const doubts = root.querySelectorAll('blockquote.doubt');
    expect(doubts.length).toBeGreaterThan(0); // the passport-photo document
    for (const d of doubts) expect(d.querySelectorAll('mark').length).toBe(0);
    expect(doubts.some((d) => d.textContent === 'a photo that is not in the text')).toBe(true);
  });

  test('the highlighted deadline quote is shown exactly as stored, and the status labels are still there', async () => {
    const { html } = await brief();
    const deadline = parseHtml(html).querySelector('#f-deadline')!.parent!;
    expect(deadline.querySelector('blockquote mark')!.textContent).toBe('Submit by 12 December 2026.');
    expect(deadline.textContent).toContain('Quote found');
    expect(html).toContain('Unverified');
    expect(html).toContain('Not stated');
    expect(html).toContain('Made from user-pasted text. Not verified with the organiser.');
    expect(html).toContain('Based on AI-read requirements. Check the original announcement.');
  });

  test('quote markup cannot be broken by the quote text', () => {
    expect(esc('"quoted" & <b>bold</b>')).toBe('&quot;quoted&quot; &amp; &lt;b&gt;bold&lt;/b&gt;');
  });

  test('one h1, and every section with a label points at a real h2', async () => {
    const { html } = await brief();
    const root = parseHtml(html);
    expect(root.querySelectorAll('h1').length).toBe(1);
    const sections = root.querySelectorAll('section');
    expect(sections.length).toBeGreaterThan(5);
    for (const s of sections) {
      const id = s.getAttribute('aria-labelledby');
      expect(id, `section ${s.className} has no aria-labelledby`).toBeTruthy();
      const heading = root.querySelector(`#${id}`);
      expect(heading?.tagName, id!).toBe('H2');
    }
    // Share and eligibility now have headings of their own.
    expect(root.querySelector('#f-share')!.textContent).toBe('Share this brief');
    expect(root.querySelector('#f-check')!.textContent).toBe('Eligibility check');
  });

  test('title, organisation and type are one description list; the title is the h1 and keeps its label and status', async () => {
    const { html } = await brief();
    const root = parseHtml(html);
    const dl = root.querySelector('dl.brief-head')!;
    expect(dl.querySelectorAll('dt').map((d) => d.id)).toEqual(['f-title', 'f-organisation', 'f-type']);
    expect(dl.querySelectorAll('dt').map((d) => d.textContent)).toEqual(['Title', 'Organisation', 'Type']);
    expect(dl.querySelectorAll('dd').length).toBe(3);
    const h1 = root.querySelector('h1')!;
    expect(h1.parent!.tagName).toBe('DD');
    expect(h1.textContent).toBe('Lantern Hackathon (fictional)');
    expect(dl.querySelector('dd')!.textContent).toContain('Quote found'); // the status stays beside the title
    expect(root.querySelector('#f-title')!.className).toBe('label sr-only'); // read aloud, because the heading is the title
    expect(root.querySelector('#f-organisation')!.className).toBe('label'); // shown
  });

  test('a brief with no title still has one h1, and the title label is shown with "Not stated"', async () => {
    const env = makeApp();
    const noTitle = { ...JSON.parse(REPLY), title: { value: null, quote: null } };
    const env2 = createApp({ db: env.db, complete: async () => JSON.stringify(noTitle), dailyLimit: 20, publicDir: PUBLIC });
    const res = await env2.fetch(new Request('http://localhost/api/briefs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: EXAMPLE }) }));
    const created = await res.json() as any;
    const html = await (await get(env2, `/r/${created.id}`)).text();
    const root = parseHtml(html);
    expect(root.querySelectorAll('h1').length).toBe(1);
    expect(root.querySelector('#f-title')!.className).toBe('label');
    expect(root.querySelector('#f-title')!.parent!.textContent).toContain('Not stated');
  });

  test('the page says a found quote does not prove the reading is right, and keeps every verification label', async () => {
    const { html } = await brief();
    expect(html).toContain('A found quote only shows that the words appear in the announcement. It does not prove they were read correctly');
    for (const label of ['Quote found', 'Unverified', 'Not stated', 'Based on AI-read requirements. Check the original announcement.']) expect(html).toContain(label);
  });

  test('removed and not-found pages use the same page style, with a way back', async () => {
    const { app } = await brief();
    const missing = await get(app, '/r/not-a-brief');
    expect(missing.status).toBe(404);
    const pages = [[await missing.text(), 'Brief not found'], [renderRemoved(), 'Brief removed'], [renderNotFound(), 'Brief not found']];
    for (const [html, heading] of pages) {
      expect(html).toContain(`<h1>${heading}</h1>`);
      expect(html).toContain('href="/style.css"');
      expect(parseHtml(html).querySelectorAll('a').some((a) => a.href === '/')).toBe(true);
    }
    expect(renderRemoved()).toContain('This brief was removed.');
  });
});

// ---- Eligibility: progress, focus, result

describe('Can I apply? (the real script on the stand-in page)', () => {
  let undo: (() => void) | null = null;
  afterEach(() => { undo?.(); undo = null; });
  async function open() {
    const { html, id } = await brief();
    const page = loadPage(html, { path: `/r/${id}` });
    undo = page.install();
    await loadScript('check.js');
    return { page, qs: page.$$('.q'), progress: () => page.byId('progress').textContent };
  }
  const focusedAnywhere = (page: ReturnType<typeof loadPage>) => {
    const walk = (n: El): El[] => [n, ...n.children.flatMap(walk)];
    return walk(page.root).filter((e) => e.focused);
  };

  test('progress starts at 0, counts answers, and goes back to 0 on Start over; no answer is required', async () => {
    const { page, qs, progress } = await open();
    expect(progress()).toBe('0 of 3 answered');
    page.answer(qs[0], 'yes');
    expect(progress()).toBe('1 of 3 answered');
    page.answer(qs[2], 'unsure');
    expect(progress()).toBe('2 of 3 answered');
    page.answer(qs[0], 'no'); // changing an answer does not count twice
    expect(progress()).toBe('2 of 3 answered');
    page.click('see-result'); // a result with only some answered is still allowed
    expect(page.byId('result').textContent).toContain('Need to confirm');
    page.click('start-over');
    expect(progress()).toBe('0 of 3 answered');
  });

  test('the progress line is a polite live region', async () => {
    const { page } = await open();
    expect(page.byId('progress').getAttribute('role')).toBe('status');
    expect(page.byId('progress').getAttribute('aria-live')).toBe('polite');
  });

  test('focus never moves while answering; it moves to the result only after "See my result"', async () => {
    const { page, qs } = await open();
    for (const [i, v] of [[0, 'yes'], [1, 'no'], [2, 'yes']] as const) page.answer(qs[i], v);
    expect(focusedAnywhere(page).length).toBe(0);
    page.click('see-result');
    const focused = focusedAnywhere(page);
    expect(focused.length).toBe(1);
    expect(focused[0].id).toBe('result');
    expect(page.byId('result').getAttribute('aria-live')).toBe('polite');
  });

  test('the result carries a class for its colour and text for its meaning, and each answer control is a native radio', async () => {
    const { page, qs } = await open();
    page.answer(qs[0], 'yes'); page.answer(qs[2], 'yes');
    page.click('see-result');
    const label = page.byId('result').querySelector('h3')!;
    expect(label.className).toBe('result-label meets');
    expect(label.textContent).toBe('You meet the stated requirements');
    for (const li of qs) {
      expect(li.querySelector('.answers')!.getAttribute('role')).toBe('radiogroup');
      expect(li.querySelectorAll('.answers input').every((r) => r.type === 'radio')).toBe(true);
    }
    page.answer(qs[2], 'no');
    page.click('see-result');
    expect(page.byId('result').querySelector('h3')!.className).toBe('result-label not_eligible');
  });

  test('a verified quote in the result is highlighted and an unverified one is not', async () => {
    const { page, qs } = await open();
    page.answer(qs[0], 'unsure');
    page.click('see-result');
    expect(page.byId('result').querySelectorAll('blockquote mark').length).toBeGreaterThan(0);
    expect(page.byId('result').textContent).toContain('Quote found');
  });
});

// ---- Stylesheet (source text: it proves what the file says, not how a browser draws it)

describe('stylesheet', () => {
  // Prompt 10: sizes and colours are tokens (var(--name)), so the checks read each token's declared value.
  const css = resolveTokens(readFileSync(join(PUBLIC, 'style.css'), 'utf8'));
  const code = css.replace(/\/\*[\s\S]*?\*\//g, ''); // without comments
  const vars = Object.fromEntries([...css.matchAll(/--([\w-]+):\s*#([0-9a-f]{3}|[0-9a-f]{6})\s*;/gi)].map((m) => [m[1], '#' + (m[2].length === 3 ? [...m[2]].map((c) => c + c).join('') : m[2]).toLowerCase()]));
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(vars[a]), lum(vars[b])].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const contrastHex = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

  test('the palette is exactly the redesign palette', () => {
    expect(vars).toMatchObject({
      ink: '#111c2d', 'ink-soft': '#26364b', muted: '#566073', paper: '#f5f2ea', white: '#ffffff', line: '#e4e6e9', 'line-strong': '#7d8697',
      lime: '#d5f36a', 'lime-dark': '#b8dc42', blue: '#315de8', 'blue-soft': '#edf1ff', green: '#16794a', 'green-soft': '#eaf6ef',
      amber: '#9b5c13', 'amber-soft': '#fff4df', red: '#b42335', 'red-soft': '#fff0f0',
    });
  });

  test('text pairs meet WCAG AA 4.5:1', () => {
    const text: [string, string][] = [
      ['ink', 'white'], ['ink', 'paper'], ['ink-soft', 'paper'], ['ink', 'lime'], ['ink', 'lime-dark'], ['lime', 'ink'], ['white', 'ink'],
      ['blue', 'white'], ['blue', 'paper'], ['white', 'blue'], ['blue', 'blue-soft'], ['muted', 'white'],
      ['green', 'white'], ['green', 'green-soft'], ['white', 'green'], ['amber', 'white'], ['amber', 'amber-soft'], ['white', 'amber'],
      ['red', 'white'], ['red', 'red-soft'], ['white', 'red'], ['ink', 'green-soft'], ['ink', 'amber-soft'], ['ink', 'red-soft'],
    ];
    for (const [fg, bg] of text) expect(ratio(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  // Kept at the original thresholds: the redesign misses both, so these fail until the stylesheet is corrected (see the report).
  test('muted text on the paper and tinted backgrounds meets 4.5:1', () => {
    for (const bg of ['paper', 'white']) expect(ratio('muted', bg), `muted on ${bg}`).toBeGreaterThanOrEqual(4.5);
    expect(contrastHex('#566073', '#eae7de'), 'muted on the tinted band and side panel').toBeGreaterThanOrEqual(4.5);
  });
  test('control borders meet 3:1 against the surface they sit on', () => {
    for (const bg of ['white', 'paper']) expect(ratio('line-strong', bg), `line-strong on ${bg}`).toBeGreaterThanOrEqual(3);
    expect(contrastHex('#7d8697', '#fbfcfd'), 'line-strong on the text box').toBeGreaterThanOrEqual(3);
    expect(contrastHex('#5f6879', '#ffffff'), 'hover border of the alternative button').toBeGreaterThanOrEqual(3);
  });

  test('no external files, web fonts, gradients or emoji', () => {
    // text-transform is no longer banned (the redesign uses short all-caps labels); the next two tests hold those labels to a size.
    expect(css).not.toMatch(/@import|url\(|@font-face|gradient|https?:\/\//i);
    expect(css).toMatch(/--serif:[^;]*serif/); // source text has its own family
    expect(css).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}]/u);
  });

  test('body text is at least 16px at every width, phones included', () => {
    expect(bodySizeViolations(css)).toEqual([]);
    // The check itself must be able to fail: the old 15px rule, and a phone-only 14px rule, are both caught.
    expect(bodySizeViolations(css.replace(/(body\s*\{[^}]*font-size:\s*)16px/, '$115px'))).not.toEqual([]);
    expect(bodySizeViolations(css + '\n@media (max-width: 520px) { body { font-size: 14px; } }')).not.toEqual([]);
  });

  test('no text anywhere is under 12px, and all-caps labels are at least 12px and set their own size', () => {
    expect(smallTextViolations(css)).toEqual([]);
    // The check itself must be able to fail: an 11px caps label (what the redesign shipped), a 10px badge and a caps rule with no size.
    expect(smallTextViolations(css + '\n.x { text-transform: uppercase; font-size: 11px; }')).not.toEqual([]);
    expect(smallTextViolations(css + '\n.y { font-size: 10px; }')).not.toEqual([]);
    expect(smallTextViolations(css + '\n.z { text-transform: uppercase; }')).not.toEqual([]);
  });

  test('the all-caps labels on the real pages are short', async () => {
    const caps = new Set(parseRules(css).filter((r) => /text-transform:\s*uppercase/.test(r.body)).flatMap((r) => [...r.selector.matchAll(/\.([a-z][\w-]*)/gi)].map((m) => m[1])));
    expect(caps.size).toBeGreaterThan(0);
    const { html } = await brief();
    for (const page of [readFileSync(join(PUBLIC, 'index.html'), 'utf8'), readFileSync(join(PUBLIC, 'workspace.html'), 'utf8'), html]) {
      for (const el of [...caps].flatMap((c) => parseHtml(page).querySelectorAll(`.${c}`))) expect(el.textContent.length, el.textContent).toBeLessThanOrEqual(40);
    }
  });

  // Prompt 10 replaced "no keyframe animations at all" (the skeleton shimmer is one). Still strict: an animation may exist only
  // inside the prefers-reduced-motion: no-preference block, so there is none when reduced motion is asked for, and the reduce
  // block still switches every transition and animation off.
  test('animation exists only inside the no-preference block, none under reduced motion, and every transition is switched off on request', () => {
    expect(motionViolations(code)).toEqual([]);
    expect(code).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\{[^}]*transition-duration:\s*\.01ms\s*!important/);
    expect(code).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\{[^}]*animation-duration:\s*\.01ms\s*!important/);
    // The check itself must be able to fail: an animation or keyframes outside the block, or one inside the reduce block.
    expect(motionViolations(code + '\n.x { animation: spin 1s infinite; }')).not.toEqual([]);
    expect(motionViolations(code + '\n.x { animation-name: spin; }')).not.toEqual([]);
    expect(motionViolations(code + '\n@keyframes spin { to { opacity: 0; } }')).not.toEqual([]);
    expect(motionViolations(code + '\n@media (prefers-reduced-motion: reduce) { .x { animation: spin 1s; } }')).not.toEqual([]);
    expect(motionViolations(code + '\n@media (min-width: 1px) { @keyframes spin { to { opacity: 0; } } }')).not.toEqual([]);
  });

  test('buttons are at least 44px tall', () => {
    expect(css).toMatch(/\.btn\s*\{[^}]*min-height:\s*(4[4-9]|[5-9]\d)px/);
  });

  test('answer choices are at least 44px tall', () => {
    expect(css).toMatch(/\.choice\s*\{[^}]*min-height:\s*(4[4-9]|[5-9]\d)px/);
  });
  test('the "source quote" toggle is at least 44px tall and its text at least 14px', () => {
    expect(css).toMatch(/\.q-quote summary[^{]*\{[^}]*min-height:\s*(4[4-9]|[5-9]\d)px/);
    expect(css).toMatch(/\.q-quote\s*\{[^}]*font-size:\s*(1[4-9]|[2-9]\d)px/);
  });
});

// ---- Website: routes, shared frame, links and resources (prompt 6)
// Executed: the real createApp serving the real files. Source text: the HTML and CSS are read as text. Neither says how a page LOOKS.

describe('website routes', () => {
  const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  const exactHeaders = (r: Response, label: string) => {
    expect(r.headers.get('content-security-policy'), label).toBe(CSP);
    expect(r.headers.get('x-content-type-options'), label).toBe('nosniff');
    expect(r.headers.get('referrer-policy'), label).toBe('no-referrer');
  };

  test('"/" is the landing page, "/workspace" is the workspace, and each carries the exact security headers', async () => {
    const { app } = makeApp();
    const landing = await get(app, '/');
    const workspace = await get(app, '/workspace');
    expect(landing.status).toBe(200);
    expect(workspace.status).toBe(200);
    expect(landing.headers.get('content-type')).toContain('text/html');
    expect(workspace.headers.get('content-type')).toContain('text/html');
    exactHeaders(landing, '/');
    exactHeaders(workspace, '/workspace');
    expect(await landing.text()).toContain('id="headline"');
    expect(await workspace.text()).toContain('id="workspace-title"');
  });

  test('"/app" is a permanent redirect to "/workspace", with the same headers; only GET is redirected', async () => {
    const { app } = makeApp();
    const res = await app.fetch(new Request('http://localhost/app', { redirect: 'manual' }));
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe('/workspace');
    exactHeaders(res, '/app');
    expect(await res.text()).toBe('');
    const post = await app.fetch(new Request('http://localhost/app', { method: 'POST' }));
    expect(post.status).toBe(404);
    expect((await get(app, '/app/')).status).toBe(404); // no other spelling is invented
    expect((await get(app, '/workspace/')).status).toBe(404);
  });

  test('existing brief links, the removed page and the not-found page still work and carry the exact headers', async () => {
    const { app, id } = await brief();
    const ok = await get(app, `/r/${id}`);
    expect(ok.status).toBe(200);
    exactHeaders(ok, `/r/${id}`);
    const json = await get(app, `/r/${id}`, 'application/json');
    expect(json.status).toBe(200);
    const missing = await get(app, '/r/not-a-brief');
    expect(missing.status).toBe(404);
    exactHeaders(missing, '/r/not-a-brief');
  });

  test('visiting the landing page or the workspace creates nothing and spends no allowance', async () => {
    const { app, calls } = makeApp();
    await get(app, '/');
    await get(app, '/workspace');
    await app.fetch(new Request('http://localhost/app', { redirect: 'manual' }));
    expect(calls()).toBe(0);
    const status = await (await get(app, '/api/status', 'application/json')).json() as any;
    expect(status.usedToday).toBe(0);
  });
});

describe('website pages', () => {
  const read = (name: string) => readFileSync(join(PUBLIC, name), 'utf8');
  const hrefs = (html: string) => [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)].map((m) => m[1]);
  const headings = (html: string) => [...html.matchAll(/<h([1-6])\b/g)].map((m) => Number(m[1]));
  const FORM_IDS = ['form', 'text', 'counter', 'note', 'submit', 'message'];

  test('the landing page has one h1, no skipped heading levels, and unique ids', () => {
    const html = read('index.html');
    const h = headings(html);
    expect(h.filter((n) => n === 1)).toHaveLength(1);
    expect(h[0]).toBe(1);
    h.forEach((n, i) => { if (i > 0) expect(n - h[i - 1], `heading ${i}`).toBeLessThanOrEqual(1); });
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    // Every in-page link and aria-labelledby points at something that exists.
    for (const href of hrefs(html).filter((x) => x.startsWith('#'))) expect(ids, href).toContain(href.slice(1));
    for (const m of html.matchAll(/aria-labelledby="([^"]+)"/g)) expect(ids, m[1]).toContain(m[1]);
  });

  test('every call to action on the landing page goes to "/workspace", and nothing links to the old "/app"', () => {
    const html = read('index.html');
    const root = parseHtml(html);
    const buttons = root.querySelectorAll('a').filter((a) => /\bbtn\b/.test(a.className));
    // Prompt 10: the header's "Create a brief" is one of the four navigation links, not a button; it must still go to "/workspace".
    expect(buttons.map((a) => a.textContent).sort()).toEqual(['Create a brief', 'Create an opportunity brief']);
    for (const a of buttons) expect(a.href, a.textContent).toBe('/workspace');
    const navCreate = root.querySelectorAll('a.nav-link').filter((a) => a.textContent === 'Create a brief');
    expect(navCreate.map((a) => a.href)).toEqual(['/workspace']);
    expect(hrefs(html)).toContain('/workspace');
    for (const page of ['index.html', 'workspace.html']) expect(read(page), page).not.toContain('href="/app"');
    expect(readFileSync(join(import.meta.dir, '..', 'render.ts'), 'utf8')).not.toContain('href="/app"');
  });

  test('the landing page has the required sections, the headline, the supporting text and the note', () => {
    const html = read('index.html');
    for (const s of [
      'Paste once. Your whole group knows who can apply.',
      'Turn long opportunity announcements into clear, shareable briefs.', // prompt 10: the first screen has one sentence
      'No account required. Create a brief and share its link with your group.',
      'How it works', 'Why OpportunityKit', 'Privacy and limitations',
      'Quote found', 'Not stated',
      'It does not guarantee that the extracted detail is correct.', 'Briefs are public to anyone with the link.',
    ]) expect(html, s).toContain(s);
  });

  test('the landing page explains the evidence labels in words, and shows no highlighted or unverified quote', () => {
    const html = read('index.html');
    for (const s of ['Quote found', 'Not stated']) expect(html, s).toContain(s);
    const root = parseHtml(html);
    expect(root.querySelectorAll('mark')).toHaveLength(0);
    expect(root.querySelectorAll('blockquote.doubt')).toHaveLength(0);
  });

  test('the workspace keeps every id the page script needs, with the label, the description and the single script', () => {
    const html = read('workspace.html');
    const root = parseHtml(html);
    for (const id of FORM_IDS) expect(root.querySelectorAll(`#${id}`), id).toHaveLength(1);
    expect(root.querySelector('#form')!.tagName).toBe('FORM');
    expect(root.querySelector('#text')!.tagName).toBe('TEXTAREA');
    expect(root.querySelector('#submit')!.getAttribute('type')).toBe('submit');
    expect(root.querySelector('#message')!.getAttribute('role')).toBe('status');
    expect(root.querySelector('#message')!.getAttribute('aria-live')).toBe('polite');
    expect(root.querySelector('#text')!.getAttribute('aria-describedby')).toBe('counter note message');
    expect(html).toContain('<label class="label" for="text">');
    expect(headings(html).filter((n) => n === 1)).toHaveLength(1);
    expect([...html.matchAll(/<script[^>]*>/g)].map((m) => m[0])).toEqual(['<script type="module" src="/home.js">']);
  });

  test('the workspace has no "Try an example" button and no example text (removed on purpose)', () => {
    const html = read('workspace.html');
    expect(parseHtml(html).querySelectorAll('#example')).toHaveLength(0);
    for (const gone of ['Try an example', 'Lantern']) expect(html, gone).not.toContain(gone);
  });

  test('every page shares the same frame: header with the brand and a main landmark; the generated pages also have the footer', async () => {
    // The landing page and workspace have no skip link and no footer, and the footer links are not required there: removed on purpose.
    const { app, id } = await brief();
    const pages: [string, string, boolean][] = [
      ['/', read('index.html'), false], ['/workspace', read('workspace.html'), false], [`/r/${id}`, await (await get(app, `/r/${id}`)).text(), true],
      ['/r/none', await (await get(app, '/r/none')).text(), true], ['removed', renderRemoved(), true],
    ];
    for (const [name, html, generated] of pages) {
      expect(html, name).toContain('class="site-head"');
      expect(html, name).toMatch(/<a class="brand" href="\/">OpportunityKit<\/a>/);
      expect(html, name).toMatch(/<main[^>]*\bid="main"/);
      expect([...html.matchAll(/<main\b/g)], name).toHaveLength(1);
      if (generated) {
        expect(html, name).toContain('class="site-foot"');
        expect(parseHtml(html).querySelectorAll('a.foot-link').map((a) => a.href), name).toEqual(['/workspace']);
      }
    }
  });

  test('brief, removed and not-found pages send people to the workspace to make a new brief', async () => {
    const { app, id } = await brief();
    const briefHtml = await (await get(app, `/r/${id}`)).text();
    expect(hrefs(briefHtml)).toContain('/workspace');
    expect(briefHtml).toContain('Got another opportunity? Create a brief.');
    for (const html of [renderRemoved(), renderNotFound(), await (await get(app, '/r/missing')).text()]) {
      const links = parseHtml(html).querySelectorAll('a').filter((a) => a.textContent === 'Create a new brief');
      expect(links).toHaveLength(1);
      expect(links[0].href).toBe('/workspace');
    }
  });

  test('no page loads anything from outside, and none has an inline script, inline style or event handler', async () => {
    const { app, id } = await brief();
    const pages: [string, string][] = [
      ['index', read('index.html')], ['workspace', read('workspace.html')], ['brief', await (await get(app, `/r/${id}`)).text()],
      ['not found', renderNotFound()], ['removed', renderRemoved()],
    ];
    for (const [name, html] of pages) {
      for (const m of html.matchAll(/<(?:script|link|img|iframe|source|video|audio)\b[^>]*\b(?:src|href)="([^"]*)"/g)) expect(m[1], `${name}: ${m[0]}`).toMatch(/^\/[a-z-]+\.(js|css)$/);
      expect(html, name).not.toMatch(/<style\b|\sstyle=|\son[a-z]+\s*=|<script(?![^>]*\ssrc=)/i);
      expect(html, name).not.toMatch(/fonts\.googleapis|fonts\.gstatic|cdn\.|unpkg|jsdelivr/i);
    }
  });
});

describe('website stylesheet', () => {
  const css = resolveTokens(readFileSync(join(PUBLIC, 'style.css'), 'utf8')); // token values, as in 'stylesheet' above
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const vars = Object.fromEntries([...css.matchAll(/--([\w-]+):\s*#([0-9a-f]{3}|[0-9a-f]{6})\s*;/gi)].map((m) => [m[1], '#' + (m[2].length === 3 ? [...m[2]].map((c) => c + c).join('') : m[2]).toLowerCase()]));
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(vars[a]), lum(vars[b])].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

  test('verified evidence is highlighted readably, and an unverified quote can never get that highlight (stylesheet)', () => {
    // The redesign uses lime as a brand colour, so yellow-only-for-evidence is gone. What stays strict: the highlight belongs to verified evidence alone.
    expect(highlightViolations(css)).toEqual([]);
    vars.highlight = HIGHLIGHT;
    expect(ratio('ink', 'highlight')).toBeGreaterThanOrEqual(4.5);
    expect(code).toMatch(/\.evidence mark\s*\{[^}]*color:\s*inherit/);
    // The check itself must be able to fail on each way an unverified quote could end up looking verified.
    expect(highlightViolations(css.replace(/(\.evidence \.doubt mark\s*\{[^}]*background:\s*)transparent/, `$1${HIGHLIGHT}`))).not.toEqual([]);
    expect(highlightViolations(css.replace(/\.evidence \.doubt mark\s*\{[^}]*\}/, ''))).not.toEqual([]);
    expect(highlightViolations(css.replace(/(\.evidence \.doubt\s*\{[^}]*background:\s*)#fff4df/, '$1var(--lime)'))).not.toEqual([]);
    // Prompt 10: the unverified background is a token now, so pointing the token itself at the highlight must be caught too.
    expect(highlightViolations(resolveTokens(readFileSync(join(PUBLIC, 'style.css'), 'utf8').replace(/--warning-bg:[^;]*;/, `--warning-bg: ${HIGHLIGHT};`)))).not.toEqual([]);
    expect(highlightViolations(css + '\n.badge.warn { background: #d5f36a; }')).not.toEqual([]);
  });

  test('on a real brief, only a quote with the "Quote found" label is highlighted and every unverified quote is plain with the "Unverified" label', async () => {
    const { html, id, app } = await brief();
    const root = parseHtml(html);
    const figures = root.querySelectorAll('figure.evidence');
    expect(figures.length).toBeGreaterThan(5);
    for (const fig of figures) {
      const marked = fig.querySelectorAll('mark').length > 0;
      const caption = fig.querySelector('figcaption')!.textContent;
      const unverified = fig.querySelectorAll('blockquote.doubt').length > 0 || /Unverified/.test(caption);
      expect(marked && unverified, `an unverified quote is highlighted: ${fig.textContent}`).toBe(false);
      if (marked) expect(caption).toContain('Quote found');
      if (unverified) expect(caption).toContain('Unverified');
    }
    expect(root.querySelectorAll('mark').length).toBeGreaterThan(0);
    // A stored unverified status, or one that is unknown or missing, is never shown highlighted.
    for (const status of ['unverified', 'bogus', undefined]) {
      const row = { id: 'x', original_text: 't', created_at: '2026-01-01T00:00:00Z', format_version: 1, analysis_json: null,
        fields_json: JSON.stringify({ deadline: { value: '1 May', quote: 'not in the text', status } }) };
      const out = parseHtml((await import('../render')).renderBrief(row));
      expect(out.querySelectorAll('mark'), `status ${status}`).toHaveLength(0);
    }
    void id; void app;
  });

  test('the colour pairs the frame uses meet WCAG AA 4.5:1', () => {
    for (const [fg, bg] of [['white', 'ink'], ['ink', 'white'], ['ink', 'paper'], ['green', 'green-soft'], ['amber', 'amber-soft'], ['red', 'red-soft']] as const) {
      expect(ratio(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('links and buttons in the header are at least 44px tall on wide screens', () => {
    for (const sel of ['\\.site-head \\.bar', '\\.site-head \\.nav-link']) { // prompt 10: every header link is a .nav-link (no .nav-cta)
      expect(css, sel).toMatch(new RegExp(`${sel}\\s*\\{[^}]*min-height:\\s*(4[4-9]|[5-9]\\d)px`));
    }
  });

  test('header links are at least 44px tall on phones too', () => {
    const phone = code.slice(code.indexOf('@media (max-width: 760px) {\n  .site-head'));
    for (const sel of ['\\.site-head \\.nav-link']) { // prompt 10: every header link is a .nav-link (no .nav-cta)
      expect(phone, sel).toMatch(new RegExp(`${sel}\\s*\\{[^}]*min-height:\\s*(4[4-9]|[5-9]\\d)px`));
    }
  });
  test('footer links are at least 44px tall', () => {
    expect(css).toMatch(/\.(foot-nav a|foot-link)[^{]*\{[^}]*min-height:\s*(4[4-9]|[5-9]\d)px/);
  });

  test('the layout switches at documented widths', () => {
    const widths = [...css.matchAll(/@media \(max-width:\s*(\d+)px\)/g)].map((m) => m[1]);
    expect([...new Set(widths)]).toEqual(['760', '520']);
  });

  test('no fixed width is wider than a 360px phone, with no exceptions', () => {
    // Original: expect(code).not.toMatch(/\bwidth:\s*\d{3,}px|min-width:\s*\d{3,}px/) (no fixed width of 100px or more at all).
    // A fixed width is fine when it fits (the 240px submit button); what is not fine is one that cannot fit and so scrolls the page.
    // This reads the stylesheet only. The page at 360px is measured for real by tests/browser-check.mjs, which needs a browser.
    expect(fixedWidthViolations(css)).toEqual([]);
    expect(fixedWidthViolations(css + '\n.wide { min-width: 400px; }')).not.toEqual([]);
    expect(fixedWidthViolations(css + '\n.paste textarea { width: 340px; }')).not.toEqual([]);
    expect(fixedWidthViolations(css + '\n.grid { grid-template-columns: 200px 200px; }')).not.toEqual([]); // each column fits, but together they do not
    expect(fixedWidthViolations(css + '\n.grid { grid-template-columns: 100px 100px; }')).toEqual([]);
    expect(fixedWidthViolations(css + '\n.hero::after { width: 480px; }')).not.toEqual([]); // the old ring's width is no longer excused
  });

  test('a skip link, if the stylesheet styles one, is off-screen until it has focus', () => {
    // No page has a skip link any more (removed on purpose). The leftover .skip-link rule must still never show it by default.
    const rules = parseRules(css);
    const base = rules.find((r) => r.selector === '.skip-link')!;
    expect(base, '.skip-link rule').toBeTruthy();
    expect(decls(base.body, 'transform').some((v) => /translateY\(-\d+%\)/.test(v)) || decls(base.body, 'top').some((v) => v.startsWith('-'))).toBe(true);
    expect(decls(rules.find((r) => r.selector === '.skip-link:focus')!.body, 'transform')).toContain('translateY(0)');
  });

  test('the landing page, workspace, generated brief and removed pages use only classes the stylesheet knows about', async () => {
    const classes = new Set([...code.matchAll(/\.([a-z][\w-]*)/gi)].map((m) => m[1]));
    // Hook names that need no rule of their own: "app" and "keep" are markers on the workspace page and its link, "message" is styled by
    // #message, and "result", "progress" and "danger" are styled through their ids or their parent section.
    const hooks = new Set(['app', 'keep', 'message', 'result', 'progress', 'danger']);
    const { html: briefHtml } = await brief();
    const pages: [string, string][] = [
      ['index.html', readFileSync(join(PUBLIC, 'index.html'), 'utf8')], ['workspace.html', readFileSync(join(PUBLIC, 'workspace.html'), 'utf8')],
      ['brief', briefHtml], ['removed', renderRemoved()], ['not found', renderNotFound()],
    ];
    for (const [name, html] of pages) {
      const used = [...html.matchAll(/\sclass="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/));
      const unknown = used.filter((c) => !classes.has(c) && !hooks.has(c));
      expect(unknown, name).toEqual([]);
    }
  });
});
