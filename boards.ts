// Opportunity boards: one public page that collects 1 to 20 existing briefs. Plain code, no AI, no accounts.
// A board is made once, with an edit key (the same pattern as a brief's delete key): only the key's SHA-256 hash is stored,
// the key is compared in constant time and is returned only by the creation response. Every write below happens inside one
// immediate (write-locked) transaction, so a failed attempt leaves nothing behind and nothing can interleave.
// This file reads no environment variables and never touches briefs, tokens, the AI quota or any existing table, except to read briefs.
import type { Database } from 'bun:sqlite';
import { timingSafeEqual } from 'node:crypto';
import { loadAnalysis, loadFields } from './render';
import { assessDeadline } from './public/timeline.js';
import { dayNumber } from './public/dates.js';

export const MAX_BOARD_ITEMS = 20;
export const MIN_TITLE_CHARS = 3;
export const MAX_TITLE_CHARS = 80;
export const MAX_DESCRIPTION_CHARS = 280;
/** The one daily-limit setting for new boards. It may be lowered (by code or the deps), never raised. It is separate from the AI quota. */
export const MAX_BOARDS_PER_DAY = 100;
export const MAX_BOARD_BODY_BYTES = 16 * 1024; // a board request is a title, a description and up to 20 links
export const MAX_KEY_BODY_BYTES = 1024; // a delete request holds one 43-character key
const MAX_LINE_CHARS = 300; // one pasted line
const MAX_LINES_GIVEN = 100; // pasted lines including blanks
const MAX_ECHO_CHARS = 100; // how much of a rejected line is repeated back
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
export const KEY_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes (256 bits), base64url
const ID_ATTEMPTS = 8;
// Control characters, and the invisible marks that can reorder or hide text.
const CONTROL = /[\p{Cc}‎‏‪-‮⁦-⁩﻿]/u;
const CONTROL_ALL = new RegExp(CONTROL.source, 'gu');

const newKey = (): string => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
const hashKey = (key: string): string => new Bun.CryptoHasher('sha256').update(key).digest('hex');
const sameHash = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const length = (s: string): number => Array.from(s).length;

