// Live entry point: the only place that opens the production database and uses the real AI.
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { complete, currentModelName, isRefusal } from './ai';
import { MAX_BODY_BYTES, MAX_DAILY_LIMIT, createApp } from './app';

// DAILY_AI_LIMIT can lower the cap (e.g. 3 for testing). It can never raise it above 20.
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
  publicDir: `${import.meta.dir}/public`,
});

export default {
  port: Number(process.env.PORT) || 3000,
  hostname: '0.0.0.0',
  maxRequestBodySize: MAX_BODY_BYTES,
  fetch: app.fetch,
};
