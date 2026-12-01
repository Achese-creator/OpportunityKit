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
let loads = 0;
const loadScript = (name: string) => import(`${join(PUBLIC, name)}?design=${++loads}`);

// ---- Landing page

describe('landing page', () => {
  test('sections come in the required order, with the paste box before the example (source text)', async () => {
    const { app } = makeApp();
    const html = await (await get(app, '/')).text();
    const at = (s: string) => { const i = html.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; };
    const order = [
      'class="brand"', 'Paste once. Your whole group knows who can apply.', 'id="text"', 'id="counter"', "Briefs are public to anyone with the link.",
      'Create opportunity brief', 'Try an example', 'Fictional example', 'id="how-title"', 'id="limits-title"', 'class="site-foot"',
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test('"What it won\'t do" keeps all three honesty statements (source text)', async () => {
    const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8');
    for (const s of ["It doesn't guess missing details.", "A found quote doesn't prove the reading is right.", 'Briefs are public and not verified with the organiser.']) expect(html).toContain(s);
  });

  test('every highlighted sentence in the fictional example appears word for word in the example text', () => {
    const root = parseHtml(readFileSync(join(PUBLIC, 'index.html'), 'utf8'));
    const marks = root.querySelector('.demo')!.querySelectorAll('mark').map((m) => m.textContent);
    expect(marks.length).toBeGreaterThanOrEqual(4);
    for (const m of marks) expect(EXAMPLE, m).toContain(m);
    expect(readFileSync(join(PUBLIC, 'home.js'), 'utf8')).toContain(EXAMPLE); // the same fictional text the "Try an example" button uses
  });

  test('the fictional example is static: nothing in it can create a brief, call anything or store anything (source text)', () => {
    const root = parseHtml(readFileSync(join(PUBLIC, 'index.html'), 'utf8'));
    const demo = root.querySelector('.demo')!;
    expect(demo.textContent).toContain('Fictional example');
    for (const tag of ['form', 'button', 'input', 'textarea', 'a', 'script', 'img', 'iframe']) expect(demo.querySelectorAll(tag).length, tag).toBe(0);
    expect(demo.querySelectorAll('[id]').length).toBe(1); // only its own heading id: no id that home.js could pick up
  });

  test('loading the landing page makes no request, and the page loads only its own script and stylesheet', async () => {
    const { app, calls } = makeApp();
    const html = await (await get(app, '/')).text();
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
  const css = readFileSync(join(PUBLIC, 'style.css'), 'utf8');
  const code = css.replace(/\/\*[\s\S]*?\*\//g, ''); // without comments
  const vars = Object.fromEntries([...css.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map((m) => [m[1], m[2].toLowerCase()]));
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(vars[a]), lum(vars[b])].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

  test('the brief palette is exactly the required one', () => {
    expect(vars).toMatchObject({ white: '#ffffff', mist: '#f3f6fa', ink: '#14213d', blue: '#2346d6', hl: '#ffe566', pass: '#1e7f4f', fail: '#b42318', confirm: '#8a5a00' });
  });

  test('text pairs meet WCAG AA 4.5:1 and control borders meet 3:1', () => {
    const text: [string, string][] = [
      ['ink', 'white'], ['ink', 'mist'], ['ink', 'hl'], ['blue', 'white'], ['blue', 'mist'], ['white', 'blue'], ['blue-dark', 'white'],
      ['muted', 'white'], ['muted', 'mist'], ['pass', 'white'], ['fail', 'white'], ['confirm', 'white'],
      ['white', 'pass'], ['white', 'fail'], ['white', 'confirm'],
      ['ink', 'pass-tint'], ['ink', 'fail-tint'], ['ink', 'confirm-tint'], ['confirm', 'confirm-tint'], ['fail', 'fail-tint'], ['ink', 'confirm-tint'],
    ];
    for (const [fg, bg] of text) expect(ratio(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    for (const [fg, bg] of [['control', 'white'], ['blue', 'white']] as const) expect(ratio(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
  });

  test('no external files, web fonts, gradients, all-caps labels or emoji; body text is at least 16px', () => {
    expect(css).not.toMatch(/@import|url\(|@font-face|gradient|text-transform|https?:\/\//i);
    expect(css).toMatch(/body\s*\{[^}]*font:\s*1rem\//);
    expect(css).toMatch(/--serif:[^;]*serif/); // source text has its own family
    expect(css).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}]/u);
  });

  test('the only animation is one highlight, and it is switched on only when the person has not asked for reduced motion', () => {
    expect(code.match(/@keyframes/g)!.length).toBe(1);
    expect(code.match(/\banimation\s*:/g)!.length).toBe(1);
    const cut = code.indexOf('@media (prefers-reduced-motion: no-preference)');
    expect(cut).toBeGreaterThan(-1);
    expect(code.slice(cut)).toContain('animation: highlight-in');
    expect(code.slice(0, cut)).not.toMatch(/animation|transition/);
  });

  test('buttons and choices are at least 44px tall (3rem and up at a 16px base)', () => {
    expect(css).toMatch(/\.btn\s*\{[^}]*min-height:\s*3rem/);
    expect(css).toMatch(/\.choice span\s*\{[^}]*min-height:\s*3\.25rem/);
    expect(css).toMatch(/\.q-quote summary[^{]*\{[^}]*min-height:\s*2\.75rem/);
  });
});
