// The personal library. Every test builds its own app with a STUBBED AI (which fails the test if it is ever called) and a SEPARATE
// temporary database. They never touch ./data/app.db and never call the real model. Browser scripts are run for real against the
// HTML the server sends, in a small stand-in page (see fake-dom.ts): it is not a browser, so layout, real focus, the real clipboard
// and real localStorage are covered only by tests/browser-check.mjs, which is run by hand.
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app';
import {
  LIBRARY_KEY, MAX_ENTRIES, MAX_TITLE, STATUSES, arrange, cleanEntry, copyText, createLibrary, documentsReady, makeSnapshot, parseLibrary, readyText, serializeLibrary,
} from '../public/librarystore.js';
import { MEMORY_WARNING, mountLibrary, mountSaveAll, mountSaveButton, saveAllMessage, snapshotFromBrief, snapshotFromRow } from '../public/library.js';
import { storageKey } from '../public/checklist.js';
import { El, loadPage, parseHtml } from './fake-dom';
import { resolveTokens } from './css-tokens';

const ROOT = join(import.meta.dir, '..');
const PUBLIC = join(ROOT, 'public');
const PROD_DB = join(ROOT, 'data', 'app.db');
const prodBefore = existsSync(PROD_DB) ? { size: statSync(PROD_DB).size, mtime: statSync(PROD_DB).mtimeMs } : null;
const BASE = 'https://library.example.test';
const HDR = { 'content-type': 'application/json', origin: BASE, 'sec-fetch-site': 'same-origin' };
const NOON = Date.UTC(2026, 11, 3, 12, 0, 0);
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const TODAY = { y: 2026, m: 12, d: 3 };
const clock = (y = 2026, m = 12, d = 3) => () => new Date(y, m - 1, d, 12, 0, 0);

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

let aiCalls = 0;
const stubComplete = async () => { aiCalls++; throw new Error('The AI must never be called by a library action'); };
type App = ReturnType<typeof createApp>;

function env() {
  const dir = mkdtempSync(join(tmpdir(), 'opportunitykit-library-'));
  dirs.push(dir);
  const db = new Database(join(dir, 'test.db'), { create: true });
  const app = createApp({ db, complete: stubComplete, isRefusal: () => false, dailyLimit: 5, publicDir: PUBLIC, publicBaseUrl: BASE, now: () => NOON });
  return { app, db };
}

// ---- Fixtures
let seq = 0;
type Spec = { id?: string; title?: string | null; org?: string | null; deadline?: string | null; quote?: string | null; status?: string; docs?: number | null; kind?: 'v2' | 'v1' };
const f = (value: string | null, quote: string | null, status = 'verified') => ({ value, quote, status: value === null ? 'not_stated' : status });
function addBrief(db: Database, s: Spec = {}): string {
  const n = ++seq;
  const id = s.id ?? `brief-${n}`;
  const title = s.title === undefined ? `Opportunity ${n}` : s.title;
  const deadline = s.deadline === undefined ? '12 December 2026' : s.deadline;
  const quote = s.quote === undefined ? (deadline === null ? null : `Apply by ${deadline}.`) : s.quote;
  const fields = JSON.stringify({
    title: f(title, title), organisation: f(s.org === undefined ? `Org ${n}` : s.org, `Org ${n}`), type: f('fellowship', 'fellowship'),
    deadline: f(deadline, quote, s.status ?? 'verified'), application_link: f(null, null),
  });
  const docs = s.docs === undefined ? 3 : s.docs;
  if ((s.kind ?? 'v2') === 'v2') {
    const documents = Array.from({ length: docs ?? 0 }, (_, i) => ({ name: `Document ${i + 1}`, quote: `Document ${i + 1}`, status: 'verified' }));
    db.query('INSERT INTO briefs_v2 (id, format_version, original_text, norm_hash, fields_json, analysis_json, char_count, model, prompt_version) VALUES (?, 2, ?, ?, ?, ?, 10, NULL, 1)')
      .run(id, `text ${n}`, `hash-${id}`, fields, JSON.stringify({ rules: [], documents, fees: { value: null, quote: null, status: 'not_stated' }, unstated: {} }));
  } else {
    db.query('INSERT INTO briefs (id, format_version, original_text, norm_hash, fields_json, char_count, model, prompt_version) VALUES (?, 1, ?, ?, ?, 10, NULL, 1)').run(id, `text ${n}`, `hash-${id}`, fields);
  }
  return id;
}
const get = (app: App, path: string) => app.fetch(new Request(`http://localhost${path}`));
const html = async (app: App, path: string) => (await get(app, path)).text();
const briefPage = async (app: App, id: string) => html(app, `/r/${id}`);
async function makeBoard(app: App, ids: string[]) {
  const res = await app.fetch(new Request('http://localhost/api/boards', { method: 'POST', headers: HDR, body: JSON.stringify({ title: 'Club picks', briefs: ids.map((i) => `${BASE}/r/${i}`) }) }));
  return ((await res.json()) as any).id as string;
}

// A valid stored entry, and storage with a controllable state.
let n = 0;
const entry = (o: Record<string, unknown> = {}) => {
  const id = (o.id as string) ?? `saved-${++n}`;
  return { id, title: `Saved ${id}`, organisation: 'Org', deadlineText: '12 December 2026', deadlineDate: '2026-12-12', deadlineStatus: 'verified', documents: 3, path: `/r/${id}`, status: 'saved', savedAt: NOW + n, updatedAt: NOW + n, ...o };
};
const stored = (...entries: any[]) => ({ [LIBRARY_KEY]: serializeLibrary(entries) });
const readBack = (page: { data: Map<string, string> }) => parseLibrary(page.data.get(LIBRARY_KEY));
const libraryHtml = readFileSync(join(PUBLIC, 'library.html'), 'utf8');

/** Window with storage that can be turned on and off while the page is open. */
function switchable(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const state = { readable: true, writable: true, sets: [] as string[], removes: [] as string[] };
  const storage = {
    getItem: (k: string) => { if (!state.readable) throw new Error('SecurityError'); return data.get(k) ?? null; },
    setItem: (k: string, v: string) => { if (!state.writable) throw new Error('QuotaExceededError'); state.sets.push(k); data.set(k, v); },
    removeItem: (k: string) => { if (!state.writable) throw new Error('QuotaExceededError'); state.removes.push(k); data.delete(k); },
  };
  const win: any = {};
  Object.defineProperty(win, 'localStorage', { get() { if (!state.readable && !state.writable) throw new Error('blocked'); return storage; } });
  return { win, data, state };
}

const walk = (root: El): El[] => root.children.flatMap((c) => [c, ...walk(c)]);
const nobodyFocused = (page: { root: El }) => expect(walk(page.root).filter((e) => e.focused).map((e) => e.id || e.tagName)).toEqual([]);