/** Create tables if missing. Nothing is dropped or altered, so existing records are untouched. */
export function initBoardSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS boards (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      key_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- No foreign key to a brief: a brief deleted by its creator stays listed on the board as a "removed" row.
    CREATE TABLE IF NOT EXISTS board_items (
      board_id TEXT NOT NULL,
      brief_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      added_at TEXT NOT NULL,
      PRIMARY KEY (board_id, brief_id)
    );
    -- What is left of a deleted board: its id and when it was removed. The id is never reused.
    CREATE TABLE IF NOT EXISTS removed_boards (
      id TEXT PRIMARY KEY,
      removed_at TEXT NOT NULL
    );
    -- The daily count of new boards. Its own table: the AI quota (ai_usage) is never read or changed here.
    CREATE TABLE IF NOT EXISTS board_usage (
      day TEXT PRIMARY KEY,
      count INTEGER NOT NULL
    );
  `);
}

// ---- Results

export type Problem = { n: number; line: string; reason: string };
export type Failure = { ok: false; status: number; body: { error: string; code: string; problems?: Problem[]; resets_at?: string }; retryAfter?: number };
type Ok<T> = { ok: true } & T;
const fail = (status: number, code: string, error: string, extra: Partial<Failure['body']> = {}): Failure => ({ ok: false, status, body: { error, code, ...extra } });

/** A rejected line, cut to 100 characters and with control characters replaced, so it can be repeated back safely as text. */
export function echo(line: string): string {
  return Array.from(String(line).replace(CONTROL_ALL, ' ').trim()).slice(0, MAX_ECHO_CHARS).join('');
}

function problemsFailure(problems: Problem[]): Failure {
  const list = problems.map((p) => `Line ${p.n} ("${p.line}"): ${p.reason}`).join(' ');
  const head = problems.length === 1 ? 'One line could not be used.' : `${problems.length} lines could not be used.`;
  return fail(400, 'briefs', `${head} ${list}`, { problems });
}

// ---- Validation

function checkTitle(raw: unknown): { ok: true; value: string } | Failure {
  if (typeof raw !== 'string') return fail(400, 'title', 'Give the board a title.');
  const value = raw.trim();
  if (CONTROL.test(value)) return fail(400, 'title', 'The title cannot contain control characters or line breaks.');
  const n = length(value);
  if (n < MIN_TITLE_CHARS || n > MAX_TITLE_CHARS) return fail(400, 'title', `The title must be ${MIN_TITLE_CHARS} to ${MAX_TITLE_CHARS} characters. It is ${n}.`);
  return { ok: true, value };
}

function checkDescription(raw: unknown): { ok: true; value: string } | Failure {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') return fail(400, 'description', 'The description must be text.');
  const value = raw.trim();
  if (CONTROL.test(value)) return fail(400, 'description', 'The description cannot contain control characters or line breaks.');
  const n = length(value);
  if (n > MAX_DESCRIPTION_CHARS) return fail(400, 'description', `The description can be at most ${MAX_DESCRIPTION_CHARS} characters. It is ${n}.`);
  return { ok: true, value };
}

/** The pasted lines as an array: either an array of strings or one string with line breaks. Blank lines are kept (for numbering) and ignored later. */
function toLines(raw: unknown): string[] | null {
  const lines = typeof raw === 'string' ? raw.split(/\r\n|\r|\n/) : raw;
  if (!Array.isArray(lines) || lines.length > MAX_LINES_GIVEN || !lines.every((l) => typeof l === 'string')) return null;
  return lines;
}

/** The brief id a line refers to, or why it cannot be used. A link counts only on the configured public address, with the path /r/<id>. */
function briefIdOf(line: string, baseUrl: string | null): { id: string } | { why: string } {
  if (ID_RE.test(line)) return { id: line };
  let url: URL;
  try { url = new URL(line); } catch { return { why: 'is not a brief link or a brief id.' }; }
  if (baseUrl === null) return { why: 'is a link, but this site has no public address set to check it against. Use the brief id instead.' };
  if (url.origin !== baseUrl || url.username || url.password) return { why: `is not a link from this site (${baseUrl}).` };
  const m = url.pathname.match(/^\/r\/([A-Za-z0-9-]{1,64})$/);
  return m ? { id: m[1] } : { why: `is not a brief link. It must look like ${baseUrl}/r/<id>.` };
}

type Summary = {
  title: string | null; organisation: string | null; type: string | null;
  deadline: { value: string | null; quote: string | null; status: string };
  fee: boolean;
  /** How many documents the brief lists, or null when it has no document data (older briefs, early records). Read only, for "Save all to my library". */
  documents: number | null;
};

/** A brief as a board row needs it, from any of the three places a brief can live (new, older, early record). Null when there is none. */
function findBrief(db: Database, id: string): Summary | null {
  const v2 = db.query('SELECT fields_json, analysis_json FROM briefs_v2 WHERE id = ?').get(id) as { fields_json: string; analysis_json: string } | null;
  const v1 = v2 ? null : db.query('SELECT fields_json FROM briefs WHERE id = ?').get(id) as { fields_json: string } | null;
  const row = v2 ?? v1;
  if (row) {
    const f = loadFields(row.fields_json);
    const analysis = v2 ? loadAnalysis(v2.analysis_json) : null;
    const fees = analysis?.fees ?? null;
    return {
      title: f.title.value, organisation: f.organisation.value, type: f.type.value, deadline: f.deadline,
      fee: fees !== null && fees.value !== null && fees.status === 'verified',
      documents: analysis ? analysis.documents.length : null,
    };
  }
  const early = db.query('SELECT title, deadline, deadline_quote FROM records WHERE id = ?').get(id) as { title: unknown; deadline: unknown; deadline_quote: unknown } | null;
  if (!early) return null;
  const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
  // Early records were saved before quotes were checked, so their deadline is never treated as verified.
  const deadline = text(early.deadline);
  return { title: text(early.title), organisation: null, type: null, deadline: { value: deadline, quote: text(early.deadline_quote), status: deadline === null ? 'not_stated' : 'unverified' }, fee: false, documents: null };
}

/**
 * Checks pasted lines against the database. `taken` holds the briefs already on the board (an edit), `seen` grows as lines are accepted,
 * so a brief given twice is rejected the second time. Every rejected line is named in the problems.
 */
function resolveLines(db: Database, lines: string[], baseUrl: string | null, taken: Set<string>): { ids: string[]; problems: Problem[] } {
  const ids: string[] = [];
  const problems: Problem[] = [];
  const seen = new Set<string>();
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (line === '') return;
    const bad = (reason: string) => problems.push({ n: i + 1, line: echo(line), reason });
    if (length(line) > MAX_LINE_CHARS) return bad('is too long to be a brief link.');
    const ref = briefIdOf(line, baseUrl);
    if ('why' in ref) return bad(ref.why);
    const { id } = ref;
    if (db.query('SELECT 1 FROM removed_briefs WHERE id = ?').get(id)) return bad('is a brief that was removed by its creator.');
    if (!findBrief(db, id)) return bad('does not match any brief here.');
    if (taken.has(id)) return bad('is already on this board.');
    if (seen.has(id)) return bad('appears more than once.');
    seen.add(id);
    ids.push(id);
  });
  return { ids, problems };
}

// ---- Rows for the page

export type BoardRow =
  | { removed: true; briefId: string; position: number }
  | {
    removed: false; briefId: string; position: number; title: string | null; organisation: string | null; type: string | null;
    deadline: string | null; deadlineStatus: string; fee: boolean; documents: number | null;
    /** Calendar-day number and y-m-d, only when the deadline passes the strict date rules (the same ones the timeline uses). */
    day: number | null; dateAttr: string | null;
  };

export type Board = { id: string; title: string; description: string; created_at: string; updated_at: string };

const pad = (n: number, w: number) => String(n).padStart(w, '0');

function toRow(db: Database, briefId: string, position: number): BoardRow {
  const b = findBrief(db, briefId);
  if (!b) return { removed: true, briefId, position };
  // Only the existing strict rules decide which deadlines count as dates. There is no second reading of a date here.
  const a = assessDeadline({ value: b.deadline.value, quote: b.deadline.quote, status: b.deadline.status });
  return {
    removed: false, briefId, position, title: b.title, organisation: b.organisation, type: b.type,
    deadline: b.deadline.value, deadlineStatus: b.deadline.status, fee: b.fee, documents: b.documents,
    day: a.ok ? dayNumber(a.date) : null,
    dateAttr: a.ok ? `${pad(a.date.y, 4)}-${pad(a.date.m, 2)}-${pad(a.date.d, 2)}` : null,
  };
}

/** Dated rows first, soonest first; everything else (removed, unstated, unverified, unreadable) follows in the order added. */
export function sortRows(rows: BoardRow[]): BoardRow[] {
  const dated = rows.filter((r): r is Extract<BoardRow, { removed: false }> => !r.removed && r.day !== null);
  const rest = rows.filter((r) => r.removed || r.day === null);
  dated.sort((a, b) => a.day! - b.day! || a.position - b.position);
  rest.sort((a, b) => a.position - b.position);
  return [...dated, ...rest];
}

// ---- The service

export type BoardsDeps = {
  db: Database;
  now: () => number;
  baseUrl: string | null;
  /** New boards allowed per UTC day. Can be lowered, never raised above MAX_BOARDS_PER_DAY. */
  dailyLimit?: number;
  /** Makes a board id. Only tests replace it (to force a collision). */
  newId?: () => string;
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function createBoards(deps: BoardsDeps) {
  const { db, baseUrl } = deps;
  const now = deps.now;
  const limit = deps.dailyLimit ?? MAX_BOARDS_PER_DAY;
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_BOARDS_PER_DAY) throw new Error(`The daily board limit must be a whole number from 0 to ${MAX_BOARDS_PER_DAY}`);
  const makeId = deps.newId ?? (() => crypto.randomUUID());
  initBoardSchema(db);

  const day = () => new Date(now()).toISOString().slice(0, 10); // the same UTC day as the AI quota
  const stamp = () => new Date(now()).toISOString();
  const isRemoved = (id: string) => Boolean(db.query('SELECT 1 FROM removed_boards WHERE id = ?').get(id));
  const usedToday = (): number => (db.query('SELECT count FROM board_usage WHERE day = ?').get(day()) as { count: number } | null)?.count ?? 0;

  function limitFailure(): Failure {
    const at = new Date(now());
    const tomorrow = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1);
    const reset = new Date(tomorrow);
    const when = `${reset.getUTCDate()} ${MONTHS[reset.getUTCMonth()]} ${reset.getUTCFullYear()} at 00:00 UTC`;
    return {
      ...fail(429, 'limit', `Today's limit of ${limit} new boards has been reached. What you typed is still here. The limit resets on ${when}. Boards that already exist still open.`, { resets_at: reset.toISOString() }),
      retryAfter: Math.max(1, Math.ceil((tomorrow - now()) / 1000)),
    };
  }

  type Created = Ok<{ id: string; key: string }> | Failure;

  /** Makes a board. The board, its items and the daily count change together or not at all. */
  function create(input: { title?: unknown; description?: unknown; briefs?: unknown }): Created {
    const title = checkTitle(input.title);
    if (!title.ok) return title;
    const description = checkDescription(input.description);
    if (!description.ok) return description;
    const lines = toLines(input.briefs);
    if (lines === null) return fail(400, 'briefs', 'Paste brief links, one per line.');
    const given = lines.filter((l) => l.trim() !== '').length;
    if (given === 0) return fail(400, 'briefs', `Add at least one brief. A board holds 1 to ${MAX_BOARD_ITEMS}.`);
    if (given > MAX_BOARD_ITEMS) return fail(400, 'briefs', `A board holds 1 to ${MAX_BOARD_ITEMS} briefs. You gave ${given}.`);

    const run = db.transaction((): Created => {
      // Checked again inside the transaction: a brief may have been deleted a moment ago.
      const { ids, problems } = resolveLines(db, lines, baseUrl, new Set());
      if (problems.length > 0) return problemsFailure(problems);
      if (usedToday() >= limit) return limitFailure();
      const key = newKey();
      const at = stamp();
      let id: string | null = null;
      for (let attempt = 0; attempt < ID_ATTEMPTS && id === null; attempt++) {
        const candidate = makeId();
        if (!ID_RE.test(candidate)) throw new Error('A board id has the wrong shape');
        if (isRemoved(candidate)) continue; // a removed board's id is never reused
        const r = db.query('INSERT INTO boards (id, title, description, key_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
          .run(candidate, title.value, description.value, hashKey(key), at, at);
        if (r.changes === 1) id = candidate; // a collision gets a fresh id
      }
      if (id === null) throw new Error('No free board id was found');
      ids.forEach((briefId, position) => db.query('INSERT INTO board_items (board_id, brief_id, position, added_at) VALUES (?, ?, ?, ?)').run(id, briefId, position, at));
      db.query('INSERT INTO board_usage (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1').run(day());
      return { ok: true, id, key };
    });
    return run.immediate();
  }

  const keyProblem = (key: unknown): Failure | null =>
    typeof key !== 'string' || !KEY_RE.test(key) ? fail(400, 'key', 'A valid edit key is required.') : null;
  const gone = (): Failure => fail(410, 'removed', 'This board was removed.');
  const missing = (): Failure => fail(404, 'missing', 'Board not found.');
  const denied = (): Failure => fail(403, 'key', "This device's edit key does not match this board, so nothing was changed.");

  /**
   * Changes a board that already exists: title, description, briefs to remove, briefs to add. Existing positions are kept.
   * It never creates a board, and a wrong key changes nothing.
   */
  function edit(id: string, input: { key?: unknown; title?: unknown; description?: unknown; add?: unknown; remove?: unknown }): Ok<{ count: number }> | Failure {
    const bad = keyProblem(input.key);
    if (bad) return bad;
    const key = input.key as string;
    let title: string | null = null;
    let description: string | null = null;
    if (input.title !== undefined) { const t = checkTitle(input.title); if (!t.ok) return t; title = t.value; }
    if (input.description !== undefined) { const d = checkDescription(input.description); if (!d.ok) return d; description = d.value; }
    let add: string[] = [];
    if (input.add !== undefined) { const l = toLines(input.add); if (l === null) return fail(400, 'briefs', 'Paste brief links, one per line.'); add = l; }
    let remove: string[] = [];
    if (input.remove !== undefined) {
      if (!Array.isArray(input.remove) || input.remove.length > MAX_BOARD_ITEMS || !input.remove.every((r) => typeof r === 'string')) return fail(400, 'briefs', 'Say which briefs to remove.');
      remove = input.remove;
    }
    const adding = add.filter((l) => l.trim() !== '').length;
    if (title === null && description === null && adding === 0 && remove.length === 0) return fail(400, 'nothing', 'There is nothing to change.');
    if (adding > MAX_BOARD_ITEMS) return fail(400, 'briefs', `A board holds 1 to ${MAX_BOARD_ITEMS} briefs. You gave ${adding} to add.`);

    const run = db.transaction((): Ok<{ count: number }> | Failure => {
      if (!ID_RE.test(id)) return missing();
      if (isRemoved(id)) return gone();
      const board = db.query('SELECT key_hash FROM boards WHERE id = ?').get(id) as { key_hash: string } | null;
      if (!board) return missing();
      if (!sameHash(hashKey(key), board.key_hash)) return denied();

      const items = db.query('SELECT brief_id, position FROM board_items WHERE board_id = ? ORDER BY position').all(id) as { brief_id: string; position: number }[];
      const onBoard = new Set(items.map((i) => i.brief_id));
      const problems: Problem[] = [];
      remove.forEach((r, i) => { if (!onBoard.has(r)) problems.push({ n: i + 1, line: echo(r), reason: 'is not on this board.' }); });
      if (problems.length > 0) return problemsFailure(problems);
      const removing = new Set(remove);
      const kept = items.filter((i) => !removing.has(i.brief_id));
      const resolved = resolveLines(db, add, baseUrl, new Set(kept.map((i) => i.brief_id))); // the same checks as creation, counted with what stays
      if (resolved.problems.length > 0) return problemsFailure(resolved.problems);
      const total = kept.length + resolved.ids.length;
      if (total > MAX_BOARD_ITEMS) return fail(400, 'briefs', `A board holds up to ${MAX_BOARD_ITEMS} briefs. It would have ${total} after this change.`);
      if (total < 1) return fail(400, 'briefs', 'A board needs at least one brief. To remove them all, delete the board instead.');

      const at = stamp();
      for (const r of removing) db.query('DELETE FROM board_items WHERE board_id = ? AND brief_id = ?').run(id, r);
      let next = items.reduce((m, i) => Math.max(m, i.position), -1) + 1; // new briefs go after every existing position
      for (const briefId of resolved.ids) db.query('INSERT INTO board_items (board_id, brief_id, position, added_at) VALUES (?, ?, ?, ?)').run(id, briefId, next++, at);
      db.query('UPDATE boards SET title = COALESCE(?, title), description = COALESCE(?, description), updated_at = ? WHERE id = ?').run(title, description, at, id);
      return { ok: true, count: total };
    });
    return run.immediate();
  }

  /** Deletes a board: the board, its items and the key hash go together. Only the id and the removal time stay. */
  function removeBoard(id: string, rawKey: unknown): Ok<object> | Failure {
    const bad = keyProblem(rawKey);
    if (bad) return bad;
    const key = rawKey as string;
    const run = db.transaction((): Ok<object> | Failure => {
      if (!ID_RE.test(id)) return missing();
      if (isRemoved(id)) return gone();
      const board = db.query('SELECT key_hash FROM boards WHERE id = ?').get(id) as { key_hash: string } | null;
      if (!board) return missing();
      if (!sameHash(hashKey(key), board.key_hash)) return denied();
      db.query('DELETE FROM board_items WHERE board_id = ?').run(id);
      db.query('DELETE FROM boards WHERE id = ?').run(id);
      db.query('INSERT OR IGNORE INTO removed_boards (id, removed_at) VALUES (?, ?)').run(id, stamp());
      return { ok: true };
    });
    return run.immediate(); // the daily count is not touched: deleting never gives allowance back
  }

  /** What /b/<id> shows. A removed id is never served as a board. */
  function load(id: string): { kind: 'board'; board: Board; rows: BoardRow[] } | { kind: 'removed' } | { kind: 'missing' } {
    if (!ID_RE.test(id)) return { kind: 'missing' };
    if (isRemoved(id)) return { kind: 'removed' };
    const board = db.query('SELECT id, title, description, created_at, updated_at FROM boards WHERE id = ?').get(id) as Board | null;
    if (!board) return { kind: 'missing' };
    const items = db.query('SELECT brief_id, position FROM board_items WHERE board_id = ? ORDER BY position').all(id) as { brief_id: string; position: number }[];
    return { kind: 'board', board, rows: sortRows(items.map((i) => toRow(db, i.brief_id, i.position))) };
  }

  return { create, edit, removeBoard, load, usedToday };
}
