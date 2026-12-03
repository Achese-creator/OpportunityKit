// Tests for prompt 4 (daily limit, public address and link previews, deleting a brief, hardening, README).
// Same rules as the other test files: STUBBED AI only and a separate temporary database for every app. Nothing here
// calls a real model, and nothing touches the production database or its daily allowance.
//
// Two kinds of test run the code:
//  - in-process: the real createApp (server) and the real browser scripts from public/, run by Bun against the real HTML
//    the app serves, on the small stand-in page in tests/fake-dom.ts. That is not a real browser.
//  - live entry point: the real index.ts is started as a separate process on a temporary database, with the AI address
//    pointed at a closed local port. A live app that used a stub would answer 201 there; the real one cannot reach any AI.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { MAX_BODY_BYTES, MAX_DAILY_LIMIT, createApp, normalizeBaseUrl } from '../app';
import { buildIcs } from '../public/calendar.js';
import { mountChecklist, storageKey } from '../public/checklist.js';
import { mountDelete } from '../public/deletion.js';
import { deleteKey } from '../public/deletekey.js';
import { mountShare } from '../public/share.js';
import { mountTimeline } from '../public/timeline.js';
import { loadPage, parseHtml, type El } from './fake-dom';

const ROOT = join(import.meta.dir, '..');
const PUBLIC = join(ROOT, 'public');
const PROD_DB = join(ROOT, 'data', 'app.db');
const prodBefore = existsSync(PROD_DB) ? { size: statSync(PROD_DB).size, mtime: statSync(PROD_DB).mtimeMs } : null;

const BASE = 'https://opps.example';
const CONFIGURED = 'https://popcorn-vertical-anointer-vitalize.artifacts.sant.ai';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'opportunitykit-launch-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// ---- Fixtures

const ANNOUNCEMENT = `Bright Path Tech Fellowship 2027
Bright Path Foundation is accepting applications for its Tech Fellowship.
The programme is open to university students and recent graduates with programming experience.
Applicants must submit a CV and personal statement.
There is a $25 application fee.
Applications close on 15 December 2026.
Apply here: https://example.org/apply`;
const FIELDS = {
  title: { value: 'Bright Path Tech Fellowship 2027', quote: 'Bright Path Tech Fellowship 2027' },
  organisation: { value: 'Bright Path Foundation', quote: 'Bright Path Foundation is accepting applications' },
  type: { value: 'fellowship', quote: 'Tech Fellowship' },
  deadline: { value: '15 December 2026', quote: 'Applications close on 15 December 2026.' },
  application_link: { value: 'https://example.org/apply', quote: 'Apply here: https://example.org/apply' },
};
const ANALYSIS = {
  rules: [
    { id: 'r1', requirement: 'University student', quote: 'open to university students and', mandatory: true, ambiguous: false, question: 'Are you a university student?', passing_answer: 'yes', any_group: 'status' },
    { id: 'r2', requirement: 'Recent graduate', quote: 'and recent graduates with', mandatory: true, ambiguous: false, question: 'Are you a recent graduate?', passing_answer: 'yes', any_group: 'status' },
    { id: 'r3', requirement: 'Programming experience', quote: 'graduates with programming experience', mandatory: true, ambiguous: false, question: 'Do you have programming experience?', passing_answer: 'yes', any_group: null },
  ],
  documents: [
    { name: 'CV', quote: 'Applicants must submit a CV and personal statement.' },
    { name: 'Personal statement', quote: 'Applicants must submit a CV and personal statement.' },
  ],
  fees: { value: '$25 application fee', quote: 'There is a $25 application fee.' },
  unstated: { age: true, location_nationality: true, education: false, experience: false },
};
const REPLY = JSON.stringify({ ...FIELDS, ...ANALYSIS });
const variant = (n: number | string) => `${ANNOUNCEMENT}\nVariant ${n}`;

type Complete = (system: string, messages: any[], opts?: any) => Promise<string>;
type Opts = { limit?: number; complete?: Complete; now?: () => number; base?: string | null; dbPath?: string };

function makeApp(opts: Opts = {}) {
  const dbPath = opts.dbPath ?? join(tmp(), 'test.db');
  const db = new Database(dbPath, { create: true });
  const calls: unknown[][] = [];
  const complete: Complete = opts.complete ?? (async (...args) => { calls.push(args); return REPLY; });
  const app = createApp({
    db, complete, isRefusal: () => false, dailyLimit: opts.limit ?? MAX_DAILY_LIMIT, publicDir: PUBLIC, now: opts.now,
    ...(opts.base === null ? {} : { publicBaseUrl: opts.base ?? BASE }),
  });
  return { app, db, dbPath, calls };
}
type App = ReturnType<typeof makeApp>['app'];

const get = (app: App, path: string, accept = 'text/html', headers: Record<string, string> = {}) =>
  app.fetch(new Request(`${BASE}${path}`, { headers: { accept, ...headers } }));
const post = (app: App, text: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`${BASE}/api/briefs`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ text }) }));

/** Create a brief through the real app and return what the creator receives. */
async function create(app: App, text = ANNOUNCEMENT) {
  const res = await post(app, text);
  const raw = await res.text();
  const body = JSON.parse(raw);
  return { res, raw, body, id: body.id as string, token: body.delete_token as string | undefined };
}

const SAME_ORIGIN = { origin: BASE, 'sec-fetch-site': 'same-origin' };
/** A delete request as the brief page's own script would make it. */
const deleteRaw = (app: App, id: string, body: string | undefined, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`${BASE}/api/briefs/${id}/delete`, { method: 'POST', headers: { 'content-type': 'application/json', ...SAME_ORIGIN, ...headers }, body }));
const del = (app: App, id: string, token: unknown, headers: Record<string, string> = {}) => deleteRaw(app, id, JSON.stringify({ token }), headers);

const rows = (db: Database, sql: string) => db.query(sql).all() as any[];
/** Every row of every table, as one string, so a test can look for text anywhere in the database. */
function dump(db: Database): string {
  const tables = rows(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((t) => t.name);
  return JSON.stringify(tables.map((t) => [t, rows(db, `SELECT * FROM ${t}`)]));
}
const exists = (db: Database, id: string) => rows(db, `SELECT 1 FROM briefs_v2 WHERE id = '${id}'`).length === 1;

/** Collect console.error output while a test runs, so it can be searched and doesn't clutter the report. */
function spyConsole() {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}\n${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  return { lines, restore: () => { console.error = real; } };
}

let loads = 0;
const loadScript = (name: string) => import(`${join(PUBLIC, name)}?launch=${++loads}`);

/** The real served page for a brief, on the stand-in browser. */
async function briefPage(app: App, id: string, opts: Parameters<typeof loadPage>[1] = {}) {
  const html = await (await get(app, `/r/${id}`)).text();
  return { html, page: loadPage(html, { origin: BASE, path: `/r/${id}`, ...opts }) };
}

/** What the browser's fetch would do for a same-site page: the request goes to the app, with the headers a browser adds. */
const browserFetch = (app: App, calls: { url: string; init: any }[] = []) => (async (url: string, init: any = {}) => {
  calls.push({ url, init });
  return app.fetch(new Request(`${BASE}${url}`, { ...init, headers: { ...(init.headers ?? {}), ...SAME_ORIGIN } }));
}) as any;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; delete (globalThis as any).location; });

const KEY_LENGTH = 43; // 32 random bytes as base64url
const sha256 = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex');

// =============================================================================================
// 1. Daily limit

