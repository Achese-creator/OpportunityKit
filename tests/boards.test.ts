// Opportunity boards. Every test builds its own app with a STUBBED AI (which fails the test if it is ever called) and a SEPARATE
// temporary database. They never touch ./data/app.db, never call the real model and never use the production daily allowance.
// Browser scripts are run for real against the HTML the server sends, in a small stand-in page (see fake-dom.ts): it is not a browser.
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, MAX_DAILY_LIMIT } from '../app';
import { MAX_BOARDS_PER_DAY, echo, sortRows } from '../boards';
import { markPassed, mountBoardEdit, mountBoardShare, mountNotice, boardMessage } from '../public/board.js';
import { mountNewBoard } from '../public/boards.js';
import { BOARDS_KEY, listBoards, loadBoardKey, removeBoard, saveBoard } from '../public/boardkeys.js';
import { loadPage, parseHtml } from './fake-dom';
import { resolveTokens } from './css-tokens';

const ROOT = join(import.meta.dir, '..');
const PUBLIC = join(ROOT, 'public');
const PROD_DB = join(ROOT, 'data', 'app.db');
const prodBefore = existsSync(PROD_DB) ? { size: statSync(PROD_DB).size, mtime: statSync(PROD_DB).mtimeMs } : null;
const BASE = 'https://boards.example.test';
const HDR = { 'content-type': 'application/json', origin: BASE, 'sec-fetch-site': 'same-origin' };
const NOON = Date.UTC(2026, 11, 3, 12, 0, 0); // 3 December 2026, 12:00 UTC

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

let aiCalls = 0;
const stubComplete = async () => { aiCalls++; throw new Error('The AI must never be called by a board action'); };
type App = ReturnType<typeof createApp>;

function env(o: { limit?: number; boardLimit?: number; now?: () => number; newId?: () => string; base?: string | null; dbPath?: string; complete?: any } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'opportunitykit-boards-'));
  dirs.push(dir);
  const dbPath = o.dbPath ?? join(dir, 'test.db');
  const db = new Database(dbPath, { create: true });
  const app = createApp({
    db, complete: o.complete ?? stubComplete, isRefusal: () => false, dailyLimit: o.limit ?? 5, publicDir: PUBLIC,
    publicBaseUrl: o.base === null ? undefined : (o.base ?? BASE), now: o.now ?? (() => NOON), boardDailyLimit: o.boardLimit, newBoardId: o.newId,
  });
  return { app, db, dbPath };
}

// ---- Fixtures: briefs written straight into the tables (so no AI is needed), in all three shapes a brief can have.
let seq = 0;
type Spec = { id?: string; title?: string | null; org?: string | null; type?: string | null; deadline?: string | null; quote?: string | null; status?: string; fee?: 'verified' | 'unverified' | null; kind?: 'v2' | 'v1' | 'early' };
const f = (value: string | null, quote: string | null, status = 'verified') => ({ value, quote, status: value === null ? 'not_stated' : status });
function addBrief(db: Database, s: Spec = {}): string {
  const n = ++seq;
  const id = s.id ?? `brief-${n}`;
  const title = s.title === undefined ? `Opportunity ${n}` : s.title;
  const deadline = s.deadline === undefined ? '12 December 2026' : s.deadline;
  const quote = s.quote === undefined ? (deadline === null ? null : `Apply by ${deadline}.`) : s.quote;
  const fields = JSON.stringify({
    title: f(title, title), organisation: f(s.org === undefined ? `Org ${n}` : s.org, `Org ${n}`), type: f(s.type === undefined ? 'fellowship' : s.type, 'fellowship'),
    deadline: f(deadline, quote, s.status ?? 'verified'), application_link: f(null, null),
  });
  const kind = s.kind ?? 'v2';
  if (kind === 'v2') {
    const fees = s.fee ? { value: '$10 fee', quote: 'A $10 fee applies.', status: s.fee } : { value: null, quote: null, status: 'not_stated' };
    db.query('INSERT INTO briefs_v2 (id, format_version, original_text, norm_hash, fields_json, analysis_json, char_count, model, prompt_version) VALUES (?, 2, ?, ?, ?, ?, 10, NULL, 1)')
      .run(id, `text ${n}`, `hash-${id}`, fields, JSON.stringify({ rules: [], documents: [], fees, unstated: {} }));
  } else if (kind === 'v1') {
    db.query('INSERT INTO briefs (id, format_version, original_text, norm_hash, fields_json, char_count, model, prompt_version) VALUES (?, 1, ?, ?, ?, 10, NULL, 1)').run(id, `text ${n}`, `hash-${id}`, fields);
  } else {
    db.query('INSERT INTO records (id, input_text, title, deadline, deadline_quote) VALUES (?, ?, ?, ?, ?)').run(id, `text ${n}`, title, deadline, quote);
  }
  return id;
}
const briefs = (db: Database, n: number) => Array.from({ length: n }, () => addBrief(db));

