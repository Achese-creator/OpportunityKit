// Live entry point: the only place that opens the production database and uses the real AI.
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { complete, currentModelName, isRefusal } from './ai';
import { MAX_BODY_BYTES, MAX_DAILY_LIMIT, createApp } from './app';

// The public address of this app. It is the only source for canonical/og:url tags, copied and WhatsApp links, calendar
// links and the origin a delete request must come from. It is never read from request headers. createApp normalises it.
const PUBLIC_BASE_URL = 'https://popcorn-vertical-anointer-vitalize.artifacts.sant.ai';

// DAILY_AI_LIMIT can lower the cap (e.g. 3 for testing). It can never raise it above MAX_DAILY_LIMIT (50): createApp refuses to start.
const DAILY_LIMIT = Number(process.env.DAILY_AI_LIMIT ?? MAX_DAILY_LIMIT);

// DATABASE_URL points at the persistent volume in deployment (/app/data), so records survive redeploys.
const dbPath = process.env.DATABASE_URL || './data/app.db';
mkdirSync(dirname(dbPath), { recursive: true });

const app = createApp({
  db: new Database(dbPath, { create: true }),
  complete,
  isRefusal,
  modelName: async () => (await currentModelName())?.label ?? null,
  dailyLimit: DAILY_LIMIT,
  publicBaseUrl: PUBLIC_BASE_URL,
  publicDir: `${import.meta.dir}/public`,
});

export default {
  port: Number(process.env.PORT) || 3000,
  hostname: '0.0.0.0',
  maxRequestBodySize: MAX_BODY_BYTES,
  // Bun closes a connection after 10 s without a response by default, which cuts off slow AI replies even
  // though the handler keeps running. 150 s is above the 100 s AI timeout and the 120 s browser timeout.
  idleTimeout: 150,
  fetch: app.fetch,
};