describe('daily limit of 50', () => {
  test('the one setting is 50, the app accepts 50, and refuses 51 or anything that is not a whole number', () => {
    expect(MAX_DAILY_LIMIT).toBe(50);
    expect(() => makeApp({ limit: 50 })).not.toThrow();
    for (const bad of [51, 100, 1000, -1, 1.5, NaN, Infinity]) expect(() => makeApp({ limit: bad }), String(bad)).toThrow();
  });

  test('80 simultaneous different submissions accept at most 50, make exactly 50 AI calls and count 50', async () => {
    let aiCalls = 0;
    const slow: Complete = async () => { aiCalls++; await new Promise((r) => setTimeout(r, 30)); return REPLY; };
    const { app, db } = makeApp({ complete: slow });
    const results = await Promise.all(Array.from({ length: 80 }, (_, i) => post(app, variant(i))));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 201).length).toBe(50);
    expect(statuses.filter((s) => s === 429).length).toBe(30);
    expect(statuses.filter((s) => s !== 201 && s !== 429)).toEqual([]);
    expect(aiCalls).toBe(50);
    expect(app.usedToday()).toBe(50);
    expect(rows(db, 'SELECT * FROM ai_usage')).toHaveLength(1);
    expect(rows(db, 'SELECT * FROM ai_usage')[0].count).toBe(50);
    expect(rows(db, 'SELECT COUNT(*) AS n FROM briefs_v2')[0].n).toBe(50);
  });

  test('failed attempts count toward the 50 and duplicates do not', async () => {
    let n = 0;
    const failing: Complete = async () => { n++; throw new Error('boom'); };
    const spy = spyConsole();
    try {
      const failed = makeApp({ complete: failing });
      for (let i = 0; i < 50; i++) expect((await post(failed.app, variant(i))).status).toBe(502);
      expect(failed.app.usedToday()).toBe(50);
      expect((await post(failed.app, variant('after'))).status).toBe(429);
      expect(n).toBe(50);
    } finally { spy.restore(); }
    const dup = makeApp();
    await create(dup.app);
    for (let i = 0; i < 5; i++) expect((await post(dup.app, ANNOUNCEMENT)).status).toBe(200);
    expect(dup.app.usedToday()).toBe(1);
  });

  test('no request value can raise the limit: body fields, headers and query strings are ignored', async () => {
    const { app, calls } = makeApp({ limit: 2 });
    const send = (text: string, extra: Record<string, string> = {}, query = '') => app.fetch(new Request(`${BASE}/api/briefs${query}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-daily-limit': '999', 'x-forwarded-for': '1.2.3.4', ...extra },
      body: JSON.stringify({ text, limit: 999, dailyLimit: 999, daily_limit: 999 }),
    }));
    expect((await send(variant(1), {}, '?limit=999&dailyLimit=999')).status).toBe(201);
    expect((await send(variant(2), {}, '?limit=999')).status).toBe(201);
    expect((await send(variant(3), { 'x-limit': '999' }, '?limit=999')).status).toBe(429);
    expect(calls.length).toBe(2);
    expect(app.usedToday()).toBe(2);
  });

  test('the limit message keeps the pasted text, gives the next reset date and time with its time zone, and says existing briefs still open', async () => {
    const t = Date.UTC(2026, 11, 1, 15, 30);
    const { app } = makeApp({ limit: 1, now: () => t });
    await create(app);
    const res = await post(app, variant('second'));
    expect(res.status).toBe(429);
    const body = await res.json() as any;
    expect(body.code).toBe('limit');
    expect(body.error).toContain("Today's limit of 1 new briefs has been reached.");
    expect(body.error).toContain('Your pasted text is still here.');
    expect(body.error).toContain('resets on 2 December 2026 at 00:00 UTC');
    expect(body.error).toContain('Briefs that already exist still open.');
    expect(body.resets_at).toBe('2026-12-02T00:00:00.000Z');
    expect(res.headers.get('retry-after')).toBe(String(Math.ceil((Date.UTC(2026, 11, 2) - t) / 1000)));
  });

  test('the reset date rolls over a month and a year end correctly', async () => {
    for (const [now, text] of [[Date.UTC(2026, 11, 31, 23, 59), '1 January 2027 at 00:00 UTC'], [Date.UTC(2027, 1, 28, 8), '1 March 2027 at 00:00 UTC'], [Date.UTC(2028, 1, 28, 8), '29 February 2028 at 00:00 UTC']] as const) {
      const { app } = makeApp({ limit: 0, now: () => now });
      expect((await (await post(app, variant(now))).json() as any).error).toContain(`resets on ${text}`);
    }
  });

  test('a brief that already exists still opens when the limit is reached, and sharing costs nothing', async () => {
    const { app, calls } = makeApp({ limit: 1 });
    const { id } = await create(app);
    expect((await post(app, variant('over'))).status).toBe(429);
    expect((await get(app, `/r/${id}`)).status).toBe(200);
    expect((await get(app, `/r/${id}`, 'application/json')).status).toBe(200);
    expect(calls.length).toBe(1);
  });

  test('the home page script shows the real limit message and keeps the pasted text', async () => {
    const t = Date.UTC(2026, 11, 1, 15, 30);
    const { app } = makeApp({ limit: 0, now: () => t });
    const html = await (await get(app, '/workspace')).text(); // the paste form lives in the workspace
    const page = loadPage(html, { origin: BASE, path: '/workspace' });
    const undo = page.install();
    try {
      globalThis.fetch = browserFetch(app);
      (globalThis as any).location = { assign: () => { throw new Error('must not navigate'); } };
      await loadScript('home.js');
      page.byId('text').value = 'A long announcement the person pasted.';
      await page.byId('form').dispatch('submit', { preventDefault() {} });
      expect(page.byId('message').textContent).toContain('resets on 2 December 2026 at 00:00 UTC');
      expect(page.byId('message').classList.contains('error')).toBe(true);
      expect(page.byId('text').value).toBe('A long announcement the person pasted.');
      expect(page.byId('submit').disabled).toBe(false);
    } finally { undo(); }
  });
});

// =============================================================================================
// 1b. The live entry point (index.ts) as a real process

const SECRET_ENV_NAMES = Object.keys(process.env).filter((k) => /TOKEN|SECRET|API_KEY|PASSWORD/i.test(k));

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = probe.port as number;
  await probe.stop(true);
  return port;
}
/** Starts the real index.ts with a temporary database and an AI address that goes nowhere. No secrets are passed down. */
async function startLive(env: Record<string, string> = {}, dbPath = join(tmp(), 'live.db')) {
  const port = await freePort();
  const proc = Bun.spawn([process.execPath, 'run', 'index.ts'], {
    cwd: ROOT, stdout: 'pipe', stderr: 'pipe',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmp(), PORT: String(port), DATABASE_URL: dbPath,
      SANTAI_AI_BASE_URL: 'http://127.0.0.1:9', SANTAI_AI_TOKEN: 'not-a-real-token', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ...env },
  });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 100 && !up && proc.exitCode === null; i++) {
    try { up = (await realFetch(`${base}/api/status`)).ok; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  return { base, port, proc, dbPath, up, stop: async () => { proc.kill(); await proc.exited; } };
}

describe('the live entry point', () => {
  test('uses 50 by default, can be lowered, and refuses to start when the environment tries to raise it', async () => {
    const live = await startLive();
    try {
      expect(live.up).toBe(true);
      expect((await (await realFetch(`${live.base}/api/status`)).json() as any).dailyLimit).toBe(50);
    } finally { await live.stop(); }
    const lowered = await startLive({ DAILY_AI_LIMIT: '5' });
    try { expect((await (await realFetch(`${lowered.base}/api/status`)).json() as any).dailyLimit).toBe(5); } finally { await lowered.stop(); }
    for (const value of ['51', '60', '100000', '-1']) {
      const raised = await startLive({ DAILY_AI_LIMIT: value });
      const code = await Promise.race([raised.proc.exited, new Promise<number | 'running'>((r) => setTimeout(() => r('running'), 15000))]);
      const stderr = await new Response(raised.proc.stderr).text().catch(() => '');
      if (code === 'running') await raised.stop();
      expect(code, `DAILY_AI_LIMIT=${value}`).not.toBe('running');
      expect(code, `DAILY_AI_LIMIT=${value}`).not.toBe(0);
      expect(raised.up, `DAILY_AI_LIMIT=${value}`).toBe(false);
      expect(stderr).toContain('Daily limit must be a whole number from 0 to 50');
    }
  }, 60000);

  test('it uses the real AI path: a creation request cannot succeed through any stub, and errors reveal nothing about the machine', async () => {
    // STUB-style switches in the environment must have no effect on the live app.
    const live = await startLive({ STUB_AI: '1', MOCK_AI: '1', NODE_ENV: 'test', BUN_TEST: '1' });
    try {
      expect(live.up).toBe(true);
      const res = await realFetch(`${live.base}/api/briefs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: ANNOUNCEMENT }) });
      const raw = await res.text();
      expect(res.status).toBe(502); // the real client tried the closed address and failed; a stub would have returned 201
      expect(JSON.parse(raw).error).toBe('The announcement could not be turned into a brief. Nothing was saved. You can try again.');
      for (const leak of ['/workspace', 'ECONNREFUSED', '127.0.0.1', 'node_modules', 'at async', '.ts:', 'sqlite', 'SANTAI', 'not-a-real-token', 'Error:']) expect(raw).not.toContain(leak);
      expect(res.headers.get('cache-control')).toBe('no-store');
      // Other error responses are just as plain.
      for (const r of [
        await realFetch(`${live.base}/api/briefs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' }),
        await realFetch(`${live.base}/api/briefs`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' }),
        await realFetch(`${live.base}/r/${'x'.repeat(200)}`, { headers: { accept: 'application/json' } }),
        await realFetch(`${live.base}/nope/../../etc/passwd`),
        await realFetch(`${live.base}/src/../index.ts`),
      ]) {
        const t = await r.text();
        expect(r.status).toBeGreaterThanOrEqual(400);
        for (const leak of ['/workspace', 'node_modules', 'at async', '.ts:', 'sqlite', 'bun:', 'SANTAI']) expect(t).not.toContain(leak);
      }
    } finally { await live.stop(); }
  }, 60000);

  test('request size is enforced by the live server: an oversize body with no Content-Length gets 413, and so does one past the character limit', async () => {
    const live = await startLive();
    try {
      expect(live.up).toBe(true);
      const chunk = new TextEncoder().encode('x'.repeat(100 * 1024));
      const body = new ReadableStream({ start(c) { for (let i = 0; i < 4; i++) c.enqueue(chunk); c.close(); } }); // 400 KB, chunked
      const big = await realFetch(`${live.base}/api/briefs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, duplex: 'half' } as any);
      expect(big.status).toBe(413);
      const long = await realFetch(`${live.base}/api/briefs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'a'.repeat(15001) }) });
      expect(long.status).toBe(413);
      expect((await long.json() as any).error).toContain('15,000');
      // Nothing was spent on either.
      expect((await (await realFetch(`${live.base}/api/status`)).json() as any).usedToday).toBe(0);
    } finally { await live.stop(); }
  }, 60000);

  test('the live app writes the configured public address into a brief page, whatever Host or forwarded headers say', async () => {
    const seeded = makeApp({ base: CONFIGURED });
    const { id } = await create(seeded.app);
    seeded.db.close();
    const live = await startLive({}, seeded.dbPath);
    try {
      expect(live.up).toBe(true);
      const res = await realFetch(`${live.base}/r/${id}`, { headers: { accept: 'text/html', host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http', origin: 'https://evil.example' } });
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain(`<link rel="canonical" href="${CONFIGURED}/r/${id}">`);
      expect(html).toContain(`<meta property="og:url" content="${CONFIGURED}/r/${id}">`);
      expect(html).not.toContain('evil.example');
      // Deleting from any other origin is refused by the live app too.
      const refused = await realFetch(`${live.base}/api/briefs/${id}/delete`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ token: 'A'.repeat(43) }) });
      expect(refused.status).toBe(403);
    } finally { await live.stop(); }
  }, 60000);
});

// =============================================================================================
// 2. Public address and link previews

describe('public base URL', () => {
  test('is normalised once to scheme and host, and anything else is a configuration error', () => {
    expect(normalizeBaseUrl(CONFIGURED)).toBe(CONFIGURED);
    expect(normalizeBaseUrl(`  ${CONFIGURED}/  `)).toBe(CONFIGURED);
    expect(normalizeBaseUrl('HTTPS://Opps.Example')).toBe('https://opps.example');
    expect(normalizeBaseUrl('https://opps.example:443/')).toBe('https://opps.example');
    expect(normalizeBaseUrl('http://localhost:3000')).toBe('http://localhost:3000');
    for (const bad of ['', 'not a url', 'ftp://opps.example', 'javascript:alert(1)', 'https://opps.example/app', 'https://opps.example/?a=1', 'https://opps.example/#x', 'https://user:pw@opps.example']) {
      expect(() => normalizeBaseUrl(bad), bad).toThrow();
    }
    expect(() => makeApp({ base: 'https://opps.example/path' })).toThrow();
  });

  test('the creation response gives the relative link and the public link, and never anything built from request headers', async () => {
    const { app } = makeApp({ base: 'HTTPS://Opps.Example/' });
    const res = await post(app, ANNOUNCEMENT, { host: 'evil.example', 'x-forwarded-host': 'evil.example', origin: 'https://evil.example' });
    const body = await res.json() as any;
    expect(body.url).toBe(`/r/${body.id}`);
    expect(body.public_url).toBe(`https://opps.example/r/${body.id}`);
    expect(JSON.stringify(body)).not.toContain('evil.example');
  });

  test('each brief page has exactly one title, og:title, og:description, canonical and og:url, all correct, and no old test-app wording', async () => {
    const { app } = makeApp({ base: CONFIGURED });
    const { id } = await create(app);
    const html = await (await get(app, `/r/${id}`)).text();
    const count = (re: RegExp) => (html.match(re) ?? []).length;
    expect(count(/<title>/g)).toBe(1);
    expect(count(/<meta property="og:title"/g)).toBe(1);
    expect(count(/<meta property="og:description"/g)).toBe(1);
    expect(count(/<meta name="description"/g)).toBe(1);
    expect(count(/<link rel="canonical"/g)).toBe(1);
    expect(count(/<meta property="og:url"/g)).toBe(1);
    expect(html).toContain('<title>Bright Path Tech Fellowship 2027 · OpportunityKit</title>');
    expect(html).toContain('<meta property="og:title" content="Bright Path Tech Fellowship 2027 · OpportunityKit">');
    expect(html).toContain('<meta property="og:description" content="Deadline: 15 December 2026. Check if you can apply. Made from user-pasted text. Not verified with the organiser.">');
    expect(html).toContain(`<link rel="canonical" href="${CONFIGURED}/r/${id}">`);
    expect(html).toContain(`<meta property="og:url" content="${CONFIGURED}/r/${id}">`);
    expect(html).not.toMatch(/platform validation|validation test|test app|minimal unstyled/i);
    // The same holds for the other pages the app writes itself.
    for (const path of ['/r/missing-id', '/']) expect(await (await get(app, path)).text()).not.toMatch(/platform validation|validation test|test app|minimal unstyled/i);
  });

  test('preview tags are plain text: hostile titles and deadlines are escaped, never markup, and the tags stay single', async () => {
    const hostile = '"><script>alert(1)</script><meta property="og:title" content="pwned">';
    const text = `${hostile}\nApplications close on 15 December 2026.\n`;
    const reply = JSON.stringify({ ...FIELDS, ...ANALYSIS, rules: [], documents: [], fees: { value: null, quote: null },
      title: { value: hostile, quote: hostile }, deadline: { value: '15 December 2026', quote: 'Applications close on 15 December 2026.' }, organisation: { value: null, quote: null }, type: { value: null, quote: null }, application_link: { value: null, quote: null } });
    const { app } = makeApp({ complete: async () => reply, base: CONFIGURED });
    const { id } = await create(app, text);
    const html = await (await get(app, `/r/${id}`)).text();
    const head = html.slice(0, html.indexOf('</head>'));
    expect(head).not.toContain('<script');
    expect(head.match(/<meta property="og:title"/g)).toHaveLength(1);
    expect(head.match(/<title>/g)).toHaveLength(1);
    expect(head).toContain('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    const dom = parseHtml(head);
    expect(dom.querySelectorAll('script')).toHaveLength(0);
    expect(dom.querySelectorAll('meta').filter((m) => m.attrs.property === 'og:title')).toHaveLength(1);
  });

  test('a server with no configured address writes no canonical or og:url and does not invent one', async () => {
    const { app } = makeApp({ base: null });
    const { id, body } = await create(app);
    expect(body.public_url).toBeUndefined();
    const html = await (await get(app, `/r/${id}`)).text();
    expect(html).not.toContain('rel="canonical"');
    expect(html).not.toContain('og:url');
    expect(html).not.toContain('data-url=');
  });

  test('the Host header, Origin and forwarded headers change nothing in the page', async () => {
    const { app } = makeApp({ base: CONFIGURED });
    const { id } = await create(app);
    const plain = await (await get(app, `/r/${id}`)).text();
    const spoofed = await (await get(app, `/r/${id}`, 'text/html', { host: 'evil.example', origin: 'https://evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http', forwarded: 'host=evil.example;proto=http', 'x-original-url': 'https://evil.example/r/x' })).text();
    expect(spoofed).toBe(plain);
    const other = await app.fetch(new Request(`http://evil.example/r/${id}`, { headers: { accept: 'text/html' } }));
    expect(await other.text()).toBe(plain);
    expect(plain).not.toContain('evil.example');
  });

  test('copied link, WhatsApp link and calendar link all use the configured address, not the address the page was opened from', async () => {
    const { app } = makeApp({ base: CONFIGURED });
    const { id } = await create(app);
    const { page } = await briefPage(app, id, { origin: 'https://preview.somewhere-else.test', path: `/r/${id}` });
    expect(page.$('.share').dataset.url).toBe(`${CONFIGURED}/r/${id}`);
    expect(page.$('#timeline').dataset.url).toBe(`${CONFIGURED}/r/${id}`);
    mountShare(page.document, page.window);
    await page.click('copy');
    expect(page.copied).toEqual([`${CONFIGURED}/r/${id}`]);
    const whatsapp = decodeURIComponent(page.byId('whatsapp').href);
    expect(whatsapp).toContain(`Check if you can apply: ${CONFIGURED}/r/${id}`);
    expect(whatsapp).not.toContain('somewhere-else');
    mountTimeline(page.document, page.window, new Date(2026, 11, 1, 9));
    await page.$('#timeline-body .btn').dispatch('click', {});
    const ics = (await page.downloads[0].text).replace(/\r\n /g, ''); // unfolded
    expect(ics).toContain(`URL:${CONFIGURED}/r/${id}`);
    expect(ics).toContain(`DESCRIPTION:${CONFIGURED}/r/${id}`);
    expect(ics).not.toContain('somewhere-else');
  });

  test('a calendar file is plain text: the title cannot add lines or events, and only an http(s) link is written', () => {
    const ics = buildIcs({ title: 'Grant\r\nBEGIN:VEVENT\r\nSUMMARY:pwned;,\\', date: { y: 2026, m: 12, d: 12 }, url: 'javascript:alert(1)', briefId: 'abc', now: new Date(Date.UTC(2026, 11, 1)) });
    const lines = ics.replace(/\r\n /g, '').split('\r\n'); // unfolded
    expect(lines.filter((l) => l.startsWith('BEGIN:VEVENT'))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith('SUMMARY:'))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith('END:VEVENT'))).toHaveLength(1);
    expect(ics).not.toContain('javascript:');
  });
});