const post = (app: App, path: string, body: unknown, headers: Record<string, string> = HDR) =>
  app.fetch(new Request(`http://localhost${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }));
const get = (app: App, path: string, headers: Record<string, string> = {}) => app.fetch(new Request(`http://localhost${path}`, { headers }));
const make = async (app: App, lines: unknown, extra: Record<string, unknown> = {}) => {
  const res = await post(app, '/api/boards', { title: 'Campus opportunities', briefs: lines, ...extra });
  return { res, body: (await res.json()) as any };
};
const change = async (app: App, id: string, action: 'edit' | 'delete', body: unknown, headers: Record<string, string> = HDR) => {
  const res = await post(app, `/api/boards/${id}/${action}`, body, headers);
  return { res, body: (await res.json()) as any };
};
const link = (id: string) => `${BASE}/r/${id}`;
const count = (db: Database, table: string) => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const quietly = async <T>(fn: () => Promise<T>): Promise<T> => { const o = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = o; } };
const rowsOf = (html: string) => parseHtml(html).querySelectorAll('li.board-row').map((r) => r.dataset.brief);
const created = async (app: App, db: Database, n = 2, extra: Record<string, unknown> = {}) => {
  const ids = briefs(db, n);
  const { body } = await make(app, ids.map(link), extra);
  return { ids, id: body.id as string, key: body.key as string };
};

describe('1. creation and validation', () => {
  test('a board is created with an unguessable id and a key, and the key response is never cached', async () => {
    const { app, db } = env();
    const ids = briefs(db, 2);
    const res = await post(app, '/api/boards', { title: '  Campus opportunities  ', description: ' For the club ', briefs: [link(ids[0]), '', ids[1]] });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as any;
    expect(Object.keys(body).sort()).toEqual(['id', 'key', 'public_url', 'url']);
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.url).toBe(`/b/${body.id}`);
    expect(body.public_url).toBe(`${BASE}/b/${body.id}`);
    expect(body.key).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 random bytes = 256 bits
    const row = db.query('SELECT * FROM boards WHERE id = ?').get(body.id) as any;
    expect(row.title).toBe('Campus opportunities');
    expect(row.description).toBe('For the club');
    expect(db.query('SELECT brief_id, position FROM board_items WHERE board_id = ? ORDER BY position').all(body.id)).toEqual([{ brief_id: ids[0], position: 0 }, { brief_id: ids[1], position: 1 }]);
    const other = await make(app, [ids[0]]);
    expect(other.body.id).not.toBe(body.id);
    expect(other.body.key).not.toBe(body.key);
  });

  test('title: 3 to 80 characters after trimming, no control characters', async () => {
    const { app, db } = env();
    const [b] = briefs(db, 1);
    const tryTitle = async (title: unknown) => (await make(app, [b], { title })).res.status;
    expect(await tryTitle('ab')).toBe(400);
    expect(await tryTitle('  ab  ')).toBe(400);
    expect(await tryTitle('abc')).toBe(201);
    expect(await tryTitle('x'.repeat(80))).toBe(201);
    expect(await tryTitle('x'.repeat(81))).toBe(400);
    expect(await tryTitle(`  ${'x'.repeat(80)}  `)).toBe(201); // the limit is on the trimmed text
    expect(await tryTitle('line\nbreak')).toBe(400);
    expect(await tryTitle('bell\u0007here')).toBe(400);
    expect(await tryTitle('tab\there')).toBe(400);
    expect(await tryTitle('flip‮text')).toBe(400); // invisible marks that reorder text
    expect(await tryTitle(undefined)).toBe(400);
    expect(await tryTitle(42)).toBe(400);
    expect(await tryTitle('😀😀😀')).toBe(201); // counted in characters, not code units
  });

  test('description: optional, at most 280 characters, no control characters', async () => {
    const { app, db } = env();
    const [b] = briefs(db, 1);
    const tryDesc = async (description: unknown) => (await make(app, [b], { description })).res.status;
    expect(await tryDesc(undefined)).toBe(201);
    expect(await tryDesc('')).toBe(201);
    expect(await tryDesc('d'.repeat(280))).toBe(201);
    expect(await tryDesc('d'.repeat(281))).toBe(400);
    expect(await tryDesc('two\nlines')).toBe(400);
    expect(await tryDesc('nul\u0000')).toBe(400);
    expect(await tryDesc(['array'])).toBe(400);
  });

  test('1 to 20 briefs: none, 20 and 21', async () => {
    const { app, db } = env();
    const ids = briefs(db, 21);
    expect((await make(app, [])).res.status).toBe(400);
    expect((await make(app, ['', '   '])).res.status).toBe(400);
    expect((await make(app, ids.slice(0, 20).map(link))).res.status).toBe(201);
    const over = await make(app, ids.map(link));
    expect(over.res.status).toBe(400);
    expect(over.body.error).toContain('1 to 20');
    expect(count(db, 'boards')).toBe(1);
    expect((await make(app, ids.slice(0, 3).join('\n'))).res.status).toBe(201); // one string with line breaks works too
  });

  test('links: only the configured address with /r/<id>; every rejected line is named', async () => {
    const { app, db } = env();
    const ok = addBrief(db);
    const lines = [
      link(ok),
      'https://evil.example/r/' + ok, // another origin
      `http://boards.example.test/r/${ok}`, // another scheme
      `${BASE}/x/${ok}`, // another path
      `${BASE}/r/${ok}/more`,
      `https://user:pass@boards.example.test/r/${ok}`, // credentials
      `${BASE}/r/%61bc`, // encoded characters are not an id
      'not a link at all',
      `${BASE}/r/does-not-exist`,
      'javascript:alert(1)',
    ];
    const { res, body } = await make(app, lines);
    expect(res.status).toBe(400);
    expect(body.code).toBe('briefs');
    expect(body.problems.map((p: any) => p.n)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]); // line 1 is fine, all the rest are named
    for (const p of body.problems) expect(body.error).toContain(`Line ${p.n} ("${p.line}")`);
    expect(count(db, 'boards')).toBe(0);
    // The accepted forms: the link, a link with a query or hash (ignored), a bare id.
    const spare = briefs(db, 2);
    expect((await make(app, [`${link(spare[0])}?utm=1#top`, spare[1]])).res.status).toBe(201);
  });

  test('unknown ids, removed briefs and duplicates are rejected, with the line named', async () => {
    const { app, db } = env();
    const [a, b] = briefs(db, 2);
    const gone = addBrief(db);
    db.query('DELETE FROM briefs_v2 WHERE id = ?').run(gone);
    db.query('INSERT INTO removed_briefs (id, removed_at) VALUES (?, ?)').run(gone, '2026-12-01T00:00:00Z');
    const r = await make(app, [link(a), link(gone), 'nope-123', link(a), b]);
    expect(r.res.status).toBe(400);
    expect(r.body.problems).toEqual([
      { n: 2, line: link(gone), reason: 'is a brief that was removed by its creator.' },
      { n: 3, line: 'nope-123', reason: 'does not match any brief here.' },
      { n: 4, line: link(a), reason: 'appears more than once.' },
    ]);
    expect((await make(app, [link(a), a])).body.problems[0].reason).toBe('appears more than once.'); // link and bare id are the same brief
  });

  test('legacy and new-format briefs are both allowed', async () => {
    const { app, db } = env();
    const ids = [addBrief(db, { kind: 'v2' }), addBrief(db, { kind: 'v1' }), addBrief(db, { kind: 'early' })];
    const { res, body } = await make(app, ids.map(link));
    expect(res.status).toBe(201);
    const html = await (await get(app, body.url)).text();
    expect(rowsOf(html).sort()).toEqual([...ids].sort());
  });

  test('without a configured public address links are refused and ids still work', async () => {
    const { app, db } = env({ base: null });
    const [a, b] = briefs(db, 2);
    const bad = await make(app, [`${BASE}/r/${a}`, b]);
    expect(bad.res.status).toBe(400);
    expect(bad.body.problems[0].reason).toContain('no public address');
    const ok = await make(app, [a, b]);
    expect(ok.res.status).toBe(201);
    expect(ok.body.public_url).toBeUndefined();
  });

  test('request limits: size, type, JSON and shape', async () => {
    const { app, db } = env();
    const [a] = briefs(db, 1);
    expect((await post(app, '/api/boards', { title: 'Big board', briefs: [a, 'x'.repeat(40_000)] })).status).toBe(413);
    expect((await post(app, '/api/boards', '{"title":', HDR)).status).toBe(400);
    expect((await post(app, '/api/boards', '[1,2]', HDR)).status).toBe(400);
    expect((await post(app, '/api/boards', 'null', HDR)).status).toBe(400);
    expect((await post(app, '/api/boards', { title: 'Plain', briefs: [a] }, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await make(app, [a, 5 as any])).res.status).toBe(400);
    expect((await make(app, 'x\n'.repeat(101))).res.status).toBe(400); // too many pasted lines
    expect((await make(app, [`${BASE}/r/${'a'.repeat(400)}`])).body.problems[0].reason).toContain('too long');
    expect(count(db, 'boards')).toBe(0);
  });

  test('a rejected line is repeated back cut to 100 characters, with control characters replaced', async () => {
    const { app } = env();
    const line = `<script>alert(1)</script>${'x'.repeat(200)}`;
    const { res, body } = await make(app, [line, `bad\u0007line‮`]);
    expect(body.problems[0].line).toBe(line.slice(0, 100));
    expect(body.problems[0].line.length).toBe(100);
    expect(body.problems[1].line).toBe('bad line');
    expect(res.headers.get('content-type')).toContain('application/json'); // data, never HTML
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(echo('é'.repeat(150)).length).toBe(100);
  });
});

describe('2. the daily cap', () => {
  test('the cap is one setting: 100 by default, lowerable, never raisable', () => {
    expect(MAX_BOARDS_PER_DAY).toBe(100);
    expect(() => env({ boardLimit: 101 })).toThrow();
    expect(() => env({ boardLimit: -1 })).toThrow();
    expect(() => env({ boardLimit: 2.5 })).toThrow();
    expect(() => env({ boardLimit: 100 })).not.toThrow();
  });

  test('at the cap the board is refused, the message says when it resets, and the next UTC day works again', async () => {
    let clock = NOON;
    const { app, db } = env({ boardLimit: 2, now: () => clock });
    const [a] = briefs(db, 1);
    expect((await make(app, [a])).res.status).toBe(201);
    expect((await make(app, [a])).res.status).toBe(201);
    const { res, body } = await make(app, [a]);
    expect(res.status).toBe(429);
    expect(body.code).toBe('limit');
    expect(body.error).toContain("Today's limit of 2 new boards has been reached");
    expect(body.error).toContain('What you typed is still here');
    expect(body.error).toContain('4 December 2026 at 00:00 UTC');
    expect(body.resets_at).toBe('2026-12-04T00:00:00.000Z');
    expect(res.headers.get('retry-after')).toBe(String(12 * 3600));
    expect(count(db, 'boards')).toBe(2);
    clock = Date.UTC(2026, 11, 4, 0, 0, 1);
    expect((await make(app, [a])).res.status).toBe(201);
  });

  test('more than the cap in concurrent creations accepts at most the cap', async () => {
    const { app, db } = env(); // the real default: 100 a day
    const [a] = briefs(db, 1);
    const results = await Promise.all(Array.from({ length: 150 }, () => make(app, [a])));
    expect(results.filter((r) => r.res.status === 201).length).toBe(100);
    expect(results.filter((r) => r.res.status === 429).length).toBe(50);
    expect(count(db, 'boards')).toBe(100);
    expect((db.query('SELECT count FROM board_usage').get() as any).count).toBe(100);
  });

  test('two connections to the same file together still stay within the cap', async () => {
    const first = env({ boardLimit: 7 });
    const second = env({ boardLimit: 7, dbPath: first.dbPath });
    const [a] = briefs(first.db, 1);
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => make(i % 2 ? first.app : second.app, [a])));
    expect(results.filter((r) => r.res.status === 201).length).toBe(7);
    expect(count(first.db, 'boards')).toBe(7);
  });

  test('the board cap and the AI quota are separate: neither touches the other', async () => {
    const { app, db } = env({ limit: 1, boardLimit: 1 });
    const [a] = briefs(db, 1);
    // Boards do not use AI allowance.
    expect((await make(app, [a])).res.status).toBe(201);
    expect(count(db, 'ai_usage')).toBe(0);
    expect(app.usedToday()).toBe(0);
    // Hitting the board cap does not stop a brief being made, and making a brief does not use the board cap.
    expect((await make(app, [a])).res.status).toBe(429);
    const reply = JSON.stringify({
      title: { value: 'A title', quote: 'A title' }, organisation: { value: null, quote: null }, type: { value: null, quote: null },
      deadline: { value: null, quote: null }, application_link: { value: null, quote: null },
      rules: [], documents: [], fees: { value: null, quote: null }, unstated: { age: true, location_nationality: true, education: true, experience: true },
    });
    const briefApp = env({ limit: 1, boardLimit: 1, complete: async () => reply });
    const made = await briefApp.app.fetch(new Request('http://localhost/api/briefs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'A title\nSome text.' }) }));
    expect(made.status).toBe(201);
    expect(briefApp.app.usedToday()).toBe(1);
    const [b] = briefs(briefApp.db, 1);
    expect((await make(briefApp.app, [b])).res.status).toBe(201); // the AI quota is used up, the board cap is not
    expect(count(briefApp.db, 'board_usage')).toBe(1);
    expect((briefApp.db.query('SELECT count FROM board_usage').get() as any).count).toBe(1);
  });

  test('deleting a board does not give the allowance back', async () => {
    const { app, db } = env({ boardLimit: 2 });
    const [a] = briefs(db, 1);
    const one = await make(app, [a]);
    await make(app, [a]);
    expect((await change(app, one.body.id, 'delete', { key: one.body.key })).res.status).toBe(200);
    expect((await make(app, [a])).res.status).toBe(429);
    expect((db.query('SELECT count FROM board_usage').get() as any).count).toBe(2);
  });

  test('a failed creation rolls everything back and uses no allowance', async () => {
    const { app, db } = env({ boardLimit: 1 });
    const [a, b] = briefs(db, 2);
    // Validation failure: an invalid brief.
    expect((await make(app, [a, 'bogus-id'])).res.status).toBe(400);
    expect(count(db, 'boards') + count(db, 'board_items') + count(db, 'board_usage')).toBe(0);
    // Insertion failure: the second item cannot be written, after the board and the first item were.
    db.exec("CREATE TRIGGER force_fail BEFORE INSERT ON board_items WHEN NEW.position = 1 BEGIN SELECT RAISE(ABORT, 'forced failure'); END");
    const failed = await quietly(() => make(app, [a, b]));
    expect(failed.res.status).toBe(500);
    expect(failed.body.error).toContain('Nothing was saved');
    expect(count(db, 'boards') + count(db, 'board_items') + count(db, 'board_usage')).toBe(0);
    db.exec('DROP TRIGGER force_fail');
    expect((await make(app, [a, b])).res.status).toBe(201); // the single allowance was still there
  });
});