// ===========================================================================================================
describe('1. the allowlist and validation (pure module)', () => {
  test('a valid entry survives and only the allowed fields remain', () => {
    const e = cleanEntry({ ...entry({ id: 'abc-1' }), secret: 'x', eligibilityAnswers: { age: 'yes' }, notes: 'my notes', originalText: 'whole announcement' }, true)!;
    expect(Object.keys(e).sort()).toEqual(['deadlineDate', 'deadlineStatus', 'deadlineText', 'documents', 'id', 'organisation', 'path', 'savedAt', 'status', 'title', 'updatedAt']);
    expect(JSON.stringify(e)).not.toMatch(/secret|eligibility|notes|announcement/);
  });

  test('unknown fields are dropped on read as well as on save', () => {
    const raw = JSON.stringify({ 'abc-1': { ...entry({ id: 'abc-1' }), extra: 'x', result: 'eligible', answers: [1, 2] } });
    const [e] = parseLibrary(raw);
    expect(Object.keys(e)).not.toContain('extra');
    expect(JSON.stringify(e)).not.toMatch(/eligible|answers/);
    // And saving through the library writes only the allowlist.
    const { win, data } = switchable();
    const lib = createLibrary(win);
    lib.save({ ...entry({ id: 'abc-2' }), extra: 'x', answers: ['yes'] });
    expect(data.get(LIBRARY_KEY)).not.toMatch(/extra|answers/);
  });

  test('invalid id, status, timestamp, count, date and strings are ignored while valid entries survive', () => {
    const good1 = entry({ id: 'good-1' });
    const good2 = entry({ id: 'good-2' });
    const bad: Record<string, unknown> = {
      'bad id': entry({ id: 'bad id' }), 'x_y': entry({ id: 'x_y' }), [`${'a'.repeat(65)}`]: entry({ id: 'a'.repeat(65) }),
      'st-1': entry({ id: 'st-1', status: 'done' }), 'st-2': entry({ id: 'st-2', status: 7 }),
      'ts-1': entry({ id: 'ts-1', savedAt: 'yesterday' }), 'ts-2': entry({ id: 'ts-2', updatedAt: -5 }), 'ts-3': entry({ id: 'ts-3', savedAt: 1.5 }), 'ts-4': entry({ id: 'ts-4', savedAt: 9e18 }),
      'n-1': entry({ id: 'n-1', documents: -1 }), 'n-2': entry({ id: 'n-2', documents: 1.5 }), 'n-3': entry({ id: 'n-3', documents: 101 }), 'n-4': entry({ id: 'n-4', documents: '3' }),
      'd-1': entry({ id: 'd-1', deadlineDate: '2026-02-31' }), 'd-2': entry({ id: 'd-2', deadlineDate: '12 December 2026' }), 'd-3': entry({ id: 'd-3', deadlineDate: 20261212 }), 'd-4': entry({ id: 'd-4', deadlineDate: '2026-13-01' }),
      's-1': entry({ id: 's-1', title: 42 }), 's-2': entry({ id: 's-2', organisation: {} }), 's-3': entry({ id: 's-3', title: 'x'.repeat(MAX_TITLE + 1) }), 's-4': entry({ id: 's-4', deadlineText: ['a'] }),
      'mismatch': entry({ id: 'other-id' }), 'arr': [1, 2], 'nul': null, 'str': 'text', 'num': 5,
    };
    const raw = JSON.stringify({ 'good-1': good1, ...bad, 'good-2': good2 });
    expect(parseLibrary(raw).map((e) => e.id)).toEqual(['good-1', 'good-2']);
  });

  test('a stored object with extra keys, prototype-style keys or the wrong types never reaches the page', () => {
    const raw = '{"__proto__":{"id":"evil","status":"saved"},"constructor":{"id":"constructor","status":"saved"},"toString":1,"good-1":' + JSON.stringify(entry({ id: 'good-1' })) + ',"polluted":{"__proto__":{"x":1}}}';
    const list = parseLibrary(raw);
    expect(list.map((e) => e.id)).toEqual(['good-1']);
    expect(({} as any).x).toBeUndefined();
    expect(({} as any).id).toBeUndefined();
    // An id that is a plain-object property name is still just an id.
    const odd = parseLibrary(JSON.stringify({ constructor: entry({ id: 'constructor' }), 'hasOwnProperty': entry({ id: 'hasOwnProperty' }) }));
    expect(odd.map((e) => e.id).sort()).toEqual(['constructor', 'hasOwnProperty']);
  });

  test('corrupted JSON and wrong top-level types give an empty library, never a crash', () => {
    for (const raw of ['{not json', '', 'null', '[]', '"text"', '5', 'true', '{"a":', null, undefined, 42]) expect(parseLibrary(raw as any)).toEqual([]);
  });

  test('one corrupted entry among good ones does not hide the others', () => {
    const raw = JSON.stringify({ 'a-1': entry({ id: 'a-1' }), 'b-1': { id: 'b-1' }, 'c-1': entry({ id: 'c-1' }) });
    expect(parseLibrary(raw).map((e) => e.id)).toEqual(['a-1', 'c-1']);
  });

  test('strings are clipped on save (120 characters for titles) and are plain text', () => {
    const s = makeSnapshot({ id: 'abc', title: `  ${'é'.repeat(300)}  `, organisation: 'Org\n  name', deadlineText: '12 December 2026', deadlineStatus: 'verified', deadlineDate: '2026-12-12' }, NOW)!;
    expect(Array.from(s.title!).length).toBe(MAX_TITLE);
    expect(s.title!.endsWith('…')).toBe(true);
    expect(s.organisation).toBe('Org name');
    const emoji = makeSnapshot({ id: 'abc', title: '😀'.repeat(200), deadlineStatus: 'not_stated' }, NOW)!;
    expect(Array.from(emoji.title!).length).toBe(MAX_TITLE); // never cut inside a character
    expect(makeSnapshot({ id: 'bad id', title: 'x' }, NOW)).toBeNull();
    expect(makeSnapshot({ id: 'abc', title: '<img src=x onerror=alert(1)>' }, NOW)!.title).toBe('<img src=x onerror=alert(1)>'); // kept as text, shown with textContent
  });

  test('the path is always /r/<id>, whatever was stored', () => {
    const [e] = parseLibrary(JSON.stringify({ 'abc-1': { ...entry({ id: 'abc-1' }), path: 'https://evil.example/' } }));
    expect(e.path).toBe('/r/abc-1');
  });
});

// ===========================================================================================================
describe('2. deadlines and expiry', () => {
  const e = (id: string, date: string | null, extra: Record<string, unknown> = {}) => entry({ id, deadlineDate: date, deadlineText: date ? date : 'soon', ...extra });

  test('only a verified, qualifying date is stored; an unverified or text-only deadline never gets one', () => {
    expect(cleanEntry(entry({ deadlineStatus: 'unverified' }), false)!.deadlineDate).toBeNull();
    expect(cleanEntry(entry({ deadlineStatus: 'not_stated', deadlineText: null }), false)!.deadlineDate).toBeNull();
    expect(cleanEntry(entry({ deadlineText: null }), false)!.deadlineDate).toBeNull();
    expect(cleanEntry(entry(), false)!.deadlineDate).toBe('2026-12-12');
  });

  test('brief page data: a verified exact date is kept; ambiguous, ranged, approximate, unverified or missing deadlines stay text', () => {
    const snap = (deadline: string | null, quote: string | null, status: string) => snapshotFromBrief({ brief: 'abc', title: 'T', organisation: 'O', deadline: deadline ?? '', quote: quote ?? '', deadlineStatus: status }, NOW)!;
    expect(snap('12 December 2026', 'Apply by 12 December 2026.', 'verified').deadlineDate).toBe('2026-12-12');
    expect(snap('12 December 2026', 'Apply by 12 December 2026.', 'unverified').deadlineDate).toBeNull();
    expect(snap('01/02/2026', 'Apply by 01/02/2026.', 'verified').deadlineDate).toBeNull(); // two readings
    expect(snap('12-15 December 2026', 'Apply 12-15 December 2026.', 'verified').deadlineDate).toBeNull();
    expect(snap('around December 2026', 'around December 2026', 'verified').deadlineDate).toBeNull();
    expect(snap('12 December 2026', 'Apply by 13 December 2026.', 'verified').deadlineDate).toBeNull(); // quote shows another day
    expect(snap('12 December', 'Apply by 12 December.', 'verified').deadlineDate).toBeNull(); // no year
    const text = snap('next Friday', 'next Friday', 'verified');
    expect(text.deadlineDate).toBeNull();
    expect(text.deadlineText).toBe('next Friday'); // still shown as stated
    const none = snap(null, null, 'not_stated');
    expect(none.deadlineText).toBeNull();
    expect(none.deadlineStatus).toBe('not_stated');
  });

  test('sorting: dated soonest first, undated after in the order saved, expired separated', () => {
    const list = [
      e('far', '2027-03-01', { savedAt: NOW + 1 }), e('undated-late', null, { savedAt: NOW + 50 }), e('soon', '2026-12-10', { savedAt: NOW + 2 }),
      e('undated-early', null, { savedAt: NOW + 10 }), e('old', '2026-11-30', { savedAt: NOW + 3 }), e('older', '2026-01-02', { savedAt: NOW + 4 }), e('today', '2026-12-03', { savedAt: NOW + 5 }),
    ];
    const { upcoming, expired } = arrange(list, TODAY);
    expect(upcoming.map((x) => x.id)).toEqual(['today', 'soon', 'far', 'undated-early', 'undated-late']);
    expect(expired.map((x) => x.id)).toEqual(['old', 'older']);
  });

  test('an undated entry never expires and is never sorted by a date, however old its text', () => {
    const list = [entry({ id: 'a-1', deadlineDate: null, deadlineText: '1 January 2020', deadlineStatus: 'unverified', savedAt: NOW + 2 }), entry({ id: 'a-2', deadlineDate: '2026-12-04', savedAt: NOW + 1 })];
    const { upcoming, expired } = arrange(list, { y: 2030, m: 1, d: 1 });
    expect(upcoming.map((x) => x.id)).toEqual(['a-1']);
    expect(expired.map((x) => x.id)).toEqual(['a-2']);
  });

  test('expiry follows the date passed in (the browser\'s), not the server clock', () => {
    const list = [e('x-1', '2026-12-10')];
    expect(arrange(list, { y: 2026, m: 12, d: 10 }).expired).toEqual([]); // the day itself is not expired
    expect(arrange(list, { y: 2026, m: 12, d: 11 }).expired.length).toBe(1);
    expect(arrange(list, { y: 2026, m: 12, d: 9 }).expired.length).toBe(0);
  });
});