// =============================================================================================
// 3. Delete my brief (server)

describe('delete key', () => {
  test('a new brief returns a 256-bit key once, with Cache-Control: no-store, and each brief gets a different one', async () => {
    const { app } = makeApp();
    const a = await create(app, variant('a'));
    const b = await create(app, variant('b'));
    expect(a.res.status).toBe(201);
    expect(a.res.headers.get('cache-control')).toBe('no-store');
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a.token!, 'base64url')).toHaveLength(32);
    expect(a.token).not.toBe(b.token);
    expect(Object.keys(a.body).sort()).toEqual(['delete_token', 'duplicate', 'id', 'public_url', 'url']);
    // The key appears exactly once in the one response that carries it.
    expect(a.raw.split(a.token!).length - 1).toBe(1);
  });

  test('only the SHA-256 hash is stored: the key itself is nowhere in the database or its file', async () => {
    const { app, db, dbPath } = makeApp();
    const { id, token } = await create(app);
    const stored = rows(db, 'SELECT * FROM brief_tokens');
    expect(stored).toEqual([{ brief_id: id, token_hash: sha256(token!) }]);
    expect(stored[0].token_hash).not.toBe(token);
    expect(dump(db)).not.toContain(token!);
    expect(readFileSync(dbPath).includes(Buffer.from(token!))).toBe(false);
  });

  test('page views, JSON views, not-found, removed pages and duplicate submissions never carry a key', async () => {
    const { app } = makeApp();
    const { id, token } = await create(app);
    const seen: string[] = [];
    seen.push(await (await get(app, `/r/${id}`)).text(), await (await get(app, `/r/${id}`, 'application/json')).text(), await (await get(app, '/r/nothing')).text(), await (await get(app, '/')).text());
    const dup = await post(app, ANNOUNCEMENT);
    expect(dup.status).toBe(200);
    const dupBody = await dup.json() as any;
    expect(dupBody.duplicate).toBe(true);
    expect(dupBody.delete_token).toBeUndefined();
    expect(Object.keys(dupBody).sort()).toEqual(['duplicate', 'id', 'public_url', 'url']);
    seen.push(JSON.stringify(dupBody), await (await get(app, '/api/status', 'application/json')).text());
    // Same text with different whitespace is still a duplicate.
    seen.push(await (await post(app, `  ${ANNOUNCEMENT}  `)).text());
    for (const s of seen) expect(s).not.toContain(token!);
    expect(seen.join('')).not.toContain('delete_token');
  });

  test('the key never appears in error responses or in anything logged, including failures while creating and deleting', async () => {
    const spy = spyConsole();
    try {
      const failing = makeApp({ complete: async () => { throw new Error('model unavailable'); } });
      const r1 = await post(failing.app, ANNOUNCEMENT);
      expect(r1.status).toBe(502);
      const { app } = makeApp();
      const { id, token } = await create(app);
      const responses = [
        await del(app, id, 'A'.repeat(43)), await del(app, id, token!.slice(1)), await deleteRaw(app, id, 'not json'), await deleteRaw(app, id, JSON.stringify({ token }), { origin: 'https://evil.example' }),
        await deleteRaw(app, id, JSON.stringify({ token }), { 'sec-fetch-site': 'cross-site' }), await deleteRaw(app, id, JSON.stringify({ token }), { 'content-type': 'text/plain' }),
      ];
      for (const r of responses) { const t = await r.text(); expect(r.status).toBeGreaterThanOrEqual(400); expect(t).not.toContain(token!); expect(t).not.toContain(sha256(token!)); }
      expect(spy.lines.join('\n')).not.toContain(token!);
      expect(spy.lines.join('\n')).not.toContain(sha256(token!));
    } finally { spy.restore(); }
  });
});

