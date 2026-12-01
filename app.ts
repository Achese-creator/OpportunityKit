// The OpportunityKit server logic, built by createApp(deps). Everything it needs (database,
// AI call, clock, limit) is passed in. This file reads no environment variables and never
// imports the real AI client, so the only way to get a stubbed AI is to build an app in code
// (tests do; index.ts, the live entry point, passes the real one).
import type { Database } from 'bun:sqlite';
import { BRIEF_FORMAT_VERSION, PROMPT_VERSION, SYSTEM_PROMPT, buildUserMessage, checkLink, normalizeText, parseExtraction, verifyAnalysis, verifyFields } from './extract';
import { loadAnalysis, loadFields, renderBrief, renderLegacy, renderNotFound, type BriefRow } from './render';

export const MAX_CHARS = 15_000;
export const MAX_DAILY_LIMIT = 20; // the daily cap may be lowered, never raised
export const MAX_BODY_BYTES = 256 * 1024;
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
  now?: () => number;
  aiTimeoutMs?: number;
  lockTtlMs?: number;
};

/** Create tables if missing. Nothing is dropped or altered, so existing records are untouched. */
export function initSchema(db: Database): void {
  db.exec('PRAGMA busy_timeout = 5000');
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

const STATIC_FILES = new Set(['/style.css', '/home.js', '/brief.js', '/share.js', '/eligibility.js', '/check.js', '/dates.js', '/timeline.js', '/calendar.js', '/checklist.js']);
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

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

  async function createBrief(req: Request): Promise<Response> {
    if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      return json({ error: 'Request must be JSON.' }, 415);
    }
    if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json({ error: 'Request is too large.' }, 413);

    let body: { text?: unknown };
    try { body = await req.json(); } catch { return json({ error: 'Request body must be JSON.' }, 400); }
    if (typeof body?.text !== 'string') return json({ error: 'Paste an announcement first.' }, 400);
    const text = body.text;
    if (text.trim() === '') return json({ error: 'Paste an announcement first.' }, 400);
    if (text.length > MAX_CHARS) {
      return json({ error: `The announcement is ${text.length.toLocaleString('en-US')} characters. The limit is ${MAX_CHARS.toLocaleString('en-US')}.` }, 413);
    }

    const norm = normalizeText(text);
    const hash = new Bun.CryptoHasher('sha256').update(norm).digest('hex');

    const gate = enter.immediate(hash);
    if (gate.kind === 'existing') return json({ id: gate.id, url: briefUrl(gate.id), duplicate: true });
    if (gate.kind === 'busy') {
      return json({ error: 'This announcement is already being processed. Wait a few seconds and try again.', code: 'processing' }, 409);
    }
    if (gate.kind === 'limit') {
      const tomorrow = Date.UTC(new Date(now()).getUTCFullYear(), new Date(now()).getUTCMonth(), new Date(now()).getUTCDate() + 1);
      return json(
        { error: `Today's limit of ${dailyLimit} new briefs has been reached. Briefs that already exist still open. Please try again tomorrow (the limit resets at midnight UTC).`, code: 'limit' },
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
      const saved = db.transaction(() => {
        const r = db.query(
          `INSERT INTO briefs_v2 (id, format_version, original_text, norm_hash, fields_json, analysis_json, char_count, model, prompt_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(norm_hash) DO NOTHING`,
        ).run(id, BRIEF_FORMAT_VERSION, text, hash, JSON.stringify(fields), JSON.stringify(analysis), text.length, model, PROMPT_VERSION);
        if (r.changes === 1) return id;
        return (db.query('SELECT id FROM briefs_v2 WHERE norm_hash = ?').get(hash) as { id: string }).id;
      }).immediate();
      return json({ id: saved, url: briefUrl(saved), duplicate: false }, 201);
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

    // Version 2 first, then older briefs (shown as they are, without eligibility), then legacy records.
    const brief = (db.query('SELECT id, original_text, fields_json, analysis_json, format_version, created_at FROM briefs_v2 WHERE id = ?').get(id)
      ?? db.query('SELECT id, original_text, fields_json, NULL AS analysis_json, format_version, created_at FROM briefs WHERE id = ?').get(id)) as BriefRow | null;
    if (brief) {
      if (!wantsJson) return html(renderBrief(brief));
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
        if (req.method === 'GET') {
          if (pathname === '/') return staticFile('index.html');
          if (STATIC_FILES.has(pathname)) return staticFile(pathname.slice(1));
          if (pathname === '/api/status') return await status();
          if (pathname.startsWith('/r/')) return getRecord(req, pathname.slice(3));
        }
        return json({ error: 'Not found.' }, 404);
      } catch (err) {
        console.error(err);
        return json({ error: 'Server error.' }, 500);
      }
    },
  };
}
