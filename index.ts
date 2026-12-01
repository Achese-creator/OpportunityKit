import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { complete, currentModelName, isRefusal } from './ai';

const MAX_CHARS = 6000;
// Generous bound on the raw body so an oversized request is rejected before it is parsed.
const MAX_BODY_BYTES = 64 * 1024;

// Set DAILY_AI_LIMIT to lower the cap (e.g. 3 for testing). Counted per UTC day.
const DAILY_LIMIT = Number(process.env.DAILY_AI_LIMIT ?? 20);
if (!Number.isInteger(DAILY_LIMIT) || DAILY_LIMIT < 0) throw new Error('DAILY_AI_LIMIT must be a whole number');

// DATABASE_URL points at the persistent volume in deployment (/app/data), so records survive redeploys.
const dbPath = process.env.DATABASE_URL || './data/app.db';
mkdirSync(dirname(dbPath), { recursive: true });
const db = new Database(dbPath, { create: true });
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
`);

const today = () => new Date().toISOString().slice(0, 10);

function usedToday(): number {
  const row = db.query('SELECT count FROM ai_usage WHERE day = ?').get(today()) as { count: number } | null;
  return row?.count ?? 0;
}

// Check and increment in one synchronous transaction so concurrent requests can't both slip under the cap.
function reserveAiRequest(): boolean {
  return db.transaction(() => {
    if (usedToday() >= DAILY_LIMIT) return false;
    db.query(
      'INSERT INTO ai_usage (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1',
    ).run(today());
    return true;
  })();
}

const SYSTEM_PROMPT = `You extract exactly three fields from the user's text and reply with only a JSON object with exactly these keys:
- "title": the title of the item the text describes, or null.
- "deadline": the deadline exactly as the text states it, or null.
- "deadline_quote": the exact words from the text that state the deadline, copied verbatim, or null.
Use null for anything the text does not state. Never guess or invent.`;

type Extraction = { title: string | null; deadline: string | null; deadline_quote: string | null };

function parseExtraction(raw: string): Extraction {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('Model reply contained no JSON object');
  const obj = JSON.parse(match[0]);
  const field = (key: string): string | null => {
    const value = obj[key];
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string') throw new Error(`Field ${key} is not a string or null`);
    return value.trim() || null;
  };
  return { title: field('title'), deadline: field('deadline'), deadline_quote: field('deadline_quote') };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function analyze(req: Request): Promise<Response> {
  const length = Number(req.headers.get('content-length') ?? 0);
  if (length > MAX_BODY_BYTES) return json({ error: 'Request is too large.' }, 413);

  let body: { text?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Request body must be JSON.' }, 400);
  }
  if (typeof body?.text !== 'string') return json({ error: 'Field "text" is required.' }, 400);
  const text = body.text;
  if (text.trim() === '') return json({ error: 'Input is empty.' }, 400);
  if (text.length > MAX_CHARS) return json({ error: `Input exceeds ${MAX_CHARS} characters.` }, 413);

  if (!reserveAiRequest()) {
    return json({ error: `Daily limit of ${DAILY_LIMIT} AI requests reached. Try again tomorrow.` }, 429);
  }

  let fields: Extraction;
  try {
    const raw = await complete(SYSTEM_PROMPT, [{ role: 'user', content: text }]);
    fields = parseExtraction(raw);
  } catch (err) {
    if (isRefusal(err)) {
      console.error('AI refused:', (err as Error).message);
      return json({ error: "The assistant isn't available right now." }, 503);
    }
    console.error('Analysis failed:', err);
    return json({ error: 'The analysis failed. Nothing was saved.' }, 502);
  }

  const id = crypto.randomUUID();
  db.query(
    'INSERT INTO records (id, input_text, title, deadline, deadline_quote) VALUES (?, ?, ?, ?, ?)',
  ).run(id, text, fields.title, fields.deadline, fields.deadline_quote);

  return json({ id, url: `/r/${id}`, ...fields }, 201);
}

function getRecord(id: string): Response {
  const row = db.query(
    'SELECT id, title, deadline, deadline_quote, created_at FROM records WHERE id = ?',
  ).get(id);
  return row ? json(row) : json({ error: 'Record not found.' }, 404);
}

async function status(): Promise<Response> {
  return json({
    model: await currentModelName(),
    database: 'bun:sqlite (file at DATABASE_URL)',
    dailyLimit: DAILY_LIMIT,
    usedToday: usedToday(),
  });
}

const indexFile = Bun.file(`${import.meta.dir}/public/index.html`);

export default {
  port: Number(process.env.PORT) || 3000,
  hostname: '0.0.0.0',
  async fetch(req: Request): Promise<Response> {
    try {
      const { pathname } = new URL(req.url);
      if (req.method === 'POST' && pathname === '/api/analyze') return await analyze(req);
      if (req.method === 'GET' && pathname === '/api/status') return await status();
      if (req.method === 'GET' && pathname.startsWith('/r/')) return getRecord(pathname.slice(3));
      if (req.method === 'GET' && pathname === '/') return new Response(indexFile);
      return json({ error: 'Not found.' }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: 'Server error.' }, 500);
    }
  },
};