describe('deleting a brief', () => {
  async function two() {
    const env = makeApp();
    const a = await create(env.app, variant('A'));
    const b = await create(env.app, variant('B'));
    return { ...env, a, b };
  }

  test('a valid key deletes only its own brief: the brief, its text, its extracted data and its key hash go; the other brief is untouched', async () => {
    const { app, db, a, b } = await two();
    const bBefore = JSON.stringify([rows(db, `SELECT * FROM briefs_v2 WHERE id = '${b.id}'`), rows(db, `SELECT * FROM brief_tokens WHERE brief_id = '${b.id}'`)]);
    const res = await del(app, a.id, a.token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(exists(db, a.id)).toBe(false);
    expect(rows(db, 'SELECT * FROM brief_tokens WHERE brief_id = ?'.replace('?', `'${a.id}'`))).toEqual([]);
    // All that is left of it is its id and the time.
    const left = rows(db, 'SELECT * FROM removed_briefs');
    expect(left).toHaveLength(1);
    expect(Object.keys(left[0]).sort()).toEqual(['id', 'removed_at']);
    expect(left[0].id).toBe(a.id);
    expect(Number.isNaN(Date.parse(left[0].removed_at))).toBe(false);
    expect(dump(db)).not.toContain('Variant A');
    expect(dump(db)).not.toContain(sha256(a.token!));
    expect(JSON.stringify([rows(db, `SELECT * FROM briefs_v2 WHERE id = '${b.id}'`), rows(db, `SELECT * FROM brief_tokens WHERE brief_id = '${b.id}'`)])).toBe(bBefore);
    expect((await get(app, `/r/${b.id}`)).status).toBe(200);
    // And B's own key still works afterwards.
    expect((await del(app, b.id, b.token)).status).toBe(200);
  });

  test('the original text is gone from the database file too, not just from its tables', async () => {
    const { app, dbPath, db } = makeApp();
    const marker = 'zebra-quartz-0451-unique-marker';
    const { id, token } = await create(app, `${ANNOUNCEMENT}\n${marker}`);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    expect(readFileSync(dbPath).includes(Buffer.from(marker))).toBe(true); // it really was written
    expect((await del(app, id, token)).status).toBe(200);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    expect(readFileSync(dbPath).includes(Buffer.from(marker))).toBe(false);
  });

  test("another brief's key, a wrong key, and a missing key all fail and leave both briefs in place", async () => {
    const { app, db, a, b } = await two();
    const wrongButValid = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    for (const token of [b.token, wrongButValid, a.token!.slice(0, -1) + (a.token!.endsWith('A') ? 'B' : 'A')]) {
      const res = await del(app, a.id, token);
      expect(res.status).toBe(403);
      expect((await res.json() as any).code).toBe('token');
    }
    expect((await del(app, b.id, a.token)).status).toBe(403);
    expect(exists(db, a.id)).toBe(true);
    expect(exists(db, b.id)).toBe(true);
    expect(rows(db, 'SELECT * FROM removed_briefs')).toEqual([]);
    expect(rows(db, 'SELECT * FROM brief_tokens')).toHaveLength(2);
  });

  test('missing and malformed keys are rejected with 400 and nothing is deleted', async () => {
    const { app, db, a } = await two();
    const attempts: (string | undefined)[] = [
      undefined, '', '{}', '{"token":null}', '{"token":""}', '{"token":42}', '{"token":["x"]}', '{"token":{"a":1}}', '{"token":true}', '[]', 'null', '"x"',
      JSON.stringify({ token: 'short' }), JSON.stringify({ token: a.token + 'A' }), JSON.stringify({ token: ` ${a.token}` }), JSON.stringify({ token: `${a.token}\n` }),
      JSON.stringify({ token: '!'.repeat(43) }), JSON.stringify({ token: a.token!.replace(/.$/, '=') }), JSON.stringify({ tokens: a.token }), JSON.stringify({ key: a.token }),
    ];
    for (const body of attempts) {
      const res = await deleteRaw(app, a.id, body);
      expect(res.status, String(body)).toBe(400);
    }
    expect(exists(db, a.id)).toBe(true);
  });

  test('the key is accepted only in the request body: never from the URL, a query string or a header', async () => {
    const { app, db, a } = await two();
    for (const res of [
      await app.fetch(new Request(`${BASE}/api/briefs/${a.id}/delete?token=${a.token}`, { method: 'POST', headers: { 'content-type': 'application/json', ...SAME_ORIGIN }, body: '{}' })),
      await app.fetch(new Request(`${BASE}/api/briefs/${a.id}/delete`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${a.token}`, 'x-delete-token': a.token!, ...SAME_ORIGIN }, body: '{}' })),
      await app.fetch(new Request(`${BASE}/api/briefs/${a.id}/delete/${a.token}`, { method: 'POST', headers: { 'content-type': 'application/json', ...SAME_ORIGIN }, body: '{}' })),
      await app.fetch(new Request(`${BASE}/api/briefs/${a.id}/delete?token=${a.token}`, { headers: SAME_ORIGIN })),
    ]) expect(res.status).toBeGreaterThanOrEqual(400);
    expect(exists(db, a.id)).toBe(true);
  });

  test('cross-origin deletion fails: wrong, missing or look-alike Origin, and any Sec-Fetch-Site other than same-origin', async () => {
    const { app, db, a } = await two();
    const bad: Record<string, string>[] = [
      { origin: 'https://evil.example' }, { origin: 'null' }, { origin: 'http://opps.example' }, { origin: 'https://opps.example.evil.example' },
      { origin: 'https://opps.example/' }, { origin: 'https://OPPS.example' }, { origin: 'https://opps.example:8443' }, { origin: '' },
      { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' }, { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' },
    ];
    for (const headers of bad) {
      const res = await deleteRaw(app, a.id, JSON.stringify({ token: a.token }), headers);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect((await res.json() as any).code).toBe('origin');
    }
    // No Origin header at all (a plain script or form post) is refused, because the check does not depend on CORS.
    const headerless = await app.fetch(new Request(`${BASE}/api/briefs/${a.id}/delete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: a.token }) }));
    expect(headerless.status).toBe(403);
    // A cross-origin form post (text/plain, no preflight) is refused for its content type as well as its origin.
    const form = await app.fetch(new Request(`${BASE}/api/briefs/${a.id}/delete`, { method: 'POST', headers: { 'content-type': 'text/plain', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ token: a.token }) }));
    expect(form.status).toBe(403);
    expect(exists(db, a.id)).toBe(true);
    // The right Origin, with Sec-Fetch-Site absent (older browsers) or same-origin, works.
    const { 'sec-fetch-site': _drop, ...noMeta } = SAME_ORIGIN;
    expect((await deleteRaw(app, a.id, JSON.stringify({ token: a.token }), noMeta as any)).status).toBe(200);
  });

  test('an app with no configured public address cannot delete anything', async () => {
    const { app, db } = makeApp({ base: null });
    const { id, token } = await create(app);
    const res = await del(app, id, token);
    expect(res.status).toBe(403);
    expect(exists(db, id)).toBe(true);
  });

  test('delete requests have a size limit and must be JSON', async () => {
    const { app, db, a } = await two();
    expect((await deleteRaw(app, a.id, JSON.stringify({ token: a.token, pad: 'x'.repeat(5000) }))).status).toBe(413);
    expect((await deleteRaw(app, a.id, JSON.stringify({ token: a.token }), { 'content-length': '999999' })).status).toBe(413);
    expect((await deleteRaw(app, a.id, JSON.stringify({ token: a.token }), { 'content-type': 'text/plain' })).status).toBe(415);
    expect(exists(db, a.id)).toBe(true);
  });

  test('the deleted link returns 410 "This brief was removed." as a page and as JSON, and a second delete also says 410', async () => {
    const { app, a } = await two();
    await del(app, a.id, a.token);
    const page = await get(app, `/r/${a.id}`);
    const html = await page.text();
    expect(page.status).toBe(410);
    expect(html).toContain('This brief was removed.');
    expect(html).not.toContain('Variant A');
    expect(html).not.toContain('Bright Path');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    const j = await get(app, `/r/${a.id}`, 'application/json');
    expect(j.status).toBe(410);
    expect(await j.json()).toEqual({ error: 'This brief was removed.' });
    expect((await del(app, a.id, a.token)).status).toBe(410);
    expect((await del(app, a.id, 'A'.repeat(43))).status).toBe(410);
  });

  test('the same text can create a new brief with a new id and a new key, and the old key cannot delete it', async () => {
    const { app, db, calls } = makeApp();
    const first = await create(app);
    await del(app, first.id, first.token);
    const again = await create(app);
    expect(again.res.status).toBe(201);
    expect(again.body.duplicate).toBe(false);
    expect(again.id).not.toBe(first.id);
    expect(again.token).not.toBe(first.token);
    expect(calls.length).toBe(2); // it is a fresh AI request, which counts
    expect((await del(app, again.id, first.token)).status).toBe(403);
    expect(exists(db, again.id)).toBe(true);
    expect((await get(app, `/r/${first.id}`)).status).toBe(410); // the old link stays removed
    expect((await get(app, `/r/${again.id}`)).status).toBe(200);
    expect((await del(app, again.id, again.token)).status).toBe(200);
  });

  test('deleting restores no allowance, and the counter is not touched by deleting', async () => {
    const { app, db } = makeApp({ limit: 3 });
    const a = await create(app, variant(1));
    const b = await create(app, variant(2));
    expect(app.usedToday()).toBe(2);
    const before = JSON.stringify(rows(db, 'SELECT * FROM ai_usage'));
    await del(app, a.id, a.token);
    await del(app, b.id, b.token);
    expect(app.usedToday()).toBe(2);
    expect(JSON.stringify(rows(db, 'SELECT * FROM ai_usage'))).toBe(before);
    expect((await post(app, variant(3))).status).toBe(201); // the third and last
    expect((await post(app, variant(4))).status).toBe(429);
    expect((await post(app, variant(1))).status).toBe(429); // resubmitting a deleted brief's text is a new request and is refused too
    expect(app.usedToday()).toBe(3);
  });

  test('older briefs and legacy records have no delete option, keep working, and cannot be deleted even by a well-formed key', async () => {
    const { app, db } = makeApp();
    // A version 1 brief (the older table), a legacy record, and a version 2 brief that was saved before delete keys existed.
    const v1Fields = JSON.stringify({ title: { value: 'Old brief', quote: 'Old brief', status: 'verified' }, deadline: { value: null, quote: null, status: 'not_stated' } });
    db.query("INSERT INTO briefs (id, format_version, original_text, norm_hash, fields_json, char_count, model, prompt_version) VALUES ('old-v1', 1, 'Old brief', 'h1', ?, 9, NULL, 1)").run(v1Fields);
    db.query("INSERT INTO records (id, input_text, title, deadline, deadline_quote) VALUES ('legacy-1', 'Legacy text', 'Legacy title', '1 May 2026', 'by 1 May')").run();
    const v2Fields = JSON.stringify({ title: { value: 'Pre-key brief', quote: 'Pre-key brief', status: 'verified' } });
    db.query("INSERT INTO briefs_v2 (id, format_version, original_text, norm_hash, fields_json, analysis_json, char_count, model, prompt_version) VALUES ('old-v2', 2, 'Pre-key brief', 'h2', ?, ?, 13, NULL, 1)").run(v2Fields, JSON.stringify({ rules: [], documents: [], fees: { value: null, quote: null }, unstated: {} }));
    const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    for (const id of ['old-v1', 'legacy-1', 'old-v2']) {
      const page = await get(app, `/r/${id}`);
      expect(page.status, id).toBe(200);
      const html = await page.text();
      expect(parseHtml(html).querySelector('#delete') === null, id).toBe(id !== 'old-v2'); // only version 2 pages carry the (hidden) section
      expect((await get(app, `/r/${id}`, 'application/json')).status).toBe(200);
      const res = await del(app, id, key);
      expect(res.status, id).toBe(403);
    }
    expect(rows(db, 'SELECT COUNT(*) AS n FROM briefs')[0].n).toBe(1);
    expect(rows(db, 'SELECT COUNT(*) AS n FROM records')[0].n).toBe(1);
    expect(exists(db, 'old-v2')).toBe(true);
    expect(rows(db, 'SELECT * FROM removed_briefs')).toEqual([]);
    // The v1 page still has no eligibility, and the legacy page still says it is an early record.
    expect(await (await get(app, '/r/old-v1')).text()).toContain("Eligibility check isn't available for this older brief.");
    expect(await (await get(app, '/r/legacy-1')).text()).toContain('Early validation record');
  });

  test('a database from before this change opens with no loss: new tables are added, nothing is altered', () => {
    const dbPath = join(tmp(), 'old.db');
    const old = new Database(dbPath, { create: true });
    old.exec(`CREATE TABLE records (id TEXT PRIMARY KEY, input_text TEXT NOT NULL, title TEXT, deadline TEXT, deadline_quote TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE ai_usage (day TEXT PRIMARY KEY, count INTEGER NOT NULL);
      CREATE TABLE briefs_v2 (id TEXT PRIMARY KEY, format_version INTEGER NOT NULL, original_text TEXT NOT NULL, norm_hash TEXT NOT NULL UNIQUE, fields_json TEXT NOT NULL, analysis_json TEXT NOT NULL, char_count INTEGER NOT NULL, model TEXT, prompt_version INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')));
      INSERT INTO records (id, input_text, title) VALUES ('r', 'x', 't');
      INSERT INTO ai_usage VALUES ('2026-12-01', 7);
      INSERT INTO briefs_v2 (id, format_version, original_text, norm_hash, fields_json, analysis_json, char_count, prompt_version) VALUES ('b', 2, 'text', 'hh', '{}', '{}', 4, 1);`);
    const before = dump(old);
    old.close();
    const { db } = makeApp({ dbPath });
    const tables = rows(db, "SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(['brief_tokens', 'removed_briefs', 'briefs', 'locks']));
    for (const t of ['records', 'ai_usage', 'briefs_v2']) expect(JSON.stringify(rows(db, `SELECT * FROM ${t}`))).toBe(JSON.stringify(JSON.parse(before).find((x: any) => x[0] === t)[1]));
    expect(rows(db, 'PRAGMA table_info(briefs_v2)').map((c) => c.name)).toEqual(['id', 'format_version', 'original_text', 'norm_hash', 'fields_json', 'analysis_json', 'char_count', 'model', 'prompt_version', 'created_at']);
  });
});