describe('3. ids and edits', () => {
  test('an id collision gets a fresh id and leaves the first board alone', async () => {
    const sequence = ['dup-1', 'dup-1', 'dup-2'];
    const { app, db } = env({ newId: () => sequence.shift()! });
    const [a] = briefs(db, 1);
    const first = await make(app, [a], { title: 'First board' });
    const second = await make(app, [a], { title: 'Second board' });
    expect(first.body.id).toBe('dup-1');
    expect(second.res.status).toBe(201);
    expect(second.body.id).toBe('dup-2');
    expect((db.query('SELECT title FROM boards WHERE id = ?').get('dup-1') as any).title).toBe('First board');
    expect(count(db, 'boards')).toBe(2);
    expect((db.query('SELECT count FROM board_usage').get() as any).count).toBe(2);
  });

  test('if no free id can be found nothing is saved and nothing is used', async () => {
    const { app, db } = env({ newId: () => 'same-id' });
    const [a] = briefs(db, 1);
    expect((await make(app, [a])).res.status).toBe(201);
    const second = await quietly(() => make(app, [a]));
    expect(second.res.status).toBe(500);
    expect(count(db, 'boards')).toBe(1);
    expect((db.query('SELECT count FROM board_usage').get() as any).count).toBe(1);
  });

  test('a removed board id is never reused and never served as a board', async () => {
    const sequence = ['gone-1', 'gone-1', 'gone-1', 'fresh-1'];
    const { app, db } = env({ newId: () => sequence.shift()! });
    const [a] = briefs(db, 1);
    const first = await make(app, [a]);
    expect(first.body.id).toBe('gone-1');
    expect((await change(app, 'gone-1', 'delete', { key: first.body.key })).res.status).toBe(200);
    const next = await make(app, [a]);
    expect(next.body.id).toBe('fresh-1'); // the generator offered gone-1 twice more and both were skipped
    const page = await get(app, '/b/gone-1');
    expect(page.status).toBe(410);
    expect(await page.text()).toContain('This board was removed.');
    expect(db.query('SELECT 1 FROM boards WHERE id = ?').get('gone-1')).toBeNull();
    // An id that is only in the tombstone table is skipped and never served either.
    db.query('INSERT INTO removed_boards (id, removed_at) VALUES (?, ?)').run('ghost-1', '2026-12-01T00:00:00Z');
    expect((await get(app, '/b/ghost-1')).status).toBe(410);
  });

  test('concurrent additions never exceed 20 briefs on a board', async () => {
    const { app, db } = env();
    const { id, key } = await created(app, db, 18);
    const extra = briefs(db, 10);
    const results = await Promise.all(extra.map((b) => change(app, id, 'edit', { key, add: [b] })));
    expect(results.filter((r) => r.res.status === 200).length).toBe(2);
    expect(results.filter((r) => r.res.status === 400).length).toBe(8);
    expect(count(db, 'board_items')).toBe(20);
    const mixed = await Promise.all([change(app, id, 'edit', { key, add: [briefs(db, 1)[0]] }), change(app, id, 'edit', { key, add: [briefs(db, 1)[0]] })]);
    expect(mixed.every((r) => r.res.status === 400)).toBe(true);
    expect(count(db, 'board_items')).toBe(20);
  });

  test('additions use the same validation as creation, counted with the existing items', async () => {
    const { app, db } = env();
    const { id, key, ids } = await created(app, db, 3);
    const [fresh] = briefs(db, 1);
    const gone = addBrief(db);
    db.query('DELETE FROM briefs_v2 WHERE id = ?').run(gone);
    db.query('INSERT INTO removed_briefs (id, removed_at) VALUES (?, ?)').run(gone, 'x');
    const bad = await change(app, id, 'edit', { key, add: [link(fresh), 'https://evil.example/r/x', link(gone), link(ids[0]), 'nope'] });
    expect(bad.res.status).toBe(400);
    expect(bad.body.problems.map((p: any) => [p.n, p.reason])).toEqual([
      [2, expect.stringContaining('not a link from this site')], [3, expect.stringContaining('removed')],
      [4, 'is already on this board.'], [5, 'does not match any brief here.'],
    ]);
    expect(count(db, 'board_items')).toBe(3); // nothing from the failed request, not even the valid line
    expect((await change(app, id, 'edit', { key, add: link(fresh) })).res.status).toBe(200);
    expect(count(db, 'board_items')).toBe(4);
    const tooMany = await change(app, id, 'edit', { key, add: briefs(db, 17).map(link) });
    expect(tooMany.res.status).toBe(400);
    expect(tooMany.body.error).toContain('21');
    expect(count(db, 'board_items')).toBe(4);
  });

  test('a failed edit leaves the board exactly as it was', async () => {
    const { app, db } = env();
    const { id, key, ids } = await created(app, db, 2, { description: 'Original' });
    const snapshot = () => JSON.stringify([db.query('SELECT * FROM boards').all(), db.query('SELECT * FROM board_items ORDER BY position').all()]);
    const before = snapshot();
    expect((await change(app, id, 'edit', { key, title: 'New title', add: ['nope-1'] })).res.status).toBe(400);
    expect((await change(app, id, 'edit', { key, title: 'ab' })).res.status).toBe(400);
    expect((await change(app, id, 'edit', { key, title: 'New title', remove: ['not-on-board'] })).res.status).toBe(400);
    expect((await change(app, id, 'edit', { key, remove: ids })).res.status).toBe(400); // a board cannot be emptied
    expect((await change(app, id, 'edit', { key })).res.status).toBe(400); // nothing to change
    expect(snapshot()).toBe(before);
    // An insertion that fails half way: the title change and the first new item are rolled back too.
    const [x, y] = briefs(db, 2);
    db.exec("CREATE TRIGGER force_fail BEFORE INSERT ON board_items WHEN NEW.position = 3 BEGIN SELECT RAISE(ABORT, 'forced failure'); END");
    const failed = await quietly(() => change(app, id, 'edit', { key, title: 'New title', add: [x, y] }));
    expect(failed.res.status).toBe(500);
    expect(snapshot()).toBe(before);
  });

  test('positions of existing items survive additions and removals', async () => {
    const { app, db } = env();
    const [a, b, c] = briefs(db, 3);
    const made = await make(app, [a, b, c]);
    const { id, key } = made.body;
    const positions = () => Object.fromEntries((db.query('SELECT brief_id, position FROM board_items WHERE board_id = ?').all(id) as any[]).map((r) => [r.brief_id, r.position]));
    expect(positions()).toEqual({ [a]: 0, [b]: 1, [c]: 2 });
    const [d, e] = briefs(db, 2);
    expect((await change(app, id, 'edit', { key, remove: [b] })).res.status).toBe(200);
    expect(positions()).toEqual({ [a]: 0, [c]: 2 });
    expect((await change(app, id, 'edit', { key, add: [d] })).res.status).toBe(200);
    expect(positions()).toEqual({ [a]: 0, [c]: 2, [d]: 3 });
    expect((await change(app, id, 'edit', { key, remove: [a], add: [e, b] })).res.status).toBe(200);
    expect(positions()).toEqual({ [c]: 2, [d]: 3, [e]: 4, [b]: 5 });
    const row = db.query('SELECT created_at, updated_at FROM boards WHERE id = ?').get(id) as any;
    expect(row.created_at).toBe(new Date(NOON).toISOString());
  });

  test('an edit changes the title and description, and an edit can never create a board', async () => {
    const { app, db } = env();
    const { id, key } = await created(app, db, 1);
    expect((await change(app, id, 'edit', { key, title: 'Renamed board', description: 'Now described' })).body).toEqual({ updated: true, count: 1 });
    expect(db.query('SELECT title, description FROM boards WHERE id = ?').get(id)).toEqual({ title: 'Renamed board', description: 'Now described' });
    expect((await change(app, id, 'edit', { key, description: '' })).res.status).toBe(200);
    expect((db.query('SELECT description FROM boards WHERE id = ?').get(id) as any).description).toBe('');
    // A never-existing board.
    const [x] = briefs(db, 1);
    const before = [count(db, 'boards'), count(db, 'board_items'), count(db, 'removed_boards'), count(db, 'board_usage')];
    const never = await change(app, 'never-existed', 'edit', { key, title: 'Ghost', add: [x] });
    expect(never.res.status).toBe(404);
    // A deleted board.
    expect((await change(app, id, 'delete', { key })).res.status).toBe(200);
    const deleted = await change(app, id, 'edit', { key, title: 'Back again', add: [x] });
    expect(deleted.res.status).toBe(410);
    expect(deleted.body.error).toBe('This board was removed.');
    expect([count(db, 'boards'), count(db, 'board_items'), count(db, 'removed_boards'), count(db, 'board_usage')]).toEqual([before[0] - 1, 0, 1, before[3]]);
    expect((await change(app, id, 'delete', { key })).res.status).toBe(410);
  });

  test('deleting removes the board, its items and its key hash and keeps only the id and the time', async () => {
    const { app, db } = env();
    const { id, key, ids } = await created(app, db, 2);
    expect((await change(app, id, 'delete', { key })).body).toEqual({ removed: true });
    expect(count(db, 'boards')).toBe(0);
    expect(count(db, 'board_items')).toBe(0);
    expect(db.query('SELECT * FROM removed_boards').all()).toEqual([{ id, removed_at: new Date(NOON).toISOString() }]);
    for (const b of ids) expect((await get(app, `/r/${b}`, { accept: 'text/html' })).status).toBe(200); // the briefs themselves are untouched
    expect((await get(app, `/b/${id}`)).status).toBe(410);
  });
});

