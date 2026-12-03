// A local instance for tests/e2e-flows.mjs: the real app (createApp) with a STUBBED AI and a TEMPORARY database.
// Usage: bun tests/e2e-server.ts <port> <path of a new temporary database>
// It never imports the real AI client, never opens ./data/app.db and listens on 127.0.0.1 only. The stub knows three
// fictional announcements (below) and answers like the model would, after a short pause so the loading state can be seen.
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { MAX_BODY_BYTES, createApp } from '../app';

const port = Number(process.argv[2]);
const dbPath = process.argv[3];
if (!Number.isInteger(port) || !dbPath || dbPath.includes(join('data', 'app.db'))) throw new Error('Give a port and a temporary database path');

export const ANNOUNCEMENTS = {
  lantern: `Lantern Coding Fellowship 2027 (fictional)
Lantern Trust (fictional) invites applications for its coding fellowship.
Open to current university students.
Applicants must have built at least one software project.
Submit a CV and a short project description.
There is a $10 application fee.
Applications close on 15 January 2027.
Apply at https://example.org/lantern-fellowship`,
  riverbank: `Riverbank Design Sprint (fictional)
A weekend design sprint for young designers.
Open to applicants aged 18 to 25.
Send your portfolio on WhatsApp to register.
Registration closes on 20 December 2026.`,
  northfield: `Northfield Writing Scholarship (fictional)
Northfield Library (fictional) offers a writing scholarship.
Open to residents of Northfield.
Submit one short story of up to 2,000 words.
Entries close on 31 January 2027.
Apply at https://example.org/northfield-scholarship`,
};

const f = (value: string | null, quote: string | null) => ({ value, quote });
const rule = (id: string, requirement: string, question: string, quote: string, mandatory = true) =>
  ({ id, requirement, question, quote, mandatory, ambiguous: false, passing_answer: 'yes', any_group: null });
const REPLIES: Record<keyof typeof ANNOUNCEMENTS, unknown> = {
  lantern: {
    title: f('Lantern Coding Fellowship 2027 (fictional)', 'Lantern Coding Fellowship 2027 (fictional)'),
    organisation: f('Lantern Trust (fictional)', 'Lantern Trust (fictional) invites applications'),
    type: f('fellowship', 'coding fellowship'),
    deadline: f('15 January 2027', 'Applications close on 15 January 2027.'),
    application_link: f('https://example.org/lantern-fellowship', 'Apply at https://example.org/lantern-fellowship'),
    rules: [
      rule('r1', 'Current university student', 'Are you a current university student?', 'Open to current university students.'),
      rule('r2', 'Built a software project', 'Have you built at least one software project?', 'Applicants must have built at least one software project.', false),
    ],
    documents: [{ name: 'CV', quote: 'Submit a CV and a short project description.' }, { name: 'Short project description', quote: 'Submit a CV and a short project description.' }],
    fees: f('$10 application fee', 'There is a $10 application fee.'),
    unstated: { age: true, location_nationality: true, education: false, experience: false },
  },
  riverbank: {
    title: f('Riverbank Design Sprint (fictional)', 'Riverbank Design Sprint (fictional)'),
    organisation: f(null, null),
    type: f('other', null),
    deadline: f('20 December 2026', 'Registration closes on 20 December 2026.'),
    application_link: f(null, null),
    rules: [rule('r1', 'Aged 18 to 25', 'Are you aged 18 to 25?', 'Open to applicants aged 18 to 25.')],
    documents: [{ name: 'Portfolio', quote: 'Send your portfolio on WhatsApp to register.' }],
    fees: f(null, null),
    unstated: { age: false, location_nationality: true, education: true, experience: true },
  },
  northfield: {
    title: f('Northfield Writing Scholarship (fictional)', 'Northfield Writing Scholarship (fictional)'),
    organisation: f('Northfield Library (fictional)', 'Northfield Library (fictional) offers a writing scholarship.'),
    type: f('scholarship', 'writing scholarship'),
    deadline: f('31 January 2027', 'Entries close on 31 January 2027.'),
    application_link: f('https://example.org/northfield-scholarship', 'Apply at https://example.org/northfield-scholarship'),
    rules: [rule('r1', 'Resident of Northfield', 'Do you live in Northfield?', 'Open to residents of Northfield.')],
    documents: [{ name: 'Short story', quote: 'Submit one short story of up to 2,000 words.' }],
    fees: f(null, null),
    unstated: { age: true, location_nationality: false, education: true, experience: true },
  },
};

let calls = 0;
const app = createApp({
  db: new Database(dbPath, { create: true }),
  complete: async (_system, messages) => {
    calls++;
    const sent = messages.map((m) => m.content).join('\n');
    const key = (Object.keys(ANNOUNCEMENTS) as (keyof typeof ANNOUNCEMENTS)[]).find((k) => sent.includes(ANNOUNCEMENTS[k].split('\n')[0]));
    if (!key) throw new Error('The stub only knows the three fictional announcements');
    await Bun.sleep(1500); // long enough to see the skeleton and the status text
    return JSON.stringify(REPLIES[key]);
  },
  isRefusal: () => false,
  dailyLimit: 50,
  publicBaseUrl: `http://127.0.0.1:${port}`,
  publicDir: join(import.meta.dir, '..', 'public'),
});

// The same server settings as index.ts, on a local address.
Bun.serve({ port, hostname: '127.0.0.1', maxRequestBodySize: MAX_BODY_BYTES, idleTimeout: 150, fetch: (req) => (new URL(req.url).pathname === '/__stub-calls' ? Response.json({ calls }) : app.fetch(req)) });
console.log(`ready on ${port}`);