// =============================================================================================
// 4. Delete: in the browser (the real scripts on the real served pages)

describe('creating a brief from the home page keeps the delete key on the device', () => {
  async function openHome(app: App, opts: Parameters<typeof loadPage>[1] = {}) {
    const html = await (await get(app, '/workspace')).text(); // the paste form lives in the workspace
    const page = loadPage(html, { origin: BASE, path: '/workspace', ...opts });
    const undo = page.install();
    const calls: { url: string; init: any }[] = [];
    globalThis.fetch = browserFetch(app, calls);
    const assigned: string[] = [];
    (globalThis as any).location = { assign: (u: string) => assigned.push(u) };
    await loadScript('home.js');
    return { page, undo, calls, assigned, submit: async (text: string) => { page.byId('text').value = text; await page.byId('form').dispatch('submit', { preventDefault() {} }); } };
  }

  test('the key is saved under its own key, nothing else is stored, and the brief opens', async () => {
    const { app } = makeApp();
    const home = await openHome(app);
    try {
      await home.submit(ANNOUNCEMENT);
      const sets = home.page.calls.filter((c) => c.op === 'set');
      expect(sets).toHaveLength(1);
      expect(sets[0].key).toMatch(/^opportunitykit:delete:[A-Za-z0-9-]+$/);
      expect(sets[0].key).not.toContain('checklist');
      expect(sets[0].value).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const id = sets[0].key.slice('opportunitykit:delete:'.length);
      expect(home.assigned).toEqual([`/r/${id}`]);
      expect(home.page.byId('message').textContent).toBe('Brief ready. Opening it…');
    } finally { home.undo(); }
  });

  test('the stored key matches the server-side hash (the key that was returned is the key that was saved)', async () => {
    const env = makeApp();
    const home = await openHome(env.app);
    try {
      await home.submit(ANNOUNCEMENT);
      const set = home.page.calls.find((c) => c.op === 'set')!;
      const id = set.key.slice('opportunitykit:delete:'.length);
      expect(rows(env.db, 'SELECT token_hash FROM brief_tokens')).toEqual([{ token_hash: sha256(set.value!) }]);
      expect(exists(env.db, id)).toBe(true);
    } finally { home.undo(); }
  });

  test('a duplicate submission saves no key and writes nothing to storage', async () => {
    const { app } = makeApp();
    await create(app);
    const home = await openHome(app);
    try {
      await home.submit(ANNOUNCEMENT);
      expect(home.page.calls.filter((c) => c.op !== 'get')).toEqual([]);
      expect(home.assigned).toHaveLength(1);
      expect(home.page.byId('message').textContent).toContain('already has a brief');
    } finally { home.undo(); }
  });

  for (const mode of ['blocked', 'quota', 'missing'] as const) {
    test(`if storage is ${mode}: the brief is still created, a warning stays on screen with a link to open it, and the text is kept`, async () => {
      const env = makeApp();
      const home = await openHome(env.app, { storage: mode });
      try {
        await home.submit(ANNOUNCEMENT);
        expect(rows(env.db, 'SELECT COUNT(*) AS n FROM briefs_v2')[0].n).toBe(1); // created
        const message = home.page.byId('message');
        expect(message.textContent).toContain("this device can't save the key needed to delete it");
        expect(message.textContent).toContain('you may not be able to delete this brief later');
        expect(message.classList.contains('error')).toBe(true);
        const link = message.querySelector('a')!;
        expect(link.textContent).toBe('Open your brief');
        expect(link.href).toMatch(/^\/r\/[A-Za-z0-9-]+$/);
        expect(home.assigned).toEqual([]); // not whisked away before the warning is read
        expect(home.page.byId('text').value).toBe(ANNOUNCEMENT);
        expect(home.page.byId('submit').disabled).toBe(false);
      } finally { home.undo(); }
    });
  }
});

