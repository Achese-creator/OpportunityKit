// The OpportunityKit server logic, built by createApp(deps). Everything it needs (database,
// AI call, clock, limit) is passed in. This file reads no environment variables and never
// imports the real AI client, so the only way to get a stubbed AI is to build an app in code
// (tests do; index.ts, the live entry point, passes the real one).
import type { Database } from 'bun:sqlite';
import { timingSafeEqual } from 'node:crypto';
import { BRIEF_FORMAT_VERSION, PROMPT_VERSION, SYSTEM_PROMPT, buildUserMessage, checkLink, normalizeText, parseExtraction, verifyAnalysis, verifyFields } from './extract';
import { MAX_BOARD_BODY_BYTES, MAX_KEY_BODY_BYTES, createBoards, type Failure } from './boards';
import { renderBoard, renderBoardNotFound, renderBoardRemoved, renderNewBoard } from './boardpages';
import { loadAnalysis, loadFields, renderBrief, renderLegacy, renderNotFound, renderRemoved, type BriefRow } from './render';

export const MAX_CHARS = 15_000;
export const MAX_DAILY_LIMIT = 50; // the one daily-limit setting: the cap may be lowered (by DAILY_AI_LIMIT or code), never raised
export const MAX_BODY_BYTES = 256 * 1024;
const MAX_DELETE_BODY_BYTES = 1024; // a delete request holds one 43-character key
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes (256 bits), base64url
const DEFAULT_AI_TIMEOUT_MS = 100_000; // the reply is longer now (fields plus rules), so it may take longer
const DEFAULT_LOCK_TTL_MS = 180_000; // longer than the AI timeout, so a live call never outlives its lock

type Turn = { role: 'user' | 'assistant'; content: string };

export type Deps = {
  db: Database;
  complete: (system: string, messages: Turn[], opts?: { signal?: AbortSignal }) => Promise<string>;
  isRefusal?: (err: unknown) => boolean;
  modelName?: () => Promise<string | null>;
  dailyLimit: number;
  publicDir: string;
  /** The one public address, e.g. https://example.org. Never taken from request headers. Without it no canonical/og:url is written and deleting is refused. */
  publicBaseUrl?: string;
  now?: () => number;
  aiTimeoutMs?: number;
  lockTtlMs?: number;
  /** New boards allowed per UTC day (default and maximum 100). Separate from dailyLimit, which is the AI quota. */
  boardDailyLimit?: number;
  /** Makes board ids. Only tests replace it, to force a collision. */
  newBoardId?: () => string;
};

/** The public origin, normalised once: scheme and host only (lower case, no trailing slash). Anything else is a configuration error. */
export function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try { url = new URL(String(raw).trim()); } catch { throw new Error('The public base URL is not a valid URL'); }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('The public base URL must be an http(s) address with no path, query or credentials');
  }
  return url.origin;
}