// ===========================================================================================================
describe('3. library logic (pure module)', () => {
  const fresh = (initial: Record<string, string> = {}) => { const w = switchable(initial); return { ...w, lib: createLibrary(w.win) }; };

  test('add, duplicate save does not duplicate and does not change the entry', () => {
    const { lib, data } = fresh();
    expect(lib.save(entry({ id: 'abc-1', title: 'First' })).result).toBe('added');
    lib.setStatus('abc-1', 'applied', NOW + 99);
    const before = data.get(LIBRARY_KEY);
    expect(lib.save(entry({ id: 'abc-1', title: 'Changed' })).result).toBe('exists');
    expect(lib.count()).toBe(1);
    expect(data.get(LIBRARY_KEY)).toBe(before);
    expect(lib.get('abc-1')!.status).toBe('applied');
  });

  test('update status for each of the four values, and refuse anything else', () => {
    const { lib } = fresh();
    lib.save(entry({ id: 'abc-1' }));
    for (const s of STATUSES) { expect(lib.setStatus('abc-1', s, NOW + 5).ok).toBe(true); expect(lib.get('abc-1')!.status).toBe(s); }
    expect(lib.setStatus('abc-1', 'finished', NOW).ok).toBe(false);
    expect(lib.setStatus('missing', 'applied', NOW).ok).toBe(false);
    expect(lib.get('abc-1')!.status).toBe('not_applying');
    expect(lib.get('abc-1')!.updatedAt).toBe(NOW + 5);
  });

  test('remove, and put back with restore', () => {
    const { lib } = fresh();
    lib.save(entry({ id: 'abc-1' }));
    const kept = lib.get('abc-1')!;
    expect(lib.remove('abc-1').ok).toBe(true);
    expect(lib.remove('abc-1').ok).toBe(false);
    expect(lib.has('abc-1')).toBe(false);
    expect(lib.restore(kept).result).toBe('added');
    expect(lib.get('abc-1')).toEqual(kept);
  });

  test('the cap is 200: the 201st is refused and nothing existing changes', () => {
    const { lib, data } = fresh();
    for (let i = 0; i < MAX_ENTRIES; i++) expect(lib.save(entry({ id: `e-${i}` })).result).toBe('added');
    const before = data.get(LIBRARY_KEY);
    expect(lib.isFull()).toBe(true);
    expect(lib.save(entry({ id: 'one-more' })).result).toBe('full');
    expect(data.get(LIBRARY_KEY)).toBe(before);
    expect(parseLibrary(before).length).toBe(MAX_ENTRIES);
  });

  test('reading more than 200 stored entries keeps only 200', () => {
    const many = Array.from({ length: 230 }, (_, i) => entry({ id: `m-${i}` }));
    expect(parseLibrary(serializeLibrary(many)).length).toBe(MAX_ENTRIES);
  });

  test('saveMany at the limit: saves up to the limit, counts saved and skipped exactly, leaves existing entries unchanged', () => {
    const { lib, data } = fresh();
    for (let i = 0; i < 195; i++) lib.save(entry({ id: `e-${i}`, title: `Mine ${i}` }));
    lib.setStatus('e-3', 'applied', NOW + 7);
    const existing = parseLibrary(data.get(LIBRARY_KEY));
    const batch = [
      ...Array.from({ length: 8 }, (_, i) => entry({ id: `new-${i}` })), entry({ id: 'e-3', title: 'Replaced?' }), entry({ id: 'e-4', title: 'Replaced?' }),
    ];
    const r = lib.saveMany(batch);
    expect(r).toMatchObject({ saved: 5, full: 3, existing: 2, invalid: 0 });
    expect(lib.count()).toBe(MAX_ENTRIES);
    const after = parseLibrary(data.get(LIBRARY_KEY));
    for (const old of existing) expect(after.find((x) => x.id === old.id)).toEqual(old);
    expect(after.map((x) => x.id).slice(195)).toEqual(['new-0', 'new-1', 'new-2', 'new-3', 'new-4']); // the first ones that fit
    expect(saveAllMessage(r, 0)).toBe('Saved 5. 3 not saved because your library is full. 2 already in your library.');
  });

  test('saveMany counts unreadable snapshots as skipped, and does not write when nothing was saved', () => {
    const { lib, state } = fresh();
    const r = lib.saveMany([{ id: 'bad id' }, null, entry({ id: 'ok-1' })] as any);
    expect(r).toMatchObject({ saved: 1, invalid: 2 });
    state.sets.length = 0;
    expect(lib.saveMany([entry({ id: 'ok-1' })])).toMatchObject({ saved: 0, existing: 1 });
    expect(state.sets).toEqual([]);
  });

  test('two windows on one storage do not overwrite each other', () => {
    const a = fresh();
    const second = createLibrary(a.win);
    a.lib.save(entry({ id: 'from-a' }));
    second.save(entry({ id: 'from-b' }));
    expect(parseLibrary(a.data.get(LIBRARY_KEY)).map((e) => e.id).sort()).toEqual(['from-a', 'from-b']);
  });

  test('copy text lists titles, deadlines as stated with their label, statuses and links, in page order', () => {
    const list = [
      entry({ id: 'late', title: 'Late one', deadlineDate: '2027-01-01', deadlineText: '1 January 2027', status: 'preparing' }),
      entry({ id: 'text', title: null, deadlineDate: null, deadlineText: 'next Friday', deadlineStatus: 'unverified', savedAt: NOW + 99 }),
      entry({ id: 'none', title: 'No deadline', deadlineDate: null, deadlineText: null, deadlineStatus: 'not_stated', savedAt: NOW + 100 }),
      entry({ id: 'gone', title: 'Gone', deadlineDate: '2026-01-01', deadlineText: '1 January 2026' }),
    ];
    const text = copyText(list, TODAY, 'https://x.test');
    expect(text).toContain('1. Late one\nStatus: Preparing documents\nDeadline: 1 January 2027 (Quote found)\nLink: https://x.test/r/late');
    expect(text).toContain('2. Title not stated\nStatus: Saved\nDeadline: next Friday (Unverified)');
    expect(text).toContain('3. No deadline\nStatus: Saved\nDeadline: Not stated');
    expect(text).toContain('4. Gone\nStatus: Saved\nDeadline: 1 January 2026 (Quote found) - deadline passed\nLink: https://x.test/r/gone');
  });
});