describe('"Delete this brief" on the brief page', () => {
  async function owned() {
    const env = makeApp();
    const { id, token } = await create(env.app);
    const { page } = await briefPage(env.app, id, { stored: { [deleteKey(id)]: token! } });
    return { ...env, id, token: token!, page };
  }

  test('the button is hidden unless this device holds a key, and the page HTML never contains one', async () => {
    const env = makeApp();
    const { id, token } = await create(env.app);
    const { page, html } = await briefPage(env.app, id);
    expect(html).not.toContain(token!);
    expect(page.byId('delete').hidden).toBe(true);
    mountDelete(page.document, page.window);
    expect(page.byId('delete').hidden).toBe(true);
    // Another device's brief, a corrupted value, and a key for a different brief are not enough either.
    for (const stored of [{ [deleteKey(id)]: 'garbage' }, { [deleteKey(id)]: '' }, { [deleteKey('some-other-brief')]: token! }, { [storageKey(id)]: '[0]' }]) {
      const p = loadPage(html, { origin: BASE, path: `/r/${id}`, stored });
      mountDelete(p.document, p.window);
      expect(p.byId('delete').hidden, JSON.stringify(stored)).toBe(true);
    }
  });

  test('blocked, missing or unreadable storage hides the button without an error', async () => {
    const env = makeApp();
    const { id, token } = await create(env.app);
    const html = await (await get(env.app, `/r/${id}`)).text();
    for (const storage of ['blocked', 'missing'] as const) {
      const p = loadPage(html, { origin: BASE, path: `/r/${id}`, storage, stored: { [deleteKey(id)]: token! } });
      expect(() => mountDelete(p.document, p.window)).not.toThrow();
      expect(p.byId('delete').hidden).toBe(true);
    }
  });

  test('on the creating device the button appears, asks for confirmation first, and cancelling sends nothing', async () => {
    const { app, page, id, token } = await owned();
    const sent: { url: string; init: any }[] = [];
    globalThis.fetch = browserFetch(app, sent);
    mountDelete(page.document, page.window);
    expect(page.byId('delete').hidden).toBe(false);
    expect(page.byId('delete-confirm').hidden).toBe(true);
    await page.click('delete-open');
    expect(page.byId('delete-confirm').hidden).toBe(false);
    expect(page.byId('delete-confirm').textContent).toContain('permanently removes the brief');
    expect(sent).toEqual([]);
    await page.click('delete-cancel');
    expect(page.byId('delete-confirm').hidden).toBe(true);
    expect(sent).toEqual([]);
    expect(page.data.get(deleteKey(id))).toBe(token);
  });

  test('confirming deletes the brief for real, clears this brief\'s key and ticks (and only those), and the link then says it was removed', async () => {
    const { app, db, page, id, token } = await owned();
    const other = await create(app, variant('other'));
    page.data.set(deleteKey(other.id), other.token!);
    page.data.set(storageKey(other.id), '[0]');
    const sent: { url: string; init: any }[] = [];
    globalThis.fetch = browserFetch(app, sent);
    mountChecklist(page.document, page.window);
    const box = page.$$('.doc input')[0];
    box.checked = true; await box.dispatch('change');
    expect(page.data.get(storageKey(id))).toBe('[0]');
    mountDelete(page.document, page.window);
    await page.click('delete-open');
    await page.click('delete-yes');
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`/api/briefs/${id}/delete`);
    expect(sent[0].init.method).toBe('POST');
    expect(JSON.parse(sent[0].init.body)).toEqual({ token });
    expect(sent[0].url).not.toContain(token); // never in the address
    expect(exists(db, id)).toBe(false);
    expect(page.data.has(deleteKey(id))).toBe(false);
    expect(page.data.has(storageKey(id))).toBe(false);
    // Another brief's key and ticks on the same device are left alone.
    expect(page.data.get(deleteKey(other.id))).toBe(other.token);
    expect(page.data.get(storageKey(other.id))).toBe('[0]');
    expect(page.byId('delete-status').textContent).toBe('This brief was removed.');
    expect(page.navigations).toEqual([`/r/${id}`]);
    expect((await get(app, `/r/${id}`)).status).toBe(410);
  });

  test('a refused delete (wrong key) shows the reason, keeps the key and the brief, and can be tried again', async () => {
    const env = makeApp();
    const mine = await create(env.app, variant('mine'));
    const theirs = await create(env.app, variant('theirs'));
    const { page } = await briefPage(env.app, mine.id, { stored: { [deleteKey(mine.id)]: theirs.token! } }); // a key that belongs to a different brief
    globalThis.fetch = browserFetch(env.app);
    mountDelete(page.document, page.window);
    await page.click('delete-open');
    await page.click('delete-yes');
    expect(page.byId('delete-status').textContent).toContain('does not match this brief');
    expect(exists(env.db, mine.id)).toBe(true);
    expect(exists(env.db, theirs.id)).toBe(true);
    expect(page.data.has(deleteKey(mine.id))).toBe(true);
    expect(page.byId('delete-yes').disabled).toBe(false);
    expect(page.navigations).toEqual([]);
  });

  test('a network failure keeps the key and the brief and says nothing was deleted', async () => {
    const { page, db, id } = await owned();
    globalThis.fetch = (async () => { throw new TypeError('failed to fetch'); }) as any;
    mountDelete(page.document, page.window);
    await page.click('delete-open');
    await page.click('delete-yes');
    expect(page.byId('delete-status').textContent).toContain('was not deleted');
    expect(page.data.has(deleteKey(id))).toBe(true);
    expect(exists(db, id)).toBe(true);
    expect(page.byId('delete-yes').disabled).toBe(false);
  });

  test('from the wrong address the server refuses, the brief stays, and the person is told why', async () => {
    const { app, db, page, id } = await owned();
    globalThis.fetch = (async (url: string, init: any) => app.fetch(new Request(`${BASE}${url}`, { ...init, headers: { ...init.headers, origin: 'https://hub.preview.example', 'sec-fetch-site': 'same-origin' } }))) as any;
    mountDelete(page.document, page.window);
    await page.click('delete-open');
    await page.click('delete-yes');
    expect(page.byId('delete-status').textContent).toContain('official address');
    expect(exists(db, id)).toBe(true);
    expect(page.data.has(deleteKey(id))).toBe(true);
  });

  test('the key is in storage only: after mounting every script, it appears nowhere in the page, its links, the share text or the calendar file', async () => {
    const { app, page, id, token } = await owned();
    globalThis.fetch = browserFetch(app);
    mountShare(page.document, page.window);
    mountChecklist(page.document, page.window);
    mountTimeline(page.document, page.window, new Date(2026, 11, 1, 9));
    mountDelete(page.document, page.window);
    await page.click('copy');
    await page.$('#timeline-body .btn').dispatch('click', {});
    const everything: string[] = [JSON.stringify(page.copied), await page.downloads[0].text];
    const walk = (el: El) => { everything.push(el.textContent, JSON.stringify(el.attrs), JSON.stringify(el.dataset), el.href); el.children.forEach(walk); };
    walk(page.root);
    expect(everything.join('\n')).not.toContain(token);
    expect(JSON.stringify(page.window.location)).not.toContain(token);
    expect(page.copied[0]).toBe(`${BASE}/r/${id}`);
  });

  test('eligibility answers are still never sent or stored, even with the delete script on the page', async () => {
    const { app, page, id, token } = await owned();
    const sent: { url: string; init: any }[] = [];
    globalThis.fetch = browserFetch(app, sent);
    const undo = page.install();
    try {
      await loadScript('check.js');
      mountDelete(page.document, page.window);
      page.calls.length = 0;
      const qs = page.$$('.q');
      page.answer(qs[0], 'yes'); page.answer(qs[1], 'no'); page.answer(qs[2], 'yes');
      page.click('see-result');
      expect(page.byId('result').textContent).toContain('You meet the stated requirements');
      page.click('start-over');
      expect(sent).toEqual([]);
      expect(page.calls).toEqual([]);
      expect(page.touched).toEqual([]);
      expect([...page.data.keys()]).toEqual([deleteKey(id)]);
      expect(page.data.get(deleteKey(id))).toBe(token);
    } finally { undo(); }
  });
});