/** Create tables if missing. Nothing is dropped or altered, so existing records are untouched. */
export function initSchema(db: Database): void {
  db.exec('PRAGMA busy_timeout = 5000');
  // Deleted rows (a removed brief's original text) are overwritten with zeros rather than left in the file's free space.
  db.exec('PRAGMA secure_delete = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS records (
      id TEXT PRIMARY KEY,
      input_text TEXT NOT NULL,
      title TEXT,
      deadline TEXT,
      deadline_quote TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS ai_usage (
      day TEXT PRIMARY KEY,
      count INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS briefs (
      id TEXT PRIMARY KEY,
      format_version INTEGER NOT NULL,
      original_text TEXT NOT NULL,
      norm_hash TEXT NOT NULL UNIQUE,
      fields_json TEXT NOT NULL,
      char_count INTEGER NOT NULL,
      model TEXT,
      prompt_version INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    -- Version 2 briefs (with eligibility data). A separate table, because briefs.norm_hash is UNIQUE:
    -- the same text may have an older brief in \`briefs\` and a new one here. Older rows are never touched.
    CREATE TABLE IF NOT EXISTS briefs_v2 (
      id TEXT PRIMARY KEY,
      format_version INTEGER NOT NULL,
      original_text TEXT NOT NULL,
      norm_hash TEXT NOT NULL UNIQUE,
      fields_json TEXT NOT NULL,
      analysis_json TEXT NOT NULL,
      char_count INTEGER NOT NULL,
      model TEXT,
      prompt_version INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS locks (
      norm_hash TEXT PRIMARY KEY,
      token TEXT NOT NULL,
      locked_at INTEGER NOT NULL
    );
    -- Delete keys (prompt 4): only the SHA-256 hash of a key is stored, and only for briefs created after this existed.
    -- A separate table, so no existing table is altered. Older briefs have no row here, so they cannot be deleted.
    CREATE TABLE IF NOT EXISTS brief_tokens (
      brief_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL
    );
    -- What is left of a deleted brief: its public id and when it was removed. Nothing else.
    CREATE TABLE IF NOT EXISTS removed_briefs (
      id TEXT PRIMARY KEY,
      removed_at TEXT NOT NULL
    );
  `);
}

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', // keeps unguessable brief URLs out of Referer headers
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...headers } });
const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', Vary: 'Accept' } });