describe('4. the edit key', () => {
  test('only the hash is stored, the key is created once and nothing returns it again', async () => {
    const { app, db } = env();
    const { id, key } = await created(app, db, 2);
    const hash = new Bun.CryptoHasher('sha256').update(key).digest('hex');
    expect((db.query('SELECT key_hash FROM boards WHERE id = ?').get(id) as any).key_hash).toBe(hash);
    const dump = JSON.stringify(['boards', 'board_items', 'removed_boards', 'board_usage', 'briefs_v2', 'brief_tokens'].map((t) => db.query(`SELECT * FROM ${t}`).all()));
    expect(dump).not.toContain(key);
    const page = await get(app, `/b/${id}`);
    const outputs = [await page.text()];
    const edit = await change(app, id, 'edit', { key, title: 'Edited title' });
    expect(Object.keys(edit.body).sort()).toEqual(['count', 'updated']);
    outputs.push(JSON.stringify(edit.body), await (await get(app, `/b/${id}`)).text(), await (await get(app, '/boards/new')).text());
    const errors = [
      await change(app, id, 'edit', { key, title: 'x' }), await change(app, id, 'edit', { key, add: ['nope'] }),
      await change(app, id, 'edit', { key: 'short' }), await change(app, id, 'edit', { key: 'A'.repeat(43), title: 'Edited again' }),
      await change(app, 'other-id', 'edit', { key, title: 'Edited again' }),
    ];
    for (const e of errors) outputs.push(JSON.stringify(e.body), [...e.res.headers.values()].join('\n'));
    for (const o of outputs) { expect(o).not.toContain(key); expect(o).not.toContain(hash); }
    expect((db.query('SELECT key_hash FROM boards WHERE id = ?').get(id) as any).key_hash).toBe(hash); // never rotated
    expect(boardMessage('Campus opportunities', 2, `${BASE}/b/${id}`)).not.toContain(key);
  });

  test('the comparison is constant-time and the key is 256 bits from a secure generator', () => {
    const src = readFileSync(join(ROOT, 'boards.ts'), 'utf8');
    expect(src).toContain('timingSafeEqual');
    expect(src).toContain('crypto.getRandomValues(new Uint8Array(32))');
    expect(src).not.toMatch(/Math\.random/);
    expect(src).not.toMatch(/console\.(log|error)/); // nothing is logged here
    expect(readFileSync(join(ROOT, 'app.ts'), 'utf8')).not.toMatch(/console\.\w+\([^)]*(body|key)/);
  });

  test('wrong, malformed, missing and another board\'s key fail and change nothing', async () => {
    const { app, db } = env();
    const one = await created(app, db, 1);
    const two = await created(app, db, 1);
    const before = JSON.stringify(db.query('SELECT * FROM boards ORDER BY id').all());
    for (const action of ['edit', 'delete'] as const) {
      const payload = action === 'edit' ? { title: 'Hacked title' } : {};
      expect((await change(app, one.id, action, { ...payload })).res.status).toBe(400); // missing
      expect((await change(app, one.id, action, { ...payload, key: 'x'.repeat(42) })).res.status).toBe(400); // malformed
      expect((await change(app, one.id, action, { ...payload, key: `${one.key}A` })).res.status).toBe(400);
      expect((await change(app, one.id, action, { ...payload, key: 42 })).res.status).toBe(400);
      const wrong = await change(app, one.id, action, { ...payload, key: 'A'.repeat(43) });
      expect(wrong.res.status).toBe(403);
      expect(wrong.body.code).toBe('key');
      expect((await change(app, one.id, action, { ...payload, key: two.key })).res.status).toBe(403); // another board's key
    }
    expect(JSON.stringify(db.query('SELECT * FROM boards ORDER BY id').all())).toBe(before);
    expect(count(db, 'removed_boards')).toBe(0);
  });

  test('changes need the configured Origin and a same-origin Sec-Fetch-Site', async () => {
    const { app, db } = env();
    const { id, key } = await created(app, db, 1);
    const body = { key, title: 'Origin test' };
    const cases: [string, Record<string, string>][] = [
      ['no origin', { 'content-type': 'application/json' }],
      ['another origin', { ...HDR, origin: 'https://evil.example' }],
      ['another scheme', { ...HDR, origin: 'http://boards.example.test' }],
      ['a trailing path', { ...HDR, origin: `${BASE}/` }],
      ['cross-site', { ...HDR, 'sec-fetch-site': 'cross-site' }],
      ['same-site', { ...HDR, 'sec-fetch-site': 'same-site' }],
      ['none', { ...HDR, 'sec-fetch-site': 'none' }],
    ];
    for (const [name, headers] of cases) {
      for (const action of ['edit', 'delete'] as const) {
        const r = await change(app, id, action, body, headers);
        expect(r.res.status, `${name} ${action}`).toBe(403);
        expect(r.body.code).toBe('origin');
      }
    }
    expect((await change(app, id, 'edit', body, { 'content-type': 'text/plain', origin: BASE })).res.status).toBe(415);
    expect((await post(app, `/api/boards/${id}/edit`, '{"key":', HDR)).status).toBe(400);
    expect((await post(app, `/api/boards/${id}/delete`, JSON.stringify({ key, pad: 'x'.repeat(2000) }), HDR)).status).toBe(413);
    expect((db.query('SELECT title FROM boards WHERE id = ?').get(id) as any).title).toBe('Campus opportunities');
    expect((await change(app, id, 'edit', body, { ...HDR, 'sec-fetch-site': 'same-origin' })).res.status).toBe(200);
    // With no configured address, changing is refused outright (there is nothing to compare with).
    const bare = env({ base: null });
    const [b] = briefs(bare.db, 1);
    const made = await make(bare.app, [b]);
    expect((await change(bare.app, made.body.id, 'edit', { key: made.body.key, title: 'No base' })).res.status).toBe(403);
  });

  test('the key is only readable from the creating response; other methods and addresses do nothing', async () => {
    const { app, db } = env();
    const { id } = await created(app, db, 1);
    for (const path of [`/api/boards/${id}`, `/api/boards`, `/api/boards/${id}/edit`, `/api/boards/${id}/delete`]) expect((await get(app, path)).status, path).toBe(404);
    expect((await app.fetch(new Request(`http://localhost/b/${id}`, { method: 'POST', headers: HDR, body: '{}' }))).status).toBe(404);
  });
});