// =============================================================================================
// 5. Hardening

describe('hardening', () => {
  const HOSTILE = '<img src=x onerror=alert(1)>';
  const hostileText = `${HOSTILE} Grant\nOpen to <b>students</b>.\nSubmit a <script>alert(1)</script> CV.\nFee: <i>$5</i>.\nCloses 15 December 2026.\nLink: javascript:alert(1) and https://good.example/apply and ftp://files.example/x`;
  const hostileReply = (link: string) => JSON.stringify({
    title: { value: `${HOSTILE} Grant`, quote: `${HOSTILE} Grant` }, organisation: { value: '<b>Org</b>', quote: '<b>students</b>' }, type: { value: 'other', quote: 'Grant' },
    deadline: { value: '15 December 2026', quote: 'Closes 15 December 2026.' }, application_link: { value: link, quote: link },
    rules: [{ id: 'r1', requirement: '<b>students</b>', quote: 'Open to <b>students</b>.', mandatory: true, ambiguous: false, question: 'Are you <b>a student</b>?', passing_answer: 'yes', any_group: null }],
    documents: [{ name: '<script>alert(1)</script> CV', quote: 'Submit a <script>alert(1)</script> CV.' }], fees: { value: '<i>$5</i>', quote: 'Fee: <i>$5</i>.' },
    unstated: { age: true, location_nationality: false, education: false, experience: false },
  });
  async function hostilePage(link: string) {
    const { app } = makeApp({ complete: async () => hostileReply(link), base: CONFIGURED });
    const { id } = await create(app, hostileText);
    const html = await (await get(app, `/r/${id}`)).text();
    return { html, dom: parseHtml(html), app, id };
  }

  test('pasted and AI text is plain text everywhere on the page: no injected elements, attributes or scripts', async () => {
    const { html, dom } = await hostilePage('https://good.example/apply');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<i>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(dom.querySelectorAll('img')).toHaveLength(0);
    expect(dom.querySelectorAll('b')).toHaveLength(0);
    expect(dom.querySelectorAll('u')).toHaveLength(0);
    // The only scripts are our own two, loaded from this site.
    expect(dom.querySelectorAll('script').map((s) => s.attrs.src).sort()).toEqual(['/brief.js', '/check.js']);
    // Every attribute that carries pasted text is a data- attribute or a value, and none is an event handler.
    const walk = (el: El): string[] => [...Object.keys(el.attrs), ...el.children.flatMap(walk)];
    expect(walk(dom).filter((a) => a.startsWith('on'))).toEqual([]);
    const rendered = await (async () => { const d = parseHtml(html); return d.textContent; })();
    expect(rendered).toContain(HOSTILE); // shown as text
  });

  test('only http(s) links found in the original announcement are clickable', async () => {
    const allowedStart = /^(https?:\/\/|\/|#)/;
    for (const [link, clickable] of [['https://good.example/apply', true], ['javascript:alert(1)', false], ['ftp://files.example/x', false]] as const) {
      const { dom } = await hostilePage(link);
      const hrefs = dom.querySelectorAll('a').map((a) => a.attrs.href).filter(Boolean);
      for (const h of hrefs) expect(h, link).toMatch(allowedStart);
      expect(hrefs.some((h) => /^(javascript|data|vbscript|file|ftp):/i.test(h)), link).toBe(false);
      const external = dom.querySelectorAll('a').filter((a) => /^https?:\/\//.test(a.attrs.href ?? '') && a.attrs.href !== 'https://wa.me/');
      expect(external.length > 0, link).toBe(clickable);
      for (const a of external) expect(a.attrs.rel).toContain('noopener');
    }
    // A link the model made up, that is not in the announcement, is not clickable either.
    const { app } = makeApp({ complete: async () => hostileReply('https://invented.example/apply') });
    const { id } = await create(app, hostileText);
    const dom = parseHtml(await (await get(app, `/r/${id}`)).text());
    expect(dom.querySelectorAll('a').some((a) => (a.attrs.href ?? '').includes('invented.example'))).toBe(false);
  });

  test('limits are enforced on the server itself: characters, bytes actually received (not the header), content type and JSON', async () => {
    const { app, calls } = makeApp();
    const raw = (body: string, headers: Record<string, string> = {}) => app.fetch(new Request(`${BASE}/api/briefs`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }));
    expect((await post(app, 'a'.repeat(15001))).status).toBe(413);
    expect((await raw(JSON.stringify({ text: 'x'.repeat(MAX_BODY_BYTES + 10) }))).status).toBe(413);
    expect((await raw(JSON.stringify({ text: 'x'.repeat(MAX_BODY_BYTES + 10) }), { 'content-length': '10' })).status).toBe(413); // header says 10, body is far bigger
    expect((await raw('{"text":"hi"}', { 'content-length': String(MAX_BODY_BYTES + 1) })).status).toBe(413);
    expect((await raw('{bad json')).status).toBe(400);
    expect((await raw('{"text": 5}')).status).toBe(400);
    expect((await raw('{"text": "   "}')).status).toBe(400);
    expect((await raw('{"text":"hi"}', { 'content-type': 'text/plain' })).status).toBe(415);
    expect(calls.length).toBe(0);
    expect(app.usedToday()).toBe(0); // refused requests never reach the counter
    expect((await post(app, 'a'.repeat(15000))).status).toBe(201); // exactly at the limit is fine
  });

  test('a server error is a plain message: no stack trace, file path or database detail', async () => {
    const spy = spyConsole();
    try {
      const { app, db } = makeApp();
      db.close(); // the next request fails inside the server
      for (const res of [await get(app, '/r/some-id'), await post(app, ANNOUNCEMENT), await del(app, 'some-id', 'A'.repeat(43))]) {
        const text = await res.text();
        expect(res.status).toBe(500);
        expect(text).toBe('{"error":"Server error."}');
      }
      expect(spy.lines.length).toBeGreaterThan(0); // the detail went to the log, not to the visitor
    } finally { spy.restore(); }
  });

  test('every response carries the security headers, including 410, 403 and static files', async () => {
    const { app } = makeApp();
    const { id, token } = await create(app);
    const responses = [
      await get(app, '/'), await get(app, '/workspace'), await get(app, '/app'), await get(app, `/r/${id}`), await get(app, '/r/nope'), await get(app, '/style.css'), await get(app, '/deletion.js'), await get(app, '/deletekey.js'),
      await get(app, '/nope'), await del(app, id, 'A'.repeat(43)), await del(app, id, token), await get(app, `/r/${id}`),
    ];
    for (const r of responses) {
      expect(r.headers.get('content-security-policy')).toBe("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    }
    expect(responses.at(-1)!.status).toBe(410);
  });

  test('the files the browser can load are exactly the allowed list, with no way to read other files', async () => {
    const { app } = makeApp();
    const PAGES = ['index.html', 'workspace.html', 'library.html']; // pages are served at their routes ("/", "/workspace" and "/library"), never by file name
    const served = readdirSync(PUBLIC).filter((f) => !PAGES.includes(f)).sort();
    for (const f of served) expect((await get(app, `/${f}`)).status, f).toBe(200);
    for (const route of ['/', '/workspace', '/library']) expect((await get(app, route)).status, route).toBe(200);
    for (const f of PAGES) expect((await get(app, `/${f}`)).status, f).toBe(404);
    for (const path of ['/app.html', '/app.ts', '/index.ts', '/ai.ts', '/extract.ts', '/render.ts', '/package.json', '/data/app.db', '/README.md', '/../app.ts', '/%2e%2e/app.ts', '/tests/launch.test.ts', '/.santai/dev.log']) {
      const r = await get(app, path);
      expect(r.status, path).toBe(404);
    }
  });

  test('no secret is in the codebase or the browser files, and the browser files never read the environment', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', 'data', '.santai', '.git'].includes(name.name)) continue;
        const p = join(dir, name.name);
        if (name.isDirectory()) walk(p); else if (statSync(p).size < 2_000_000) files.push(p);
      }
    };
    walk(ROOT);
    expect(files.length).toBeGreaterThan(20);
    const text = files.map((f) => [relative(ROOT, f), readFileSync(f, 'latin1')] as const);
    // The real secret values of this environment must not appear in any file.
    const secrets = SECRET_ENV_NAMES.map((k) => process.env[k]!).filter((v) => v.length >= 8);
    for (const [name, content] of text) {
      for (const secret of secrets) expect(content.includes(secret), `${name} contains a secret from the environment`).toBe(false);
      expect(content, name).not.toMatch(/sk-ant-[A-Za-z0-9_-]{10,}/);
      expect(content, name).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
      expect(content, name).not.toMatch(/Bearer [A-Za-z0-9._-]{24,}/);
      expect(content, name).not.toMatch(/\b(api[_-]?key|secret|token|password)\s*[:=]\s*['"][A-Za-z0-9_\-+/=]{20,}['"]/i);
    }
    for (const f of readdirSync(PUBLIC)) {
      const content = readFileSync(join(PUBLIC, f), 'utf8');
      expect(content, f).not.toMatch(/process\.env|Bun\.env|SANTAI_|ANTHROPIC|x-api-key/i);
    }
    // Server code that does not need the environment does not read it.
    for (const f of ['app.ts', 'extract.ts', 'render.ts']) expect(readFileSync(join(ROOT, f), 'utf8')).not.toMatch(/process\.env|Bun\.env/);
  });

  test('the code that serves the live app has no stub or test hook, and tests/ is not imported by it', () => {
    const live = ['index.ts', 'app.ts', 'ai.ts', 'extract.ts', 'render.ts'].map((f) => readFileSync(join(ROOT, f), 'utf8')).join('\n');
    expect(live).not.toMatch(/bun:test|from ['"]\.\/tests|from ['"]\.\.\/tests|\bstub\b|\bmock\b|process\.env\.(STUB|MOCK|TEST|NODE_ENV)/i);
    expect(readFileSync(join(ROOT, 'index.ts'), 'utf8')).toContain("import { complete, currentModelName, isRefusal } from './ai'");
  });

  test('the production database was not touched by these tests', () => {
    const now = existsSync(PROD_DB) ? { size: statSync(PROD_DB).size, mtime: statSync(PROD_DB).mtimeMs } : null;
    expect(now).toEqual(prodBefore);
  });
});

// =============================================================================================
// 6. README and wording

describe('README and project wording', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');

  test('contains the required sentence exactly, and the sections asked for', () => {
    expect(readme).toContain('OpportunityKit extracts information from announcements and checks whether supporting quotations appear in the supplied text. A matching quotation does not prove that the AI interpreted the requirement correctly. Requirements may be misread or omitted. Briefs are publicly accessible and have not been independently verified with the organiser.');
    for (const heading of ['## How it works: Paste, Share, Check eligibility', '## Source quotes and "Not stated"', '## Privacy', '## Limitations']) expect(readme).toContain(heading);
    expect(readme).toMatch(/Paste[\s\S]*Share[\s\S]*Check eligibility/);
    expect(readme).toContain('Not stated');
  });

  test('has no old test-app wording and no invented user numbers or claims', () => {
    expect(readme).not.toMatch(/platform validation|validation test|test app|minimal unstyled/i);
    expect(readme).not.toMatch(/\b\d[\d,]*\s*(users|people|students|organisations|downloads|briefs created)\b/i);
    expect(readme).not.toMatch(/\b(trusted by|used by|thousands|millions|best|fastest|guarantee)/i);
    expect(readme).toContain('50'); // the limit it documents is the real one
    expect(readme).toContain('15,000');
  });

  test('the project is no longer named after the test app, and no served file carries the old wording', () => {
    expect(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).name).toBe('opportunitykit');
    for (const f of ['app.ts', 'index.ts', 'render.ts', 'extract.ts', 'ai.ts', ...readdirSync(PUBLIC).map((p) => `public/${p}`)]) {
      expect(readFileSync(join(ROOT, f), 'utf8'), f).not.toMatch(/platform validation|validation test app|minimal unstyled/i);
    }
  });
});