// ===========================================================================================================
describe('4. the checklist is read-only', () => {
  const ck = (id: string) => storageKey(id);
  test('progress is read from the existing checklist entry and format', () => {
    const w = switchable({ [ck('abc')]: '[0,2]' });
    expect(documentsReady(w.win, 'abc', 3)).toBe(2);
    expect(readyText(2, 3)).toBe('2 of 3 documents ready');
    expect(documentsReady(w.win, 'abc', 1)).toBe(1); // positions beyond the listed documents are not counted
  });

  test('missing, corrupted, malformed and unreadable checklist data omit the indicator and are never touched', () => {
    const cases: Record<string, any> = { missing: undefined, corrupt: '{oops', object: '{"a":1}', text: '"x"', negative: '[-1]', floats: '[0.5]', strings: '["0"]' };
    for (const [name, value] of Object.entries(cases)) {
      const w = switchable(value === undefined ? {} : { [ck('abc')]: value });
      expect(documentsReady(w.win, 'abc', 3), name).toBeNull();
      expect(w.state.sets, name).toEqual([]);
      expect(w.state.removes, name).toEqual([]);
      expect(w.data.get(ck('abc')), name).toBe(value);
    }
    const blocked = switchable({ [ck('abc')]: '[0]' });
    blocked.state.readable = false; blocked.state.writable = false;
    expect(documentsReady(blocked.win, 'abc', 3)).toBeNull();
    expect(documentsReady({} as any, 'abc', 3)).toBeNull();
    expect(documentsReady(switchable().win, 'abc', 0)).toBeNull(); // no documents listed: nothing to count
    expect(documentsReady(switchable().win, 'abc', null as any)).toBeNull();
  });

  test('on the library page: a corrupted, a missing and an unreadable checklist show no indicator, and nothing is written, repaired or removed', () => {
    for (const checklist of [undefined, '{oops', '"x"']) {
      const initial: Record<string, string> = { ...stored(entry({ id: 'abc-1', documents: 3 })) };
      if (checklist !== undefined) initial[ck('abc-1')] = checklist;
      const page = loadPage(libraryHtml, { stored: initial });
      mountLibrary(page.document, page.window, clock());
      expect(page.$('#library-list').textContent).not.toContain('documents ready');
      expect(page.calls.filter((c) => c.op !== 'get')).toEqual([]);
      expect(page.data.get(ck('abc-1'))).toBe(checklist);
    }
  });

  test('a good checklist shows "N of M documents ready", and the page only ever reads it', () => {
    const page = loadPage(libraryHtml, { stored: { ...stored(entry({ id: 'abc-1', documents: 4 })), [ck('abc-1')]: '[1,3]' } });
    mountLibrary(page.document, page.window, clock());
    expect(page.$('#library-list').textContent).toContain('2 of 4 documents ready');
    // Use every control, then check no write ever touched the checklist key.
    const row = page.$('.board-row');
    row.querySelector('select')!.value = 'applied';
    row.querySelector('select')!.dispatch('change');
    row.querySelector('button')!.click(); row.querySelector('button')!.click();
    expect(page.calls.filter((c) => c.key === ck('abc-1') && c.op !== 'get')).toEqual([]);
    expect(page.data.get(ck('abc-1'))).toBe('[1,3]');
  });

  test('library code never calls a checklist write function', () => {
    for (const file of ['librarystore.js', 'library.js']) {
      const src = readFileSync(join(PUBLIC, file), 'utf8');
      expect(src, file).not.toMatch(/writeTicks|mountChecklist|readTicks/);
    }
  });
});

// ===========================================================================================================
describe('5. memory fallback when storage fails', () => {
  test('blocked storage: changes work on the page, the persistent warning shows, nothing claims to be saved', () => {
    const page = loadPage(libraryHtml, { storage: 'blocked' });
    mountLibrary(page.document, page.window, clock());
    expect(page.$('#library-warning').hidden).toBe(false);
    expect(page.$('#library-warning').textContent).toBe(MEMORY_WARNING);
    expect(MEMORY_WARNING).toMatch(/lost if you leave or refresh/);
    expect(MEMORY_WARNING).toMatch(/other pages will not see it/);
    expect(page.$('#library-empty').hidden).toBe(false);
  });

  test('a brief page with full storage: Save works for this page, says so, and the warning stays until storage works', async () => {
    const { app, db } = env();
    const id = addBrief(db);
    const page = loadPage(await briefPage(app, id), { storage: 'quota' });
    mountSaveButton(page.document, page.window, () => NOW);
    const button = page.$('#library-toggle');
    expect(page.$('#library-warning').hidden).toBe(true); // reading worked, so no warning yet
    button.click();
    expect(button.textContent).toBe('Saved');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(page.$('#library-warning').hidden).toBe(false);
    expect(page.$('#library-warning').textContent).toBe(MEMORY_WARNING);
    const said = page.$('#library-status').textContent;
    expect(said).toContain('for this page only');
    expect(said).toContain('lost if you leave or refresh');
    expect(said).not.toMatch(/^Saved to your library/); // does not claim it was saved
    expect(page.data.has(LIBRARY_KEY)).toBe(false);
  });

  test('storage returning does not silently persist memory data; the next explicit action saves and tells the person', () => {
    const w = switchable();
    w.state.writable = false; // full
    const lib = createLibrary(w.win);
    expect(lib.save(entry({ id: 'mem-1' })).persisted).toBe(false);
    expect(lib.persisted).toBe(false);
    w.state.writable = true; // storage is back
    expect(w.data.has(LIBRARY_KEY)).toBe(false);
    expect(lib.count()).toBe(1); // still there on this page
    expect(lib.persisted).toBe(false); // and still honest about it
    expect(w.state.sets).toEqual([]);
    // An explicit action now saves, including what the page already holds, and says it recovered.
    const r = lib.save(entry({ id: 'mem-2' }));
    expect(r).toMatchObject({ persisted: true, recovered: true });
    expect(lib.persisted).toBe(true);
    expect(parseLibrary(w.data.get(LIBRARY_KEY)).map((e) => e.id).sort()).toEqual(['mem-1', 'mem-2']);
  });

  test('on recovery what is stored now is kept and the page entries are added to it', () => {
    const w = switchable();
    w.state.readable = false; w.state.writable = false;
    const lib = createLibrary(w.win);
    lib.save(entry({ id: 'mem-1' }));
    w.data.set(LIBRARY_KEY, serializeLibrary([entry({ id: 'other-tab', title: 'Kept' })]));
    w.state.readable = true; w.state.writable = true;
    expect(lib.setStatus('mem-1', 'applied', NOW + 3)).toMatchObject({ ok: true, recovered: true });
    const stored = parseLibrary(w.data.get(LIBRARY_KEY));
    expect(stored.map((e) => e.id).sort()).toEqual(['mem-1', 'other-tab']);
    expect(stored.find((e) => e.id === 'other-tab')!.title).toBe('Kept');
  });

  test('the announcement says storage works again after recovery, and the warning goes', async () => {
    const { app, db } = env();
    const [a, b] = [addBrief(db), addBrief(db)];
    const w = switchable();
    w.state.writable = false;
    const first = loadPage(await briefPage(app, a));
    Object.assign(w.win, { location: first.window.location, navigator: first.window.navigator });
    mountSaveButton(first.document, w.win, () => NOW);
    first.$('#library-toggle').click(); // goes to memory
    expect(first.$('#library-warning').hidden).toBe(false);
    w.state.writable = true;
    expect(w.data.has(LIBRARY_KEY)).toBe(false); // nothing written yet
    first.$('#library-toggle').click(); // press again: asks to remove (an explicit action, but not a write)
    expect(w.data.has(LIBRARY_KEY)).toBe(false);
    first.$('#library-toggle').click(); // confirm: now a real write
    expect(first.$('#library-status').textContent).toContain('can be saved on this device again');
    expect(first.$('#library-warning').hidden).toBe(true);
    void b;
  });

  test('full storage while using the library page: status change and remove still work and warn', () => {
    const w = switchable(stored(entry({ id: 'abc-1' })));
    const page = loadPage(libraryHtml);
    Object.assign(w.win, { location: page.window.location, navigator: page.window.navigator });
    mountLibrary(page.document, w.win, clock());
    w.state.writable = false;
    const select = page.$('.board-row select');
    select.value = 'preparing';
    select.dispatch('change');
    expect(page.$('#library-warning').hidden).toBe(false);
    expect(page.$('#library-status').textContent).toContain('Preparing documents');
    expect(page.$('#library-status').textContent).toContain('this page only');
    expect(parseLibrary(w.data.get(LIBRARY_KEY))[0].status).toBe('saved'); // storage unchanged
  });
});