const STATIC_FILES = new Set(['/style.css', '/home.js', '/brief.js', '/share.js', '/eligibility.js', '/check.js', '/dates.js', '/timeline.js', '/calendar.js', '/checklist.js', '/deletekey.js', '/deletion.js', '/questions.js', '/card.js', '/boardkeys.js', '/boards.js', '/board.js', '/library.js', '/librarystore.js']);
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const newDeleteToken = (): string => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
const hashToken = (token: string): string => new Bun.CryptoHasher('sha256').update(token).digest('hex');
/** Compares two equal-length hex hashes without stopping at the first difference. */
const sameHash = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export function createApp(deps: Deps) {
  const { db, complete, publicDir } = deps;
  const now = deps.now ?? Date.now;
  const aiTimeoutMs = deps.aiTimeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
  const lockTtlMs = deps.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
  const dailyLimit = deps.dailyLimit;
  if (!Number.isInteger(dailyLimit) || dailyLimit < 0 || dailyLimit > MAX_DAILY_LIMIT) {
    throw new Error(`Daily limit must be a whole number from 0 to ${MAX_DAILY_LIMIT}`);
  }
  const baseUrl = deps.publicBaseUrl === undefined ? null : normalizeBaseUrl(deps.publicBaseUrl); // normalised once
  initSchema(db);

  const day = () => new Date(now()).toISOString().slice(0, 10);
  const usedToday = (): number =>
    (db.query('SELECT count FROM ai_usage WHERE day = ?').get(day()) as { count: number } | null)?.count ?? 0;

  type Gate = { kind: 'existing'; id: string } | { kind: 'busy' } | { kind: 'limit' } | { kind: 'acquired'; token: string };

  // One immediate (write-locked) transaction: duplicate check, stale-lock cleanup, lock check, daily
  // cap and the reservation of both lock and quota all happen together, so nothing can interleave.
  // The quota is spent here, before the AI call, which is why failed attempts count.
  const enter = db.transaction((hash: string): Gate => {
    // Only version 2 counts as a duplicate: text that has just an older brief gets a new one.
    const hit = db.query('SELECT id FROM briefs_v2 WHERE norm_hash = ?').get(hash) as { id: string } | null;
    if (hit) return { kind: 'existing', id: hit.id };
    db.query('DELETE FROM locks WHERE locked_at < ?').run(now() - lockTtlMs);
    if (db.query('SELECT 1 FROM locks WHERE norm_hash = ?').get(hash)) return { kind: 'busy' };
    if (usedToday() >= dailyLimit) return { kind: 'limit' };
    db.query('INSERT INTO ai_usage (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1').run(day());
    const token = crypto.randomUUID();
    db.query('INSERT INTO locks (norm_hash, token, locked_at) VALUES (?, ?, ?)').run(hash, token, now());
    return { kind: 'acquired', token };
  });

  const release = (hash: string, token: string) =>
    db.query('DELETE FROM locks WHERE norm_hash = ? AND token = ?').run(hash, token);

  const briefUrl = (id: string) => `/r/${id}`;
  const publicFields = (id: string) => ({ id, url: briefUrl(id), ...(baseUrl ? { public_url: `${baseUrl}${briefUrl(id)}` } : {}) });

  /** The request body as JSON, with the size enforced here on the bytes actually received (a Content-Length header alone can be absent or wrong). */
  async function readJson(req: Request, maxBytes: number): Promise<{ ok: true; body: any } | { ok: false; res: Response }> {
    if (Number(req.headers.get('content-length') ?? 0) > maxBytes) return { ok: false, res: json({ error: 'Request is too large.' }, 413) };
    const raw = await req.text();
    if (Buffer.byteLength(raw) > maxBytes) return { ok: false, res: json({ error: 'Request is too large.' }, 413) };
    try { return { ok: true, body: JSON.parse(raw) }; } catch { return { ok: false, res: json({ error: 'Request body must be JSON.' }, 400) }; }
  }

  async function createBrief(req: Request): Promise<Response> {
    if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      return json({ error: 'Request must be JSON.' }, 415);
    }
    const read = await readJson(req, MAX_BODY_BYTES);
    if (!read.ok) return read.res;
    const body: { text?: unknown } = read.body;
    if (typeof body?.text !== 'string') return json({ error: 'Paste an announcement first.' }, 400);
    const text = body.text;
    if (text.trim() === '') return json({ error: 'Paste an announcement first.' }, 400);
    if (text.length > MAX_CHARS) {
      return json({ error: `The announcement is ${text.length.toLocaleString('en-US')} characters. The limit is ${MAX_CHARS.toLocaleString('en-US')}.` }, 413);
    }

    const norm = normalizeText(text);
    const hash = new Bun.CryptoHasher('sha256').update(norm).digest('hex');

    const gate = enter.immediate(hash);
    if (gate.kind === 'existing') return json({ ...publicFields(gate.id), duplicate: true }); // never a delete key
    if (gate.kind === 'busy') {
      return json({ error: 'This announcement is already being processed. Wait a few seconds and try again.', code: 'processing' }, 409);
    }
    if (gate.kind === 'limit') {
      // The count is per UTC day, so the reset is the next 00:00 UTC.
      const at = new Date(now());
      const tomorrow = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1);
      const reset = new Date(tomorrow);
      const resetText = `${reset.getUTCDate()} ${MONTHS[reset.getUTCMonth()]} ${reset.getUTCFullYear()} at 00:00 UTC`;
      return json(
        { error: `Today's limit of ${dailyLimit} new briefs has been reached. Your pasted text is still here. The limit resets on ${resetText}. Briefs that already exist still open.`, code: 'limit', resets_at: reset.toISOString() },
        429,
        { 'Retry-After': String(Math.max(1, Math.ceil((tomorrow - now()) / 1000))) },
      );
    }

    // From here on this request holds the lock; the finally block always lets go of it.
    try {
      const token = crypto.randomUUID();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), aiTimeoutMs);
      let raw: string;
      try {
        raw = await withTimeout(complete(SYSTEM_PROMPT, [{ role: 'user', content: buildUserMessage(text, token) }], { signal: controller.signal }), aiTimeoutMs, 'The AI call');
      } finally { clearTimeout(timer); }

      const extraction = parseExtraction(raw);
      const fields = verifyFields(extraction.fields, text);
      const analysis = verifyAnalysis(extraction, text);
      let model: string | null = null;
      if (deps.modelName) { try { model = await withTimeout(deps.modelName(), 2000, 'Model lookup'); } catch { /* optional metadata */ } }

      const id = crypto.randomUUID();
      // The delete key is made here, stored only as a hash in the same transaction as the brief, and returned only below.
      const saved = db.transaction((): { id: string; deleteKey: string | null } => {
        const r = db.query(
          `INSERT INTO briefs_v2 (id, format_version, original_text, norm_hash, fields_json, analysis_json, char_count, model, prompt_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(norm_hash) DO NOTHING`,
        ).run(id, BRIEF_FORMAT_VERSION, text, hash, JSON.stringify(fields), JSON.stringify(analysis), text.length, model, PROMPT_VERSION);
        if (r.changes === 1) {
          const deleteKey = newDeleteToken();
          db.query('INSERT INTO brief_tokens (brief_id, token_hash) VALUES (?, ?)').run(id, hashToken(deleteKey));
          return { id, deleteKey };
        }
        return { id: (db.query('SELECT id FROM briefs_v2 WHERE norm_hash = ?').get(hash) as { id: string }).id, deleteKey: null };
      }).immediate();
      // Someone else's brief for the same text (a lost race) is a duplicate and gets no key.
      if (saved.deleteKey === null) return json({ ...publicFields(saved.id), duplicate: true });
      return json({ ...publicFields(saved.id), duplicate: false, delete_token: saved.deleteKey }, 201, { 'Cache-Control': 'no-store' });
    } catch (err) {
      if (deps.isRefusal?.(err)) {
        console.error('AI refused:', (err as Error).message);
        return json({ error: "The assistant isn't available right now. No brief was saved. Please try again later." }, 503);
      }
      console.error('Brief creation failed:', err);
      return json({ error: 'The announcement could not be turned into a brief. Nothing was saved. You can try again.' }, 502);
    } finally {
      release(hash, gate.token);
    }
  }

  function getRecord(req: Request, id: string): Response {
    const accept = req.headers.get('accept') ?? '';
    const wantsJson = accept.includes('application/json') && !accept.includes('text/html');
    const notFound = () => (wantsJson ? json({ error: 'Record not found.' }, 404) : html(renderNotFound(), 404));
    if (!ID_RE.test(id)) return notFound();
    // A deleted brief leaves only its id behind, and the link says so.
    if (db.query('SELECT 1 FROM removed_briefs WHERE id = ?').get(id)) {
      return wantsJson ? json({ error: 'This brief was removed.' }, 410) : html(renderRemoved(), 410);
    }

    // Version 2 first, then older briefs (shown as they are, without eligibility), then legacy records.
    const brief = (db.query('SELECT id, original_text, fields_json, analysis_json, format_version, created_at FROM briefs_v2 WHERE id = ?').get(id)
      ?? db.query('SELECT id, original_text, fields_json, NULL AS analysis_json, format_version, created_at FROM briefs WHERE id = ?').get(id)) as BriefRow | null;
    if (brief) {
      if (!wantsJson) return html(renderBrief(brief, baseUrl));
      const fields = loadFields(brief.fields_json);
      const link = checkLink(fields.application_link.value, brief.original_text);
      const analysis = brief.analysis_json === null ? null : loadAnalysis(brief.analysis_json);
      return json({
        id: brief.id, format_version: brief.format_version, created_at: brief.created_at,
        fields, application_link_clickable: link.ok, original_text: brief.original_text,
        ...(analysis ?? {}), eligibility_available: analysis !== null,
      });
    }

    // Early validation records: same URL, same JSON as before, never modified.
    const legacy = db.query('SELECT id, title, deadline, deadline_quote, created_at FROM records WHERE id = ?').get(id) as Record<string, unknown> | null;
    if (legacy) return wantsJson ? json(legacy) : html(renderLegacy(legacy as any));
    return notFound();
  }

  // Deleting a brief. Only a request from the brief's own page on the configured address is accepted, and only with the
  // key that was returned when the brief was created. CORS is not relied on: the Origin and Sec-Fetch-Site headers are checked here.
  async function deleteBrief(req: Request, id: string): Promise<Response> {
    if (baseUrl === null || req.headers.get('origin') !== baseUrl) {
      return json({ error: 'Brief deletion only works from the brief page on its official address.', code: 'origin' }, 403);
    }
    const site = req.headers.get('sec-fetch-site');
    if (site !== null && site !== 'same-origin') return json({ error: 'Brief deletion only works from the brief page on its official address.', code: 'origin' }, 403);
    if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return json({ error: 'Request must be JSON.' }, 415);
    const read = await readJson(req, MAX_DELETE_BODY_BYTES);
    if (!read.ok) return read.res;
    const key = read.body?.token;
    if (typeof key !== 'string' || !TOKEN_RE.test(key)) return json({ error: 'A valid delete key is required.', code: 'token' }, 400);
    if (!ID_RE.test(id)) return json({ error: 'Record not found.' }, 404);
    if (db.query('SELECT 1 FROM removed_briefs WHERE id = ?').get(id)) return json({ error: 'This brief was removed.' }, 410);

    // One transaction: the brief, its original text, its extracted data and the key hash go together. Only the id and the
    // removal time stay. The daily counter is not touched, so deleting never gives allowance back.
    const outcome = db.transaction((): 'deleted' | 'denied' => {
      const stored = db.query('SELECT token_hash FROM brief_tokens WHERE brief_id = ?').get(id) as { token_hash: string } | null;
      const exists = db.query('SELECT 1 FROM briefs_v2 WHERE id = ?').get(id);
      // A brief with no key (older briefs), a missing brief and a wrong key all look the same from outside.
      if (!stored || !exists || !sameHash(hashToken(key), stored.token_hash)) return 'denied';
      db.query('DELETE FROM briefs_v2 WHERE id = ?').run(id);
      db.query('DELETE FROM brief_tokens WHERE brief_id = ?').run(id);
      db.query('INSERT OR IGNORE INTO removed_briefs (id, removed_at) VALUES (?, ?)').run(id, new Date(now()).toISOString());
      return 'deleted';
    }).immediate();
    if (outcome === 'denied') return json({ error: "This device's delete key does not match this brief, so it was not deleted.", code: 'token' }, 403);
    return json({ removed: true });
  }

  // ---- Boards (see boards.ts). No AI, no quota and no brief is touched by anything below.
  const boards = createBoards({ db, now, baseUrl, dailyLimit: deps.boardDailyLimit, newId: deps.newBoardId });
  const boardFailure = (f: Failure) => json(f.body, f.status, f.retryAfter ? { 'Retry-After': String(f.retryAfter) } : {});

  /** A JSON object body, size-checked on the bytes received. Changes also need the configured Origin (CORS is not relied on) and a same-origin Sec-Fetch-Site. */
  async function boardBody(req: Request, maxBytes: number, change: boolean): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; res: Response }> {
    if (change) {
      const refused = { ok: false as const, res: json({ error: 'Board changes only work from the board page on its official address.', code: 'origin' }, 403) };
      if (baseUrl === null || req.headers.get('origin') !== baseUrl) return refused;
      const site = req.headers.get('sec-fetch-site');
      if (site !== null && site !== 'same-origin') return refused;
    }
    if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return { ok: false, res: json({ error: 'Request must be JSON.' }, 415) };
    const read = await readJson(req, maxBytes);
    if (!read.ok) return read;
    if (read.body === null || typeof read.body !== 'object' || Array.isArray(read.body)) return { ok: false, res: json({ error: 'Request body must be a JSON object.' }, 400) };
    return { ok: true, body: read.body };
  }

  async function createBoard(req: Request): Promise<Response> {
    const read = await boardBody(req, MAX_BOARD_BODY_BYTES, false);
    if (!read.ok) return read.res;
    let made: ReturnType<typeof boards.create>;
    try { made = boards.create({ title: read.body.title, description: read.body.description, briefs: read.body.briefs }); } catch (err) {
      console.error('Board creation failed:', (err as Error).message); // the message only: never the request, so never a key
      return json({ error: 'The board could not be created. Nothing was saved and today\'s limit was not used. You can try again.' }, 500);
    }
    if (!made.ok) return boardFailure(made);
    // The edit key is in this response and nowhere else: never in a URL, a page, a log or an error.
    return json({ id: made.id, url: `/b/${made.id}`, ...(baseUrl ? { public_url: `${baseUrl}/b/${made.id}` } : {}), key: made.key }, 201, { 'Cache-Control': 'no-store' });
  }

  async function changeBoard(req: Request, id: string, what: 'edit' | 'delete'): Promise<Response> {
    const read = await boardBody(req, what === 'edit' ? MAX_BOARD_BODY_BYTES : MAX_KEY_BODY_BYTES, true);
    if (!read.ok) return read.res;
    try {
      if (what === 'delete') {
        const done = boards.removeBoard(id, read.body.key);
        return done.ok ? json({ removed: true }) : boardFailure(done);
      }
      const done = boards.edit(id, { key: read.body.key, title: read.body.title, description: read.body.description, add: read.body.add, remove: read.body.remove });
      return done.ok ? json({ updated: true, count: done.count }) : boardFailure(done);
    } catch (err) {
      console.error('Board change failed:', (err as Error).message);
      return json({ error: 'The board could not be changed. Nothing was changed. You can try again.' }, 500);
    }
  }

  function getBoard(id: string): Response {
    const found = boards.load(id);
    if (found.kind === 'removed') return html(renderBoardRemoved(), 410);
    if (found.kind === 'missing') return html(renderBoardNotFound(), 404);
    return html(renderBoard(found.board, found.rows, baseUrl, now()));
  }

  function newBoardPage(search: URLSearchParams): Response {
    const brief = search.get('brief') ?? '';
    // One brief picked with "Add to a board" fills the first line. Anything that is not a plain id is ignored; the page escapes it either way.
    const prefill = ID_RE.test(brief) ? (baseUrl ? `${baseUrl}/r/${brief}` : brief) : '';
    return html(renderNewBoard(prefill));
  }

  async function status(): Promise<Response> {
    let model: string | null = null;
    if (deps.modelName) { try { model = await withTimeout(deps.modelName(), 2000, 'Model lookup'); } catch { /* unknown */ } }
    return json({ model, dailyLimit, usedToday: usedToday() });
  }

  function staticFile(name: string): Response {
    return new Response(Bun.file(`${publicDir}/${name}`), { headers: { ...SECURITY_HEADERS, 'Cache-Control': 'no-cache' } });
  }

  return {
    usedToday,
    async fetch(req: Request): Promise<Response> {
      try {
        const { pathname } = new URL(req.url);
        if (req.method === 'POST' && pathname === '/api/briefs') return await createBrief(req);
        const del = req.method === 'POST' ? pathname.match(/^\/api\/briefs\/([^/]+)\/delete$/) : null;
        if (del) return await deleteBrief(req, del[1]);
        if (req.method === 'POST' && pathname === '/api/boards') return await createBoard(req);
        const boardChange = req.method === 'POST' ? pathname.match(/^\/api\/boards\/([^/]+)\/(edit|delete)$/) : null;
        if (boardChange) return await changeBoard(req, boardChange[1], boardChange[2] as 'edit' | 'delete');
        if (req.method === 'GET') {
          if (pathname === '/') return staticFile('index.html');
          if (pathname === '/workspace') return staticFile('workspace.html');
          if (pathname === '/library') return staticFile('library.html');
          // The workspace's earlier address keeps working: a permanent redirect, with the same security headers as every page.
          if (pathname === '/app') return new Response(null, { status: 308, headers: { ...SECURITY_HEADERS, Location: '/workspace', 'Cache-Control': 'no-cache' } });
          if (STATIC_FILES.has(pathname)) return staticFile(pathname.slice(1));
          if (pathname === '/api/status') return await status();
          if (pathname.startsWith('/r/')) return getRecord(req, pathname.slice(3));
          if (pathname === '/boards/new') return newBoardPage(new URL(req.url).searchParams);
          if (pathname.startsWith('/b/')) return getBoard(pathname.slice(3));
        }
        return json({ error: 'Not found.' }, 404);
      } catch (err) {
        console.error(err);
        return json({ error: 'Server error.' }, 500);
      }
    },
  };
}