describe('5. the board page', () => {
  const dated = (db: Database, label: string, deadline: string | null, extra: Spec = {}) => addBrief(db, { title: label, deadline, ...extra });

  test('dated rows come first, soonest first; everything else follows in the order added', async () => {
    const { app, db } = env();
    const late = dated(db, 'Late', '20 December 2026');
    const unverified = dated(db, 'Unverified', '1 December 2026', { status: 'unverified' });
    const none = dated(db, 'None', null);
    const soon = dated(db, 'Soon', '12 December 2026');
    const vague = dated(db, 'Vague', 'rolling basis', { quote: 'Apply on a rolling basis.' });
    const numeric = dated(db, 'Numeric', '01/02/2026', { quote: 'Apply by 01/02/2026.' });
    const mismatch = dated(db, 'Mismatch', '5 December 2026', { quote: 'Apply by 6 December 2026.' });
    const early = dated(db, 'Early', '2 December 2026', { kind: 'early' });
    const removed = dated(db, 'Removed', '4 December 2026');
    db.query('DELETE FROM briefs_v2 WHERE id = ?').run(removed);
    db.query('INSERT INTO removed_briefs (id, removed_at) VALUES (?, ?)').run(removed, 'x');
    const next = dated(db, 'Next', '15 December 2026', { kind: 'v1' });
    const { body } = await make(app, [late, unverified, none, soon, vague, numeric, mismatch, early, removed, next].map(link).filter((l) => !l.endsWith(removed)));
    // The removed brief cannot be added by link, so put it on the board directly, as if it were deleted after being added.
    db.query('INSERT INTO board_items (board_id, brief_id, position, added_at) VALUES (?, ?, 20, ?)').run(body.id, removed, 'x');
    const html = await (await get(app, body.url)).text();
    expect(rowsOf(html)).toEqual([soon, next, late, unverified, none, vague, numeric, mismatch, early, removed]);
    expect(html).not.toContain('Deadline passed'); // the server makes no date comparison; the browser marks rows
    const attrs = parseHtml(html).querySelectorAll('li.board-row').filter((r) => r.dataset.deadlineDate).map((r) => [r.dataset.brief, r.dataset.deadlineDate]);
    expect(attrs).toEqual([[soon, '2026-12-12'], [next, '2026-12-15'], [late, '2026-12-20']]);
    expect(sortRows([])).toEqual([]);
  });

  test('each row shows title, organisation, type, deadline as stated with its label, a fee marker and a link', async () => {
    const { app, db } = env();
    const a = addBrief(db, { title: 'Verified one', org: 'Lantern Trust', type: 'hackathon', deadline: '12 December 2026', fee: 'verified' });
    const b = addBrief(db, { title: 'Doubtful', org: null, type: null, deadline: '9 December 2026', status: 'unverified', fee: 'unverified' });
    const c = addBrief(db, { title: null, org: null, deadline: null, kind: 'v1' });
    const { body } = await make(app, [a, b, c]);
    const html = await (await get(app, body.url)).text();
    const rows = parseHtml(html).querySelectorAll('li.board-row');
    const facts = (n: number) => rows[n].querySelectorAll('dd').map((d) => d.textContent.replace(/\s+/g, ' ').trim());
    const text = (n: number) => rows[n].textContent.replace(/\s+/g, ' ');
    expect(rows.map((r) => r.dataset.brief)).toEqual([a, b, c]);
    expect(rows[0].querySelector('h2')!.textContent).toBe('Verified one');
    expect(facts(0)).toEqual(['Lantern Trust', 'hackathon', '12 December 2026 Quote found']);
    expect(text(0)).toContain('Fee found');
    expect(facts(1)).toEqual(['Not stated', 'Not stated', '9 December 2026 Unverified']);
    expect(text(1)).not.toContain('Fee found'); // only a verified fee gets a marker
    expect(rows[2].querySelector('h2')!.textContent).toBe('Title not stated');
    expect(facts(2)).toEqual(['Not stated', 'fellowship', 'Not stated Not stated']);
    for (const [i, id] of [a, b, c].entries()) expect(rows[i].querySelector('a')!.href).toBe(`/r/${id}`);
  });

  test('a brief deleted after it was added shows a plain removed row, and the page still works', async () => {
    const { app, db } = env();
    const [a, b] = briefs(db, 2);
    const { body } = await make(app, [a, b]);
    db.query('DELETE FROM briefs_v2 WHERE id = ?').run(b);
    db.query('INSERT INTO removed_briefs (id, removed_at) VALUES (?, ?)').run(b, 'x');
    const res = await get(app, body.url);
    expect(res.status).toBe(200);
    const html = await res.text();
    const gone = parseHtml(html).querySelectorAll('li.board-gone');
    expect(gone.length).toBe(1);
    expect(gone[0].textContent).toBe('This brief was removed');
    expect(gone[0].querySelectorAll('a').length).toBe(0);
    expect(html).toContain('1 opportunity<'); // only briefs that still exist are counted
  });

  test('the page needs no JavaScript to read, and always carries the public-board caveat', async () => {
    const { app, db } = env();
    const [a] = briefs(db, 1);
    const { body } = await make(app, [a], { title: 'Readable board', description: 'Read me without a script' });
    const html = await (await get(app, body.url)).text();
    const dom = parseHtml(html);
    expect(dom.querySelector('h1')!.textContent).toBe('Readable board');
    expect(html).toContain('Read me without a script');
    expect(html).toContain('1 opportunity');
    expect(html).toContain('Boards are public. Each brief is made from user-pasted text and is not verified with the organiser.');
    // Everything that needs a script (sharing, editing, deleting) is hidden until the script shows it.
    for (const id of ['board-edit', 'board-delete', 'board-notice']) expect(dom.querySelector(`#${id}`)!.hidden).toBe(true);
    expect(dom.querySelector('.share')!.hidden).toBe(true);
    // Scripts are files, never inline; no inline style or handler.
    const scripts = dom.querySelectorAll('script');
    expect(scripts.map((s) => s.attrs.src)).toEqual(['/board.js']);
    expect(html).not.toMatch(/\sstyle=|<style|\son[a-z]+=|<img|<iframe/i);
    expect(html).toContain('<link rel="stylesheet" href="/style.css">');
  });

  test('missing boards are 404 and removed boards are 410, in the same page style', async () => {
    const { app, db } = env();
    const { id, key } = await created(app, db, 1);
    const missing = await get(app, '/b/does-not-exist');
    expect(missing.status).toBe(404);
    const html = await missing.text();
    expect(html).toContain('Board not found');
    expect(html).toContain('site-head');
    expect(html).toContain('<link rel="stylesheet" href="/style.css">');
    for (const path of ['/b/', '/b/a/b', '/b/' + 'a'.repeat(65), '/b/<script>']) expect((await get(app, path)).status, path).toBe(404);
    await change(app, id, 'delete', { key });
    const gone = await get(app, `/b/${id}`);
    expect(gone.status).toBe(410);
    expect(await gone.text()).toContain('<p class="value">This board was removed.</p>');
  });

  test('link-preview tags come from the title and the configured address, are escaped, and name the next deadline', async () => {
    const { app, db } = env();
    const past = dated(db, 'Past', '1 December 2026');
    const soon = dated(db, 'Soon', '12 December 2026');
    const later = dated(db, 'Later', '20 December 2026');
    const { body } = await make(app, [past, later, soon], { title: 'Winter "picks" <b>&</b>' });
    const spoofed = await get(app, body.url, { host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' });
    const html = await spoofed.text();
    expect(html).toContain('<meta property="og:title" content="Winter &quot;picks&quot; &lt;b&gt;&amp;&lt;/b&gt;">');
    expect(html).toContain('<title>Winter &quot;picks&quot; &lt;b&gt;&amp;&lt;/b&gt; · OpportunityKit</title>');
    expect(html).toContain('3 opportunities. Next deadline: 12 December 2026.');
    expect(html).toContain(`<link rel="canonical" href="${BASE}/b/${body.id}">`);
    expect(html).toContain(`<meta property="og:url" content="${BASE}/b/${body.id}">`);
    expect(html).not.toContain('evil.example');
    // All deadlines passed: no deadline in the description. None known: same.
    const old = env({ now: () => Date.UTC(2027, 0, 1) });
    const o = addBrief(old.db, { deadline: '12 December 2026' });
    const made = await make(old.app, [o]);
    const oldHtml = await (await get(old.app, made.body.url)).text();
    expect(oldHtml).toContain('1 opportunity.');
    expect(oldHtml).not.toContain('Next deadline');
    // Without a configured address there is no canonical or og:url, and no address is guessed from the request.
    const bare = env({ base: null });
    const [x] = briefs(bare.db, 1);
    const m2 = await make(bare.app, [x]);
    const bareHtml = await (await get(bare.app, m2.body.url, { host: 'evil.example' })).text();
    expect(bareHtml).not.toContain('canonical');
    expect(bareHtml).not.toContain('og:url');
  });

  test('titles, descriptions and brief fields are escaped, and descriptions are never links', async () => {
    const { app, db } = env();
    const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const b = addBrief(db, { title: evil, org: '"><svg onload=alert(3)>', type: '<b>type</b>', deadline: '12 December 2026 <i>x</i>', quote: 'Apply by 12 December 2026 <i>x</i>.' });
    const { res, body } = await make(app, [b], { title: `T ${evil}`, description: `See https://evil.example/phish and <a href="https://evil.example">click</a> ${evil}` });
    expect(res.status).toBe(201);
    const html = await (await get(app, body.url)).text();
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('<a href="https://evil.example"');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('See https://evil.example/phish and &lt;a href=&quot;https://evil.example&quot;&gt;click&lt;/a&gt;');
    const dom = parseHtml(html);
    for (const a of dom.querySelectorAll('a')) expect(['/', '/workspace', '/boards/new', '/library', 'https://wa.me/', `/r/${b}`].includes(a.href), a.href).toBe(true);
    expect(dom.querySelector('.board-description')!.querySelectorAll('a').length).toBe(0);
    expect(dom.querySelector('h1')!.textContent).toBe(`T ${evil}`); // shown as text
    // The preview tags carry no raw markup either.
    for (const m of html.matchAll(/<meta property="og:[a-z]+" content="([^"]*)">/g)) expect(m[1]).not.toMatch(/[<>]/);
    // The create page escapes a prefill too.
    const attack = await (await get(app, '/boards/new?brief=%22%3E%3Cscript%3Ealert(1)%3C/script%3E')).text();
    expect(attack).not.toContain('<script>alert');
    expect(parseHtml(attack).querySelector('textarea')!.textContent).toBe('');
  });

  test('browser: rejected-line text and server errors are set as text, never as HTML', async () => {
    const { app, db } = env();
    const html = await (await get(app, '/boards/new')).text();
    const page = loadPage(html, { path: '/boards/new' });
    page.window.fetch = (url: string, init: any) => app.fetch(new Request(`${BASE}${url}`, { ...init, headers: { ...init.headers, origin: BASE } }));
    mountNewBoard(page.document, page.window);
    page.byId('board-title-input').value = 'A fine title';
    page.byId('board-briefs-input').value = '<img src=x onerror=alert(1)>';
    await page.byId('board-form').dispatch('submit', { preventDefault() {} });
    const message = page.byId('board-message');
    expect(message.textContent).toContain('("<img src=x onerror=alert(1)>")');
    expect(message.children.length).toBe(0); // no element was built from the text
    expect(message.classList.contains('error')).toBe(true);
    for (const name of ['boards.js', 'board.js', 'boardkeys.js']) {
      const src = readFileSync(join(PUBLIC, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
      expect(src, name).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|document\.cookie|sessionStorage|indexedDB/);
    }
  });

  test('browser: "Deadline passed" comes from the browser date and only marks strictly dated rows', async () => {
    const { app, db } = env();
    const past = addBrief(db, { title: 'Past', deadline: '1 December 2026' });
    const today = addBrief(db, { title: 'Today', deadline: '3 December 2026' });
    const future = addBrief(db, { title: 'Future', deadline: '20 December 2026' });
    const unverified = addBrief(db, { title: 'Doubt', deadline: '1 November 2026', status: 'unverified' });
    const none = addBrief(db, { title: 'None', deadline: null });
    const { body } = await make(app, [past, today, future, unverified, none]);
    const page = loadPage(await (await get(app, body.url)).text(), { path: body.url });
    markPassed(page.document, { y: 2026, m: 12, d: 3 });
    const marked = page.$$('.deadline-passed');
    expect(marked.length).toBe(1);
    expect(marked[0].textContent).toBe('Deadline passed');
    let owner = marked[0] as any;
    while (owner && !owner.dataset.brief) owner = owner.parent;
    expect(owner.dataset.brief).toBe(past);
    markPassed(page.document, { y: 2026, m: 12, d: 3 }); // running twice adds nothing
    expect(page.$$('.deadline-passed').length).toBe(1);
    markPassed(page.document, { y: 2027, m: 1, d: 1 });
    expect(page.$$('.deadline-passed').length).toBe(3); // past, today, future: the two undated or unverified rows never get one
  });

  test('sharing: Copy link confirms, WhatsApp carries the title, the count and the board address from the configured base', async () => {
    const { app, db } = env();
    const { id } = await created(app, db, 3, { title: 'Share me' });
    const page = loadPage(await (await get(app, `/b/${id}`)).text(), { origin: 'https://other.example', path: `/b/${id}` });
    mountBoardShare(page.document, page.window);
    expect(page.$('.share').hidden).toBe(false);
    const href = page.byId('whatsapp').href;
    expect(href.startsWith('https://wa.me/?text=')).toBe(true);
    expect(decodeURIComponent(href.slice('https://wa.me/?text='.length))).toBe(`Share me\n3 opportunities\nOpen the board: ${BASE}/b/${id}`);
    await page.byId('copy').dispatch('click', {});
    expect(page.copied).toEqual([`${BASE}/b/${id}`]);
    expect(page.byId('copy-status').textContent).toBe('Link copied.');
    const nobody = loadPage(await (await get(app, `/b/${id}`)).text(), { path: `/b/${id}`, clipboard: false });
    (nobody.document as any).execCommand = () => false; // no clipboard and no copy command either
    mountBoardShare(nobody.document, nobody.window);
    await nobody.byId('copy').dispatch('click', {});
    expect(nobody.byId('copy-status').textContent).toContain('Could not copy');
    expect(boardMessage('', 1, 'https://x.test/b/1')).toBe('Opportunity board\n1 opportunity\nOpen the board: https://x.test/b/1');
  });

  test('the create page: form, prefill from ?brief=, your boards, and links from the workspace and from each brief', async () => {
    const { app, db } = env();
    const [a] = briefs(db, 1);
    const res = await get(app, `/boards/new?brief=${a}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
    const html = await res.text();
    const dom = parseHtml(html);
    expect(dom.querySelectorAll('h1').length).toBe(1);
    expect(dom.querySelector('textarea')!.textContent).toBe(`${BASE}/r/${a}`);
    for (const id of ['board-title-input', 'board-description-input', 'board-briefs-input', 'board-submit', 'my-boards-list']) expect(dom.querySelector(`#${id}`), id).not.toBeNull();
    expect(html).toContain('Your boards on this device');
    expect(dom.querySelectorAll('script').map((s) => s.attrs.src)).toEqual(['/boards.js']);
    expect(parseHtml(await (await get(app, '/boards/new')).text()).querySelector('textarea')!.textContent).toBe('');
    expect(readFileSync(join(PUBLIC, 'workspace.html'), 'utf8')).toContain('<a class="btn alt" href="/boards/new">Create a board</a>');
    const brief = await (await get(app, `/r/${a}`, { accept: 'text/html' })).text();
    expect(brief).toContain(`<a class="btn alt" id="add-to-board" href="/boards/new?brief=${a}">Add to a board</a>`);
    for (const f of ['/boardkeys.js', '/boards.js', '/board.js']) expect((await get(app, f)).status, f).toBe(200);
  });

  test('pages and API responses carry the unchanged security headers', async () => {
    const { app, db } = env();
    const { id, key } = await created(app, db, 1);
    const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    const responses = [await get(app, '/boards/new'), await get(app, `/b/${id}`), await get(app, '/b/nope'), await make(app, ['nope']).then((r) => r.res), await change(app, id, 'edit', { key, title: 'Header test' }).then((r) => r.res), await change(app, id, 'delete', { key }).then((r) => r.res), await get(app, `/b/${id}`)];
    for (const r of responses) {
      expect(r.headers.get('content-security-policy')).toBe(csp);
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    }
  });
});

describe('6. this device: the key map, the warning and the edit controls', () => {
  const KEY = 'K'.repeat(43);

  test('keys are kept under their own storage key as a map of board id to key and title; the list shows links only', async () => {
    const page = loadPage('<html><body></body></html>', { stored: { 'opportunitykit:delete:b1': 'D'.repeat(43), 'opportunitykit:checklist:b1': '[0]' } });
    expect(saveBoard(page.window, 'board-1', KEY, 'First board')).toBe(true);
    expect(saveBoard(page.window, 'board-2', 'Z'.repeat(43), 'Second board')).toBe(true);
    expect(BOARDS_KEY).toBe('opportunitykit:boards');
    expect(JSON.parse(page.data.get(BOARDS_KEY)!)).toEqual({ 'board-1': { key: KEY, title: 'First board' }, 'board-2': { key: 'Z'.repeat(43), title: 'Second board' } });
    expect(page.data.get('opportunitykit:delete:b1')).toBe('D'.repeat(43)); // the other kinds of data are untouched
    expect(page.data.get('opportunitykit:checklist:b1')).toBe('[0]');
    expect(loadBoardKey(page.window, 'board-1')).toBe(KEY);
    expect(loadBoardKey(page.window, 'nope')).toBeNull();
    expect(listBoards(page.window)).toEqual([{ id: 'board-1', title: 'First board' }, { id: 'board-2', title: 'Second board' }]);
    expect(JSON.stringify(listBoards(page.window))).not.toContain(KEY);
    expect(removeBoard(page.window, 'board-1')).toBe(true);
    expect(listBoards(page.window).map((b: any) => b.id)).toEqual(['board-2']);
    expect(removeBoard(page.window, 'board-2')).toBe(true);
    expect(page.data.has(BOARDS_KEY)).toBe(false);
    expect(saveBoard(page.window, 'bad id!', KEY, 't')).toBe(false);
    expect(saveBoard(page.window, 'board-3', 'short', 't')).toBe(false);
  });

  test('malformed storage counts as empty, and every access survives blocked, full or missing storage', () => {
    for (const stored of ['not json', '[1,2]', '{"a":{"key":"short"}}', '{"a b":{"key":"' + KEY + '"}}', 'null']) {
      const page = loadPage('<html></html>', { stored: { [BOARDS_KEY]: stored } });
      expect(listBoards(page.window), stored).toEqual([]);
      expect(loadBoardKey(page.window, 'a')).toBeNull();
    }
    for (const storage of ['blocked', 'quota', 'missing'] as const) {
      const page = loadPage('<html></html>', { storage });
      expect(saveBoard(page.window, 'board-1', KEY, 't'), storage).toBe(false);
      expect(() => { loadBoardKey(page.window, 'board-1'); listBoards(page.window); removeBoard(page.window, 'board-1'); }).not.toThrow();
    }
  });

  test('creating from the page: the key goes to this device only, and the board opens', async () => {
    const { app, db } = env();
    const ids = briefs(db, 2);
    const page = loadPage(await (await get(app, '/boards/new')).text(), { path: '/boards/new' });
    page.window.fetch = (url: string, init: any) => app.fetch(new Request(`${BASE}${url}`, { ...init, headers: { ...init.headers, origin: BASE } }));
    mountNewBoard(page.document, page.window);
    page.byId('board-title-input').value = 'From the page';
    page.byId('board-briefs-input').value = `${link(ids[0])}\n${ids[1]}`;
    await page.byId('board-form').dispatch('submit', { preventDefault() {} });
    const boardId = (db.query('SELECT id FROM boards').get() as any).id;
    expect(page.navigations).toEqual([`/b/${boardId}`]);
    const stored = JSON.parse(page.data.get(BOARDS_KEY)!);
    expect(stored[boardId].title).toBe('From the page');
    expect(new Bun.CryptoHasher('sha256').update(stored[boardId].key).digest('hex')).toBe((db.query('SELECT key_hash FROM boards').get() as any).key_hash);
    expect(page.navigations.join('')).not.toContain(stored[boardId].key); // never in a URL
    expect(page.byId('board-message').textContent).toBe('Board ready. Opening it…');
    // The list of boards made on this device shows links only.
    const again = loadPage(await (await get(app, '/boards/new')).text(), { stored: { [BOARDS_KEY]: page.data.get(BOARDS_KEY)! } });
    mountNewBoard(again.document, again.window);
    const links = again.$$('#my-boards-list a');
    expect(links.map((l) => [l.href, l.textContent])).toEqual([[`/b/${boardId}`, 'From the page']]);
    expect(again.byId('my-boards-empty').hidden).toBe(true);
    expect(again.byId('my-boards-list').textContent).not.toContain(stored[boardId].key);
  });

  test('if the device cannot save the key, the board still opens and the warning is shown there; viewing and sharing still work', async () => {
    const { app, db } = env();
    const [a] = briefs(db, 1);
    for (const storage of ['quota', 'blocked', 'missing'] as const) {
      const page = loadPage(await (await get(app, '/boards/new')).text(), { storage, path: '/boards/new' });
      page.window.fetch = (url: string, init: any) => app.fetch(new Request(`${BASE}${url}`, { ...init, headers: { ...init.headers, origin: BASE } }));
      mountNewBoard(page.document, page.window);
      page.byId('board-title-input').value = 'No storage';
      page.byId('board-briefs-input').value = a;
      await page.byId('board-form').dispatch('submit', { preventDefault() {} });
      const boardId = (db.query('SELECT id FROM boards ORDER BY created_at DESC, rowid DESC').get() as any).id;
      expect(page.navigations, storage).toEqual([`/b/${boardId}?saved=0`]);
      expect(page.byId('board-message').textContent).toContain("couldn't save the key");
      expect(page.byId('board-message').textContent).toContain('editing may not be possible later');
      // The board page: a warning appears, sharing works, editing stays hidden.
      const view = loadPage(await (await get(app, `/b/${boardId}`)).text(), { storage, path: `/b/${boardId}` });
      view.window.location.search = '?saved=0';
      mountNotice(view.document, view.window);
      mountBoardShare(view.document, view.window);
      mountBoardEdit(view.document, view.window);
      expect(view.byId('board-notice').hidden).toBe(false);
      expect(view.byId('board-notice').textContent).toContain('could not keep the key');
      expect(view.$('.share').hidden).toBe(false);
      expect(view.byId('board-edit').hidden).toBe(true);
      expect(view.byId('board-delete').hidden).toBe(true);
      const plain = loadPage(await (await get(app, `/b/${boardId}`)).text(), { storage });
      mountNotice(plain.document, plain.window);
      expect(plain.byId('board-notice').hidden).toBe(true); // no warning unless the device said so
    }
  });

  test('edit controls appear only on a device holding the board key, and work against the real server', async () => {
    const { app, db } = env();
    const { id, key, ids } = await created(app, db, 3, { title: 'Editable', description: 'Old words' });
    const html = await (await get(app, `/b/${id}`)).text();
    const without = loadPage(html, { path: `/b/${id}` });
    mountBoardEdit(without.document, without.window);
    expect(without.byId('board-edit').hidden).toBe(true);
    expect(without.$$('.board-remove').length).toBe(0);
    const other = loadPage(html, { path: `/b/${id}`, stored: { [BOARDS_KEY]: JSON.stringify({ 'other-board': { key, title: 'x' } }) } }); // a key for another board
    mountBoardEdit(other.document, other.window);
    expect(other.byId('board-edit').hidden).toBe(true);

    const calls: { url: string; body: any }[] = [];
    const page = loadPage(html, { path: `/b/${id}`, stored: { [BOARDS_KEY]: JSON.stringify({ [id]: { key, title: 'Editable' } }) } });
    page.window.fetch = (url: string, init: any) => { calls.push({ url, body: JSON.parse(init.body) }); return app.fetch(new Request(`${BASE}${url}`, { ...init, headers: { ...init.headers, origin: BASE } })); };
    mountBoardEdit(page.document, page.window);
    expect(page.byId('board-edit').hidden).toBe(false);
    expect(page.byId('board-delete').hidden).toBe(false);
    expect(page.byId('edit-title').value).toBe('Editable');
    expect(page.byId('edit-description').value).toBe('Old words');
    expect(page.$$('.board-remove').length).toBe(3);
    // Rename.
    page.byId('edit-title').value = 'Renamed on the page';
    await page.byId('edit-form').dispatch('submit', { preventDefault() {} });
    expect((db.query('SELECT title FROM boards WHERE id = ?').get(id) as any).title).toBe('Renamed on the page');
    expect(JSON.parse(page.data.get(BOARDS_KEY)!)[id].title).toBe('Renamed on the page');
    expect(page.navigations.at(-1)).toBe(`/b/${id}`);
    // Add, with the server's validation error shown as text.
    page.byId('add-briefs').value = 'nope';
    await page.byId('add-form').dispatch('submit', { preventDefault() {} });
    expect(page.byId('edit-status').textContent).toContain('does not match any brief here');
    expect(page.byId('edit-status').classList.contains('error')).toBe(true);
    const [extra] = briefs(db, 1);
    page.byId('add-briefs').value = extra;
    await page.byId('add-form').dispatch('submit', { preventDefault() {} });
    expect(count(db, 'board_items')).toBe(4);
    // Remove needs a second click.
    const first = page.$$('.board-remove')[0];
    await first.dispatch('click', {});
    expect(first.textContent).toBe('Click again to remove');
    expect(count(db, 'board_items')).toBe(4);
    await first.dispatch('click', {});
    expect(count(db, 'board_items')).toBe(3);
    expect(db.query('SELECT 1 FROM board_items WHERE brief_id = ?').get(ids[0])).toBeNull();
    // The key travels in the body of a POST to this site, never in an address.
    expect(calls.every((c) => c.body.key === key && !c.url.includes(key) && c.url.startsWith(`/api/boards/${id}/`))).toBe(true);
  });

  test('delete: confirmation first, then the board and the device key are removed and the address shows the removed page', async () => {
    const { app, db } = env();
    const { id, key } = await created(app, db, 1);
    const page = loadPage(await (await get(app, `/b/${id}`)).text(), { path: `/b/${id}`, stored: { [BOARDS_KEY]: JSON.stringify({ [id]: { key, title: 'x' }, 'keep-me': { key: 'Q'.repeat(43), title: 'y' } }) } });
    page.window.fetch = (url: string, init: any) => app.fetch(new Request(`${BASE}${url}`, { ...init, headers: { ...init.headers, origin: BASE } }));
    mountBoardEdit(page.document, page.window);
    expect(page.byId('board-delete-confirm').hidden).toBe(true);
    await page.byId('board-delete-open').dispatch('click', {});
    expect(page.byId('board-delete-confirm').hidden).toBe(false);
    expect(count(db, 'boards')).toBe(1); // nothing happens before the confirmation
    await page.byId('board-delete-cancel').dispatch('click', {});
    expect(page.byId('board-delete-confirm').hidden).toBe(true);
    expect(count(db, 'boards')).toBe(1);
    await page.byId('board-delete-open').dispatch('click', {});
    await page.byId('board-delete-yes').dispatch('click', {});
    expect(count(db, 'boards')).toBe(0);
    expect(Object.keys(JSON.parse(page.data.get(BOARDS_KEY)!))).toEqual(['keep-me']); // only the matching entry went
    expect(page.navigations).toEqual([`/b/${id}`]);
    expect((await get(app, `/b/${id}`)).status).toBe(410);
    // A failed delete (wrong key on this device) keeps the entry and says why.
    const second = await created(app, db, 1);
    const wrong = loadPage(await (await get(app, `/b/${second.id}`)).text(), { path: `/b/${second.id}`, stored: { [BOARDS_KEY]: JSON.stringify({ [second.id]: { key: 'W'.repeat(43), title: 'x' } }) } });
    wrong.window.fetch = (url: string, init: any) => app.fetch(new Request(`${BASE}${url}`, { ...init, headers: { ...init.headers, origin: BASE } }));
    mountBoardEdit(wrong.document, wrong.window);
    await wrong.byId('board-delete-yes').dispatch('click', {});
    expect(wrong.byId('board-delete-status').textContent).toContain('does not match');
    expect(loadBoardKey(wrong.window, second.id)).not.toBeNull();
    expect(count(db, 'boards')).toBe(1);
  });
});

describe('7. safety: nothing else changes', () => {
  test('every board action leaves briefs, keys, tombstones, locks and the AI quota exactly as they were, and calls no AI', async () => {
    const { app, db } = env();
    const ids = briefs(db, 6);
    db.query('INSERT INTO brief_tokens (brief_id, token_hash) VALUES (?, ?)').run(ids[0], 'h');
    db.query('INSERT INTO removed_briefs (id, removed_at) VALUES (?, ?)').run('old-brief', 'x');
    db.query('INSERT INTO ai_usage (day, count) VALUES (?, 3)').run('2026-12-03');
    db.query('INSERT INTO records (id, input_text, title) VALUES (?, ?, ?)').run('early-1', 't', 'Early');
    const tables = ['briefs_v2', 'briefs', 'records', 'brief_tokens', 'removed_briefs', 'ai_usage', 'locks'];
    const snapshot = () => JSON.stringify(tables.map((t) => db.query(`SELECT * FROM ${t}`).all()));
    const before = snapshot();
    const calls = aiCalls;
    const { body } = await make(app, ids.slice(0, 3).map(link));
    await change(app, body.id, 'edit', { key: body.key, add: [ids[3]], remove: [ids[0]], title: 'Safe title' });
    await get(app, body.url);
    await get(app, '/boards/new');
    await make(app, ['nope']); // a failure
    await change(app, body.id, 'delete', { key: body.key });
    expect(snapshot()).toBe(before);
    expect(aiCalls).toBe(calls);
    expect(app.usedToday()).toBe(3);
    for (const id of ids) expect((await get(app, `/r/${id}`, { accept: 'text/html' })).status).toBe(200);
  });

  test('the board code cannot reach the AI: it imports none, reads no environment, and uses no inline style, script or colour', () => {
    for (const f of ['boards.ts', 'boardpages.ts']) {
      const src = readFileSync(join(ROOT, f), 'utf8');
      expect(src, f).not.toMatch(/from '\.\/ai'|complete\(|process\.env|Bun\.env|bun:test|tests\//);
      expect(src, f).not.toMatch(/\sstyle=|<style|\son(click|load|error)=/);
    }
    // The new CSS is appended, uses the design tokens (no colour of its own) and keeps the size floors.
    const css = readFileSync(join(PUBLIC, 'style.css'), 'utf8');
    const block = css.slice(css.indexOf('/* ---- Opportunity boards.'));
    expect(block.length).toBeGreaterThan(500);
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
    // Prompt 10: sizes are tokens (var(--text-…)), so they are read as their values; every size in the block must be one of them.
    const sizes = [...resolveTokens(css).slice(resolveTokens(css).indexOf('/* ---- Opportunity boards.')).matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(sizes.length).toBeGreaterThan(0);
    for (const v of sizes) { expect(v, v).toMatch(/^\d+px$/); expect(parseFloat(v)).toBeGreaterThanOrEqual(16); }
    expect(css.indexOf('/* ---- Opportunity boards.')).toBeGreaterThan(css.indexOf('"Ask the organiser"'));
  });

  test('tables are added, never changed: starting twice on a database with data keeps every record', () => {
    const { app, db, dbPath } = env();
    const [a] = briefs(db, 1);
    db.query('INSERT INTO removed_boards (id, removed_at) VALUES (?, ?)').run('r-1', 'x');
    const rows = JSON.stringify(db.query('SELECT * FROM briefs_v2').all());
    const again = new Database(dbPath);
    createApp({ db: again, complete: stubComplete, dailyLimit: 5, publicDir: PUBLIC, publicBaseUrl: BASE });
    expect(JSON.stringify(again.query('SELECT * FROM briefs_v2').all())).toBe(rows);
    expect(count(again, 'removed_boards')).toBe(1);
    const names = (again.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('boards','board_items','removed_boards','board_usage')").all() as any[]).map((r) => r.name).sort();
    expect(names).toEqual(['board_items', 'board_usage', 'boards', 'removed_boards']);
    expect(a).toBeTruthy();
    expect(MAX_DAILY_LIMIT).toBe(50);
    void app;
  });

  test('this file used a stubbed AI and temporary databases: the AI was never called and the production database is unchanged', () => {
    expect(aiCalls).toBe(0);
    if (prodBefore) {
      expect(statSync(PROD_DB).size).toBe(prodBefore.size);
      expect(statSync(PROD_DB).mtimeMs).toBe(prodBefore.mtime);
    }
  });
});