// ===========================================================================================================
describe('6. the Save button on a brief page', () => {
  test('the page carries only public brief data, escaped, in the library section', async () => {
    const { app, db } = env();
    const id = addBrief(db, { title: 'A "quoted" <b>title</b> & more', org: `O'Brien <x>`, docs: 4 });
    const page = await briefPage(app, id);
    const dom = parseHtml(page);
    const section = dom.querySelector('#library-save')!;
    expect(section.hidden).toBe(true);
    expect(section.dataset).toMatchObject({ brief: id, title: 'A "quoted" <b>title</b> & more', organisation: `O'Brien <x>`, deadlineStatus: 'verified', documents: '4' });
    expect(page).toContain('data-title="A &quot;quoted&quot; &lt;b&gt;title&lt;/b&gt; &amp; more"');
    expect(page).not.toContain('<b>title</b>');
    expect(dom.querySelector('#library-toggle')!.getAttribute('aria-pressed')).toBe('false');
    expect(dom.querySelector('#library-warning')!.hidden).toBe(true);
    const status = dom.querySelector('#library-status')!;
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    // No eligibility, notes or announcement text in the section's data.
    expect(Object.keys(section.dataset).sort()).toEqual(['brief', 'deadline', 'deadlineStatus', 'documents', 'organisation', 'quote', 'title']);
  });

  test('older briefs without document data carry no count', async () => {
    const { app, db } = env();
    const id = addBrief(db, { kind: 'v1' });
    const section = parseHtml(await briefPage(app, id)).querySelector('#library-save');
    expect(section?.dataset.documents).toBeUndefined();
  });

  test('Save becomes Saved with aria-pressed, shows the link to the library, and Remove takes two presses; focus never moves', async () => {
    const { app, db } = env();
    const id = addBrief(db, { title: 'Grant X', org: 'Org X', docs: 2 });
    const page = loadPage(await briefPage(app, id));
    mountSaveButton(page.document, page.window, () => NOW);
    const button = page.$('#library-toggle');
    const link = page.$('#library-link');
    const status = page.$('#library-status');
    expect(page.$('#library-save').hidden).toBe(false);
    expect(button.textContent).toBe('Save to my library');
    expect(link.hidden).toBe(true);

    button.click();
    expect(button.textContent).toBe('Saved');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(link.hidden).toBe(false);
    expect(link.href).toBe('/library');
    expect(status.textContent).toContain('Saved to your library');
    const stored = readBack(page);
    expect(stored.length).toBe(1);
    expect(stored[0]).toMatchObject({ id, title: 'Grant X', organisation: 'Org X', deadlineDate: '2026-12-12', deadlineStatus: 'verified', documents: 2, status: 'saved', path: `/r/${id}` });

    button.click(); // first press: asks
    expect(button.textContent).toBe('Press again to remove');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(status.textContent).toContain('Press again to remove');
    expect(readBack(page).length).toBe(1);
    button.click(); // second press: removes
    expect(button.textContent).toBe('Save to my library');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(link.hidden).toBe(true);
    expect(status.textContent).toContain('Removed from your library');
    expect(readBack(page)).toEqual([]);
    nobodyFocused(page);
  });

  test('leaving the button cancels the remove step', async () => {
    const { app, db } = env();
    const id = addBrief(db);
    const page = loadPage(await briefPage(app, id), { stored: stored(entry({ id })) });
    mountSaveButton(page.document, page.window, () => NOW);
    const button = page.$('#library-toggle');
    expect(button.textContent).toBe('Saved'); // already saved on this device
    button.click();
    expect(button.textContent).toBe('Press again to remove');
    button.dispatch('blur');
    expect(button.textContent).toBe('Saved');
    expect(readBack(page).length).toBe(1);
  });

  test('a brief with an unverified deadline is saved with the text only and no date', async () => {
    const { app, db } = env();
    const id = addBrief(db, { status: 'unverified' });
    const page = loadPage(await briefPage(app, id));
    mountSaveButton(page.document, page.window, () => NOW);
    page.$('#library-toggle').click();
    expect(readBack(page)[0]).toMatchObject({ deadlineText: '12 December 2026', deadlineDate: null, deadlineStatus: 'unverified' });
  });

  test('saving never stores the page text, eligibility data or anything outside the allowlist', async () => {
    const { app, db } = env();
    const id = addBrief(db);
    const page = loadPage(await briefPage(app, id), { stored: { [`opportunitykit:checklist:${id}`]: '[0]' } });
    mountSaveButton(page.document, page.window, () => NOW);
    page.$('#library-toggle').click();
    const raw = page.data.get(LIBRARY_KEY)!;
    expect(Object.keys(JSON.parse(raw)[id]).sort()).toEqual(['deadlineDate', 'deadlineStatus', 'deadlineText', 'documents', 'id', 'organisation', 'path', 'savedAt', 'status', 'title', 'updatedAt']);
    expect(raw).not.toMatch(/text \d|eligib|answer|result|note/i);
  });
});

// ===========================================================================================================
describe('7. Save all on a board', () => {
  test('rows carry escaped data attributes, and a removed brief row carries none', async () => {
    const { app, db } = env();
    const a = addBrief(db, { title: 'Row <b>A</b>', org: 'Org "A"', docs: 2 });
    const b = addBrief(db, { kind: 'v1' });
    const id = await makeBoard(app, [a, b]);
    const page = await html(app, `/b/${id}`);
    expect(page).toContain('data-title="Row &lt;b&gt;A&lt;/b&gt;"');
    expect(page).toContain('data-organisation="Org &quot;A&quot;"');
    expect(page).not.toContain('<b>A</b>');
    const rows = parseHtml(page).querySelectorAll('.board-row');
    expect(rows[0].dataset).toMatchObject({ brief: a, deadlineDate: '2026-12-12', deadlineStatus: 'verified', documents: '2' });
    expect(rows[1].dataset.documents).toBeUndefined();
    expect(parseHtml(page).querySelector('#library-all')!.hidden).toBe(true);
    expect(parseHtml(page).querySelector('#library-status')!.getAttribute('role')).toBe('status');
  });

  test('saves every live row, skips removed briefs and ones already saved, and reports the counts', async () => {
    const { app, db } = env();
    const [a, b, c, gone] = [addBrief(db), addBrief(db), addBrief(db), addBrief(db)];
    const id = await makeBoard(app, [a, b, c, gone]);
    db.query('DELETE FROM briefs_v2 WHERE id = ?').run(gone); // removed after the board was made
    const page = loadPage(await html(app, `/b/${id}`), { stored: stored(entry({ id: b, title: 'Mine already', status: 'applied' })) });
    mountSaveAll(page.document, page.window, () => NOW);
    expect(page.$('#library-all').hidden).toBe(false);
    page.$('#library-all-button').click();
    expect(page.$('#library-status').textContent).toBe('Saved 2. 1 already in your library. 1 removed brief was skipped.');
    const after = readBack(page);
    expect(after.map((e) => e.id).sort()).toEqual([a, b, c].sort());
    expect(after.find((e) => e.id === b)).toMatchObject({ title: 'Mine already', status: 'applied' }); // untouched
    expect(page.$('#library-link').hidden).toBe(false);
    // A second press saves nothing new, writes nothing, and still reports.
    page.calls.length = 0;
    page.$('#library-all-button').click();
    expect(page.calls.filter((c) => c.op !== 'get')).toEqual([]);
    expect(page.$('#library-status').textContent).toContain('Saved 0. 3 already in your library.');
    nobodyFocused(page);
  });

  test('a library near the limit: saved and skipped counts are exact and existing entries are unchanged', async () => {
    const { app, db } = env();
    const ids = Array.from({ length: 10 }, () => addBrief(db));
    const id = await makeBoard(app, ids);
    const mine = Array.from({ length: 195 }, (_, i) => entry({ id: `mine-${i}`, title: `Mine ${i}`, status: i % 2 ? 'applied' : 'saved' }));
    const page = loadPage(await html(app, `/b/${id}`), { stored: stored(...mine) });
    mountSaveAll(page.document, page.window, () => NOW);
    page.$('#library-all-button').click();
    expect(page.$('#library-status').textContent).toBe('Saved 5. 5 not saved because your library is full.');
    const after = readBack(page);
    expect(after.length).toBe(MAX_ENTRIES);
    for (const e of mine) expect(after.find((x) => x.id === e.id)).toEqual(e);
  });

  test('a full library saves nothing and says why', async () => {
    const { app, db } = env();
    const ids = [addBrief(db), addBrief(db)];
    const id = await makeBoard(app, ids);
    const mine = Array.from({ length: MAX_ENTRIES }, (_, i) => entry({ id: `mine-${i}` }));
    const page = loadPage(await html(app, `/b/${id}`), { stored: stored(...mine) });
    mountSaveAll(page.document, page.window, () => NOW);
    page.calls.length = 0;
    page.$('#library-all-button').click();
    expect(page.$('#library-status').textContent).toBe('Saved 0. 2 not saved because your library is full.');
    expect(page.calls.filter((c) => c.op !== 'get')).toEqual([]);
  });

  test('works when querySelectorAll returns a NodeList (no array methods), as in a real browser', async () => {
    const { app, db } = env();
    const id = await makeBoard(app, [addBrief(db), addBrief(db)]);
    const page = loadPage(await html(app, `/b/${id}`));
    const real = page.document.querySelectorAll;
    page.document.querySelectorAll = (sel: string) => { const a = real(sel); return { length: a.length, forEach: a.forEach.bind(a), [Symbol.iterator]: () => a[Symbol.iterator]() } as any; };
    mountSaveAll(page.document, page.window, () => NOW);
    page.$('#library-all-button').click();
    expect(page.$('#library-status').textContent).toBe('Saved 2.');
  });

  test('a board row with a bad id is skipped, never saved', () => {
    expect(snapshotFromRow({ brief: 'bad id', title: 'x', deadlineStatus: 'not_stated' }, NOW)).toBeNull();
    const ok = snapshotFromRow({ brief: 'ok-1', title: 'x', organisation: '', deadline: '', deadlineStatus: 'not_stated', deadlineDate: '' }, NOW)!;
    expect(ok).toMatchObject({ organisation: null, deadlineText: null, deadlineDate: null, documents: null });
  });

  test('with storage unavailable Save all works for this page, warns, and does not claim a save', async () => {
    const { app, db } = env();
    const id = await makeBoard(app, [addBrief(db)]);
    const page = loadPage(await html(app, `/b/${id}`), { storage: 'quota' });
    mountSaveAll(page.document, page.window, () => NOW);
    page.$('#library-all-button').click();
    expect(page.$('#library-warning').hidden).toBe(false);
    expect(page.$('#library-status').textContent).toContain('this page only');
    expect(page.data.has(LIBRARY_KEY)).toBe(false);
  });

  test('the board page is otherwise the same: its rows, text and share section are unchanged', async () => {
    const { app, db } = env();
    const a = addBrief(db);
    const id = await makeBoard(app, [a]);
    const dom = parseHtml(await html(app, `/b/${id}`));
    expect(dom.querySelectorAll('.board-row').length).toBe(1);
    expect(dom.querySelector('#copy')).not.toBeNull();
    expect(dom.querySelector('#whatsapp')).not.toBeNull();
    expect(dom.querySelectorAll('script').map((s) => s.attrs.src)).toEqual(['/board.js']);
  });
});

// ===========================================================================================================
describe('8. the /library page', () => {
  test('is served as HTML with the same security headers as the other pages', async () => {
    const { app } = env();
    const lib = await get(app, '/library');
    const ws = await get(app, '/workspace');
    expect(lib.status).toBe(200);
    expect(lib.headers.get('content-type')).toMatch(/text\/html/);
    for (const h of ['content-security-policy', 'x-content-type-options', 'referrer-policy']) {
      expect(lib.headers.get(h), h).toBe(ws.headers.get(h));
      expect(lib.headers.get(h), h).not.toBeNull();
    }
    expect(lib.headers.get('content-security-policy')).toBe("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    for (const path of ['/library.js', '/librarystore.js']) expect((await get(app, path)).status, path).toBe(200);
    expect((await get(app, '/library.html')).status).toBe(404);
    expect((await get(app, '/library/')).status).toBe(404);
  });

  test('has one h1, the privacy sentence, labelled regions and no inline styles or scripts', () => {
    const dom = parseHtml(libraryHtml);
    expect(dom.querySelectorAll('h1').length).toBe(1);
    expect(dom.querySelector('h1')!.textContent).toBe('My library');
    expect(dom.querySelector('#library-privacy')!.textContent).toBe('Your library stays on this device. Clearing your browser data removes it.');
    expect(dom.querySelector('#library-status')!.getAttribute('role')).toBe('status');
    expect(dom.querySelector('#library-status')!.getAttribute('aria-live')).toBe('polite');
    expect(libraryHtml).not.toMatch(/style=|<style|<script(?![^>]*src=)|onclick|onerror/i);
    expect(libraryHtml).not.toMatch(/<footer/i);
    for (const section of ['library-upcoming', 'library-expired', 'library-copy']) expect(dom.querySelector(`#${section}`)!.getAttribute('aria-labelledby')).toBeTruthy();
    expect(dom.querySelector('label[for="library-copy-text"]')).not.toBeNull();
    expect(dom.querySelector('#library-copy-text')!.attrs.readonly).toBeDefined();
  });

  test('renders with no stored data: one empty-state sentence, no rows, no copy button', () => {
    const page = loadPage(libraryHtml);
    mountLibrary(page.document, page.window, clock());
    expect(page.$('#library-page').hidden).toBe(false);
    expect(page.$('#library-empty').hidden).toBe(false);
    expect(page.$('#library-empty').textContent).toMatch(/keeps the opportunities you save on this device/);
    expect(page.$('#library-empty').textContent).toMatch(/Save to my library/);
    expect(page.$$('.board-row').length).toBe(0);
    expect(page.$('#library-copy').hidden).toBe(true);
    expect(page.$('#library-warning').hidden).toBe(true);
    expect(page.$('#library-count').textContent).toBe('0 saved opportunities');
    expect(page.calls.filter((c) => c.op !== 'get')).toEqual([]); // opening the page writes nothing
  });

  test('renders with data: sorted, with the label of each deadline, the status select and the links', () => {
    const list = [
      entry({ id: 'far-1', title: 'Far', deadlineDate: '2027-02-01', deadlineText: '1 February 2027', savedAt: NOW + 1 }),
      entry({ id: 'near-1', title: 'Near', organisation: null, deadlineDate: '2026-12-05', deadlineText: '5 December 2026', status: 'preparing', savedAt: NOW + 2 }),
      entry({ id: 'text-1', title: 'Text only', deadlineDate: null, deadlineText: 'next Friday', deadlineStatus: 'unverified', documents: null, savedAt: NOW + 3 }),
      entry({ id: 'none-1', title: null, deadlineDate: null, deadlineText: null, deadlineStatus: 'not_stated', documents: null, savedAt: NOW + 4 }),
      entry({ id: 'gone-1', title: 'Expired one', deadlineDate: '2026-11-01', deadlineText: '1 November 2026', savedAt: NOW + 5 }),
    ];
    const page = loadPage(libraryHtml, { stored: stored(...list) });
    mountLibrary(page.document, page.window, clock());
    const titles = (sel: string) => page.$$(`${sel} .board-title`).map((t) => t.textContent);
    expect(titles('#library-list')).toEqual(['Near', 'Far', 'Text only', 'Title not stated']);
    expect(titles('#library-expired-list')).toEqual(['Expired one']);
    expect(page.$('#library-expired').hidden).toBe(false);
    expect(page.$('#library-count').textContent).toBe('5 saved opportunities');
    const near = page.$$('.board-row')[0];
    expect(near.textContent).toContain('Not stated'); // organisation
    expect(near.textContent).toContain('5 December 2026');
    expect(near.textContent).toContain('Quote found');
    expect(near.querySelector('select')!.value).toBe('preparing');
    expect(near.querySelector('label')!.textContent).toBe('Status');
    expect(near.querySelector('label')!.getAttribute('for')).toBe(near.querySelector('select')!.id);
    expect(near.querySelector('select')!.querySelectorAll('option').map((o) => o.textContent)).toEqual(['Saved', 'Preparing documents', 'Applied', 'Not applying']);
    expect(near.querySelector('a')!.href).toBe('/r/near-1');
    const text = page.$$('.board-row')[2];
    expect(text.textContent).toContain('next Friday');
    expect(text.textContent).toContain('Unverified');
    expect(text.textContent).not.toContain('Deadline passed');
    expect(page.$$('.board-row')[3].textContent).toContain('Not stated');
    expect(page.$('#library-expired-list .deadline-passed')).not.toBeNull();
    expect(page.$('#library-expired-list').textContent).toContain('Deadline passed');
    expect(page.$('#library-privacy')).not.toBeNull();
  });

  test('expiry uses the mocked browser date: the same data is current today and expired later', () => {
    const list = [entry({ id: 'x-1', title: 'Soon', deadlineDate: '2026-12-10' })];
    const early = loadPage(libraryHtml, { stored: stored(...list) });
    mountLibrary(early.document, early.window, clock(2026, 12, 3));
    expect(early.$$('#library-list .board-row').length).toBe(1);
    expect(early.$('#library-expired').hidden).toBe(true);
    const late = loadPage(libraryHtml, { stored: stored(...list) });
    mountLibrary(late.document, late.window, clock(2027, 1, 1));
    expect(late.$$('#library-list .board-row').length).toBe(0);
    expect(late.$$('#library-expired-list .board-row').length).toBe(1);
  });

  test('renders with corrupted data: bad entries are skipped, good ones shown, nothing is written', () => {
    const raw = JSON.stringify({ 'good-1': entry({ id: 'good-1', title: 'Good' }), 'bad-1': { id: 'bad-1', status: 'zzz' }, 'bad-2': 'text', 'good-2': entry({ id: 'good-2', title: 'Also good', deadlineDate: '2026-12-20' }) });
    const page = loadPage(libraryHtml, { stored: { [LIBRARY_KEY]: raw } });
    mountLibrary(page.document, page.window, clock());
    expect(page.$$('.board-row').length).toBe(2);
    expect(page.calls.filter((c) => c.op !== 'get')).toEqual([]);
    const garbage = loadPage(libraryHtml, { stored: { [LIBRARY_KEY]: '{{{{' } });
    mountLibrary(garbage.document, garbage.window, clock());
    expect(garbage.$('#library-empty').hidden).toBe(false);
    expect(garbage.data.get(LIBRARY_KEY)).toBe('{{{{'); // reading never repairs
  });

  test('stored strings are shown as text, never as markup', () => {
    const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    const page = loadPage(libraryHtml, { stored: stored(entry({ id: 'evil-1', title: evil, organisation: evil, deadlineText: evil, deadlineDate: null, deadlineStatus: 'unverified' })) });
    mountLibrary(page.document, page.window, clock());
    const tags = walk(page.root).map((e) => e.tagName);
    expect(tags).not.toContain('IMG');
    expect(tags.filter((t) => t === 'SCRIPT').length).toBe(1); // only the page's own module script
    expect(page.$('.board-title').textContent).toBe(evil);
    expect(page.$('.board-row').textContent).toContain(evil);
  });

  test('status change is saved at once, confirmed politely, and the focus does not move', () => {
    const page = loadPage(libraryHtml, { stored: stored(entry({ id: 'abc-1', title: 'Grant' })) });
    mountLibrary(page.document, page.window, clock());
    const select = page.$('select');
    for (const [value, label] of [['preparing', 'Preparing documents'], ['applied', 'Applied'], ['not_applying', 'Not applying'], ['saved', 'Saved']]) {
      select.value = value;
      select.dispatch('change');
      expect(readBack(page)[0].status).toBe(value);
      expect(page.$('#library-status').textContent).toBe(`Status of Grant changed to ${label}.`);
    }
    expect(page.$('#library-status').getAttribute('aria-live')).toBe('polite');
    expect(page.$('#library-status').getAttribute('role')).toBe('status');
    nobodyFocused(page);
  });

  test('Remove takes two steps; the row stays in place with an undo, so the focus is not taken away', () => {
    const page = loadPage(libraryHtml, { stored: stored(entry({ id: 'abc-1', title: 'Grant' }), entry({ id: 'abc-2', title: 'Other' })) });
    mountLibrary(page.document, page.window, clock());
    const row = page.$$('.board-row')[0];
    const button = row.querySelectorAll('button')[0];
    button.click();
    expect(button.textContent).toBe('Press again to remove');
    expect(readBack(page).length).toBe(2); // not removed by the first press
    expect(page.$('#library-status').textContent).toContain('Press again to remove');
    button.click();
    expect(readBack(page).map((e) => e.id)).toEqual(['abc-2']);
    expect(page.$('#library-status').textContent).toBe('Removed Grant from your library.');
    expect(page.$('#library-count').textContent).toBe('1 saved opportunity');
    expect(button.textContent).toBe('Undo: save it again');
    expect(page.$$('.board-row').length).toBe(2); // nothing else was redrawn
    button.click(); // undo
    expect(readBack(page).map((e) => e.id).sort()).toEqual(['abc-1', 'abc-2']);
    expect(page.$('#library-status').textContent).toBe('Grant is back in your library.');
    expect(button.textContent).toBe('Remove from my library');
    nobodyFocused(page);
  });

  test('removing the last entry shows the empty state and hides Copy', () => {
    const page = loadPage(libraryHtml, { stored: stored(entry({ id: 'abc-1' })) });
    mountLibrary(page.document, page.window, clock());
    const button = page.$$('.board-row')[0].querySelectorAll('button')[0];
    button.click(); button.click();
    expect(page.$('#library-empty').hidden).toBe(false);
    expect(page.$('#library-copy').hidden).toBe(true);
    expect(page.data.has(LIBRARY_KEY)).toBe(false);
  });

  test('Copy my list copies the plain text list and confirms it; focus does not move', async () => {
    const page = loadPage(libraryHtml, { stored: stored(entry({ id: 'abc-1', title: 'Grant', status: 'applied' })), origin: 'https://site.example' });
    mountLibrary(page.document, page.window, clock());
    await page.$('#library-copy-button').dispatch('click');
    expect(page.copied.length).toBe(1);
    expect(page.copied[0]).toContain('1. Grant\nStatus: Applied\nDeadline: 12 December 2026 (Quote found)\nLink: https://site.example/r/abc-1');
    expect(page.$('#library-status').textContent).toBe('List copied.');
    expect(page.$('#library-copy-box').hidden).toBe(true);
    nobodyFocused(page);
  });

  test('without a clipboard, the list is shown as selectable text with a label, and the person is told', async () => {
    const page = loadPage(libraryHtml, { stored: stored(entry({ id: 'abc-1', title: 'Grant' })), clipboard: false });
    mountLibrary(page.document, page.window, clock());
    await page.$('#library-copy-button').dispatch('click');
    expect(page.copied).toEqual([]);
    expect(page.$('#library-copy-box').hidden).toBe(false);
    expect(page.$('#library-copy-text').value).toContain('1. Grant');
    expect(page.$('#library-status').textContent).toMatch(/shown below so you can select and copy it/);
    nobodyFocused(page);
  });

  test('the same message twice is still a change in the live region', () => {
    const page = loadPage(libraryHtml, { stored: stored(entry({ id: 'abc-1', title: 'Grant' })) });
    mountLibrary(page.document, page.window, clock());
    const select = page.$('select');
    select.value = 'applied'; select.dispatch('change');
    const first = page.$('#library-status').textContent;
    select.dispatch('change');
    expect(page.$('#library-status').textContent).not.toBe(first);
    expect(page.$('#library-status').textContent.trim()).toBe(first);
  });
});

// ===========================================================================================================
describe('9. privacy and safety', () => {
  test('library code makes no network request, sets no cookie, uses no sessionStorage and never moves the focus or writes HTML', () => {
    for (const file of ['librarystore.js', 'library.js']) {
      const src = readFileSync(join(PUBLIC, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(src, file).not.toMatch(/\bfetch\b|XMLHttpRequest|sendBeacon|WebSocket|EventSource|new Image|\.src\s*=|navigator\.share/);
      expect(src, file).not.toMatch(/document\.cookie|sessionStorage|indexedDB|caches\./);
      expect(src, file).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
      expect(src, file).not.toMatch(/\.focus\(|\.select\(|execCommand|scrollIntoView/);
      expect(src, file).not.toMatch(/console\.(log|info|warn|debug)|location\.(search|hash)|URLSearchParams/); // nothing in URLs or logs
      expect(src, file).not.toMatch(/eligib|answers|originalText|original_text/i);
    }
  });

  test('every control, run on all three pages, makes no request, writes only the library key and touches no cookie', async () => {
    const { app, db } = env();
    const a = addBrief(db);
    const b = addBrief(db);
    const board = await makeBoard(app, [a, b]);
    const pages = [
      loadPage(await briefPage(app, a), { stored: { [`opportunitykit:checklist:${a}`]: '[0]', 'opportunitykit:delete:x': 'k'.repeat(43) } }),
      loadPage(await html(app, `/b/${board}`)),
      loadPage(libraryHtml, { stored: stored(entry({ id: 'abc-1' })) }),
    ];
    for (const p of pages) { (p.window as any).fetch = () => { throw new Error('a library action made a network request'); }; (p.window as any).XMLHttpRequest = function () { throw new Error('xhr'); }; }
    mountSaveButton(pages[0].document, pages[0].window, () => NOW);
    mountSaveAll(pages[1].document, pages[1].window, () => NOW);
    mountLibrary(pages[2].document, pages[2].window, clock());
    pages[0].$('#library-toggle').click();
    pages[0].$('#library-toggle').click(); pages[0].$('#library-toggle').click();
    pages[1].$('#library-all-button').click();
    const select = pages[2].$('select'); select.value = 'applied'; select.dispatch('change');
    await pages[2].$('#library-copy-button').dispatch('click');
    const btn = pages[2].$$('.board-row')[0].querySelectorAll('button')[0]; btn.click(); btn.click(); btn.click();
    for (const p of pages) {
      expect(p.touched).toEqual([]);
      const writes = p.calls.filter((c) => c.op !== 'get');
      expect(writes.length).toBeGreaterThan(0);
      for (const w of writes) expect(w.key).toBe(LIBRARY_KEY);
      expect(p.navigations).toEqual([]);
    }
    // The checklist and the delete key on the brief page are unchanged.
    expect(pages[0].data.get(`opportunitykit:checklist:${a}`)).toBe('[0]');
    expect(pages[0].data.get('opportunitykit:delete:x')).toBe('k'.repeat(43));
  });

  test('the stored library never holds eligibility answers, results, notes, the announcement or contents of documents', async () => {
    const { app, db } = env();
    const id = addBrief(db, { title: 'Prize', docs: 3 });
    const page = loadPage(await briefPage(app, id), { stored: { 'opportunitykit:eligibility': JSON.stringify({ answers: ['yes'], result: 'eligible' }) } });
    mountSaveButton(page.document, page.window, () => NOW);
    page.$('#library-toggle').click();
    const raw = page.data.get(LIBRARY_KEY)!;
    expect(raw).not.toMatch(/eligible|answers|result|notes|Document 1|text \d/);
    expect(Object.keys(JSON.parse(raw)[id]).length).toBe(11);
  });

  test('the library, the checklist ticks, the delete keys and the board keys use separate storage entries', () => {
    expect(LIBRARY_KEY).toBe('opportunitykit:library');
    expect(LIBRARY_KEY.startsWith('opportunitykit:checklist:')).toBe(false);
    expect(LIBRARY_KEY.startsWith('opportunitykit:delete:')).toBe(false);
    expect(LIBRARY_KEY).not.toBe('opportunitykit:boards');
  });

  test('no AI call, no schema change and an unchanged production database', async () => {
    const { app, db } = env();
    const before = (db.query("SELECT name FROM sqlite_master ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    const id = addBrief(db);
    await briefPage(app, id); await get(app, '/library'); await get(app, '/workspace');
    expect((db.query("SELECT name FROM sqlite_master ORDER BY name").all() as { name: string }[]).map((r) => r.name)).toEqual(before);
    expect(aiCalls).toBe(0);
    if (prodBefore) { const now = statSync(PROD_DB); expect({ size: now.size, mtime: now.mtimeMs }).toEqual(prodBefore); }
  });

  test('the workspace links to the library, and CSS rules for it use tokens only', () => {
    // Prompt 10: one header navigation on every page; the library link is a plain nav link (the "keep" marker is gone).
    expect(readFileSync(join(PUBLIC, 'workspace.html'), 'utf8')).toMatch(/<a class="nav-link" href="\/library">My library<\/a>/);
    const css = readFileSync(join(PUBLIC, 'style.css'), 'utf8');
    const block = css.slice(css.indexOf('/* ---- My library'));
    expect(block.length).toBeGreaterThan(500);
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
    // Sizes are tokens now (var(--text-…)), so they are read as their values; every size in the block must be one of them.
    const sizes = [...resolveTokens(css).slice(resolveTokens(css).indexOf('/* ---- My library')).matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(sizes.length).toBeGreaterThan(0);
    for (const v of sizes) { expect(v, v).toMatch(/^\d+px$/); expect(parseFloat(v)).toBeGreaterThanOrEqual(16); }
  });
});
