// Tests for the review-corrections patch. Same rules as app.test.ts: STUBBED AI only, separate temporary
// databases, no real model call and no use of the production daily allowance.
//
// The one place real code meets a "network" is the cut-off test below: it runs the real ai.ts against a tiny local
// stand-in for the AI service on 127.0.0.1, so no request ever leaves this machine.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, MAX_BODY_BYTES } from '../app';
import { MIN_RULE_QUOTE_WORDS, SYSTEM_PROMPT, parseExtraction, verifyAnalysis, verifyQuote } from '../extract';
import { evaluate } from '../public/eligibility.js';
import { buildPage } from './fake-dom';

const ROOT = join(import.meta.dir, '..');
const PUBLIC = join(ROOT, 'public');
const PROD_DB = join(ROOT, 'data', 'app.db');
const prodBefore = existsSync(PROD_DB) ? { size: statSync(PROD_DB).size, mtime: statSync(PROD_DB).mtimeMs } : null;

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'opportunitykit-corrections-')); dirs.push(d); return d; };

// ---- A local stand-in for the AI service, set up before ai.ts or index.ts is loaded
const brokerRequests: any[] = [];
let brokerReply: () => any = () => ({});
const broker = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/provider') return Response.json({ provider: 'santai' });
    if (url.pathname === '/v1/messages') {
      brokerRequests.push(await req.json());
      return Response.json(brokerReply());
    }
    return new Response('not found', { status: 404 });
  },
});
process.env.SANTAI_AI_BASE_URL = `http://127.0.0.1:${broker.port}`;
process.env.SANTAI_AI_TOKEN = 'test-token-not-a-real-key';
process.env.DATABASE_URL = join(tmp(), 'index-test', 'app.db'); // index.ts opens this, never ./data/app.db

afterAll(() => {
  broker.stop(true);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// ---- Shared fixtures

const TEXT = `Campus Builders Fellowship 2027
Campus Builders is accepting applications for its fellowship.
Open to current students or graduates of any university.
Applicants must not be employed full time.
Applications close on 1 March 2027.`;
const NONE = { value: null, quote: null };
const FIELDS = {
  title: { value: 'Campus Builders Fellowship 2027', quote: 'Campus Builders Fellowship 2027' },
  organisation: { value: 'Campus Builders', quote: 'Campus Builders is accepting applications' },
  type: { value: 'fellowship', quote: 'fellowship' },
  deadline: { value: '1 March 2027', quote: 'Applications close on 1 March 2027.' },
  application_link: NONE,
};
const STUDENT_QUOTE = 'Open to current students or graduates of any university.';
const rule = (o: Record<string, unknown>) => ({
  id: 'r1', requirement: 'Current student', quote: STUDENT_QUOTE, mandatory: true, ambiguous: false,
  question: 'Are you a current student?', passing_answer: 'yes', any_group: null, ...o,
});
const R_STUDENT = rule({ id: 'r1', any_group: 'Status' });
const R_GRAD = rule({ id: 'r2', requirement: 'Graduate', question: 'Are you a graduate?', any_group: 'status' });
const R_EMPLOYED = rule({
  id: 'r3', requirement: 'Not employed full time', quote: 'Applicants must not be employed full time.',
  question: 'Are you employed full time?', passing_answer: 'no', any_group: null,
});
const BASE = {
  ...FIELDS, rules: [R_STUDENT, R_GRAD, R_EMPLOYED], documents: [], fees: NONE,
  unstated: { age: true, location_nationality: true, education: false, experience: true },
};
const reply = (patch: Record<string, unknown> = {}) => JSON.stringify({ ...BASE, ...patch });
const parse = (patch: Record<string, unknown> = {}) => parseExtraction(reply(patch));

function makeApp(complete: (system: string, messages: any[], opts?: any) => Promise<string>) {
  const db = new Database(join(tmp(), 'test.db'), { create: true });
  const app = createApp({ db, complete, isRefusal: () => false, dailyLimit: 20, publicDir: PUBLIC });
  return { app, db };
}
const post = (app: { fetch: (r: Request) => Promise<Response> }, text: string) =>
  app.fetch(new Request('http://localhost/api/briefs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }));
const getHtml = (app: { fetch: (r: Request) => Promise<Response> }, id: string) =>
  app.fetch(new Request(`http://localhost/r/${id}`, { headers: { accept: 'text/html' } })).then((r) => r.text());

// ---------------------------------------------------------------------------------------------
// 1. Server timeout

describe('1. the exported server configuration', () => {
  test('a response that takes longer than Bun\'s 10 second default still reaches the client', async () => {
    // Loads the real index.ts (with a temporary database) and serves ITS exported options, only swapping in a slow stub
    // handler and a free port. The real AI is never called: this handler never touches it.
    const mod = await import('../index');
    const config = mod.default;
    expect(config.idleTimeout).toBe(150);
    expect(config.idleTimeout).toBeGreaterThan(120); // above the 120 s browser timeout and the 100 s AI timeout
    expect(config.hostname).toBe('0.0.0.0');
    expect(config.maxRequestBodySize).toBe(MAX_BODY_BYTES);
    expect(config.fetch).toBeFunction();

    const started = Date.now();
    const server = Bun.serve({ ...config, port: 0, hostname: '127.0.0.1', fetch: async () => { await Bun.sleep(13_000); return new Response('slow but complete'); } });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('slow but complete');
      expect(Date.now() - started).toBeGreaterThanOrEqual(12_900);
    } finally {
      server.stop(true);
    }
  }, 40_000);
});

// ---------------------------------------------------------------------------------------------
// 2 + 8. Extraction instructions (text of the prompt; real-model behaviour is NOT tested here)

describe('2 + 8. extraction instructions', () => {
  test('state the alternatives rules, the four worked examples and the null-only group rule', () => {
    const p = SYSTEM_PROMPT;
    for (const phrase of [
      'genuine alternatives', 'must satisfy together', 'Do not decide that conditions are alternatives just because',
      'mark the affected rules "ambiguous": true', 'its own any_group name', 'Never put a preferred rule',
      'complete sentence or clause', '"any_group": always present on every rule', 'never use an empty string',
      'current students or recent graduates', 'female applicants who reside in Kano State',
      'Open to students or graduates. Applicants must also know programming.', 'Kano or Lagos',
    ]) expect(p, phrase).toContain(phrase);
  });

  test('require every requirement as a rule and consistent unstated flags, with no invented requirements', () => {
    const p = SYSTEM_PROMPT;
    for (const phrase of [
      'Every explicit eligibility requirement', 'footnote or a separate paragraph', 'Do not invent a requirement',
      'A flag must be false whenever the announcement states any requirement of that kind', 'if a rule covers age, "age" cannot be true',
      'location_nationality, education and experience',
    ]) expect(p, phrase).toContain(phrase);
  });

  test('ask for both keys on the five fields', () => {
    expect(SYSTEM_PROMPT).toContain('both keys {"value": ..., "quote": ...}, always present');
  });
});

// ---------------------------------------------------------------------------------------------
// 3. Group consistency

describe('3. any_group validation', () => {
  test('group names are trimmed and lower-cased, so names differing only by case are one group', () => {
    const out = parse({ rules: [rule({ id: 'a', any_group: '  Applicant_Status ' }), rule({ id: 'b', any_group: 'APPLICANT_status' })] });
    expect(out.rules.map((r) => r.any_group)).toEqual(['applicant_status', 'applicant_status']);
    const result = evaluate(out.rules.map((r) => ({ ...r, status: 'verified' })), new Map([['a', 'no'], ['b', 'yes']]));
    expect(result.groups.length).toBe(1);
    expect(result.overall).toBe('meets'); // one alternative is enough
  });

  test('an empty or whitespace-only group name is rejected; only explicit null means "no group"', () => {
    for (const bad of ['', '   ', '\t\n']) expect(() => parse({ rules: [rule({ any_group: bad })] }), JSON.stringify(bad)).toThrow();
    expect(parse({ rules: [rule({ any_group: null })] }).rules[0].any_group).toBeNull();
  });

  test('a mandatory and a preferred rule sharing a group: both become mandatory and ambiguous, nobody is dropped', () => {
    const out = parse({ rules: [rule({ id: 'a', any_group: 'g', mandatory: true }), rule({ id: 'b', any_group: 'g', mandatory: false })] });
    expect(out.rules.length).toBe(2);
    for (const r of out.rules) { expect(r.mandatory).toBe(true); expect(r.ambiguous).toBe(true); expect(r.any_group).toBe('g'); }
    // The false "Not eligible" from the review: a graduate says No to "student" and Yes to "graduate".
    const rules = out.rules.map((r) => ({ ...r, status: 'verified' }));
    expect(evaluate(rules, new Map([['a', 'no'], ['b', 'yes']])).overall).toBe('need_to_confirm');
    expect(evaluate(rules, new Map([['a', 'yes'], ['b', 'yes']])).overall).toBe('need_to_confirm');
  });

  test('a group where everyone agrees on "mandatory" is left exactly as the model wrote it', () => {
    const preferred = parse({ rules: [rule({ id: 'a', any_group: 'g', mandatory: false }), rule({ id: 'b', any_group: 'g', mandatory: false })] });
    expect(preferred.rules.every((r) => !r.mandatory && !r.ambiguous)).toBe(true);
  });

  test('two different alternative groups stay separate, and both must be satisfied', () => {
    const out = parse({ rules: [
      rule({ id: 'a', any_group: 'status' }), rule({ id: 'b', any_group: 'status' }),
      rule({ id: 'c', any_group: 'location' }), rule({ id: 'd', any_group: 'location' }),
    ] });
    expect(new Set(out.rules.map((r) => r.any_group)).size).toBe(2);
    const rules = out.rules.map((r) => ({ ...r, status: 'verified' }));
    const result = evaluate(rules, new Map([['a', 'yes'], ['b', 'no'], ['c', 'no'], ['d', 'no']]));
    expect(result.groups.length).toBe(2);
    expect(result.overall).toBe('not_eligible'); // the location group failed even though the status group passed
    expect(evaluate(rules, new Map([['a', 'yes'], ['b', 'no'], ['c', 'no'], ['d', 'yes']])).overall).toBe('meets');
  });

  test('null-group rules stay independent: each one must pass on its own', () => {
    const out = parse({ rules: [rule({ id: 'a', any_group: null }), rule({ id: 'b', any_group: null })] });
    const rules = out.rules.map((r) => ({ ...r, status: 'verified' }));
    const result = evaluate(rules, new Map([['a', 'yes'], ['b', 'no']]));
    expect(result.groups.length).toBe(2);
    expect(result.overall).toBe('not_eligible');
    expect(evaluate(rules, new Map([['a', 'yes'], ['b', 'yes']])).overall).toBe('meets');
  });
});

// ---------------------------------------------------------------------------------------------
// 4. Quote verification

describe('4. short rule quotes', () => {
  const quoted = (quote: string) => verifyAnalysis(parse({ rules: [rule({ quote })] }), TEXT).rules[0];

  test('one word, two words: kept but unverified. Three words and a full sentence: verified', () => {
    expect(MIN_RULE_QUOTE_WORDS).toBe(3);
    expect(quoted('students').status).toBe('unverified');
    expect(quoted('current students').status).toBe('unverified');
    expect(quoted('current students or').status).toBe('verified');
    expect(quoted(STUDENT_QUOTE).status).toBe('verified');
    expect(quoted('students').id).toBe('r1'); // the rule is retained, not discarded
  });

  test('quotation marks and extra spaces do not pad a short quote past the limit', () => {
    expect(quoted('"current   students"').status).toBe('unverified');
    expect(quoted('“current students or”').status).toBe('verified');
  });

  test('a too-short quote that does appear in the text makes the rule UNKNOWN, even when answered', () => {
    const analysis = verifyAnalysis(parse({ rules: [rule({ quote: 'students' })] }), TEXT);
    const out = evaluate(analysis.rules, new Map([['r1', 'yes']]));
    expect(out.rules.r1.state).toBe('UNKNOWN');
    expect(out.rules.r1.reasons).toContain('unverified');
    expect(out.overall).toBe('need_to_confirm');
  });

  test('a made-up requirement backed by a stray word is no longer "Quote found" (the review example)', () => {
    const text = 'Bootcamp held in Lagos, Nigeria. Applications close on 1 March 2027.';
    const analysis = verifyAnalysis(parse({ rules: [rule({ requirement: 'Nigerian citizen', quote: 'Nigeria' })] }), text);
    expect(analysis.rules[0].status).toBe('unverified');
  });

  test('verifyQuote itself is unchanged by default, and documents and fees are not held to the word minimum', () => {
    expect(verifyQuote('Nigeria', 'Held in Lagos, Nigeria.')).toBe(true);
    const out = verifyAnalysis(parse({ documents: [{ name: 'CV', quote: 'fellowship' }], fees: { value: '$5', quote: 'March' } }), TEXT);
    expect(out.documents[0].status).toBe('verified');
    expect(out.fees.status).toBe('verified');
  });

  test('through the app: the short-quote rule is saved, shown as Unverified, and an invented longer quote is still unverified', async () => {
    const { app } = makeApp(async () => reply({ rules: [rule({ id: 'r1', quote: 'students' }), rule({ id: 'r2', quote: 'must hold a master degree from any university' })] }));
    const res = await post(app, TEXT);
    expect(res.status).toBe(201);
    const html = await getHtml(app, (await res.json() as any).id);
    expect(html).toContain('data-id="r1"');
    expect(html).toContain('data-id="r2"');
    expect((html.match(/data-status="unverified"/g) ?? []).length).toBe(2);
    expect(html).not.toContain('data-status="verified"');
  });
});

// ---------------------------------------------------------------------------------------------
// 6. Required properties

describe('6. required properties', () => {
  const noKey = (o: Record<string, unknown>, key: string) => { const { [key]: _gone, ...rest } = o; return rest; };

  test('any_group: missing, a number, a boolean, an object and an array are rejected; null and a string are accepted', () => {
    expect(() => parse({ rules: [noKey(rule({}), 'any_group')] })).toThrow(/any_group/);
    for (const bad of [3, true, {}, ['a']]) expect(() => parse({ rules: [rule({ any_group: bad })] }), JSON.stringify(bad)).toThrow(/any_group/);
    expect(parse({ rules: [rule({ any_group: null })] }).rules[0].any_group).toBeNull();
    expect(parse({ rules: [rule({ any_group: 'status' })] }).rules[0].any_group).toBe('status');
  });

  test('every one of the five fields needs both "value" and "quote" keys', () => {
    for (const key of Object.keys(FIELDS)) {
      const f = (FIELDS as any)[key];
      expect(() => parse({ [key]: noKey(f, 'quote') }), `${key} without quote`).toThrow(/both/);
      expect(() => parse({ [key]: noKey(f, 'value') }), `${key} without value`).toThrow(/both/);
      expect(() => parse({ [key]: {} }), `${key} empty object`).toThrow();
      expect(() => parse({ [key]: null }), `${key} bare null`).toThrow();
      expect(parse({ [key]: NONE }).fields[key as keyof typeof FIELDS]).toEqual(NONE); // both keys, both null: fine
    }
  });

  test('through the app: a reply with a missing key or missing any_group is an error and nothing is saved', async () => {
    const bad = [
      reply({ title: { value: 'x' } }),
      reply({ rules: [noKey(rule({}), 'any_group')] }),
      reply({ rules: [rule({ any_group: '  ' })] }),
      reply({ rules: [rule({ id: '__proto__' })] }),
    ];
    for (const r of bad) {
      const { app, db } = makeApp(async () => r);
      expect((await post(app, TEXT)).status).toBe(502);
      expect((db.query('SELECT COUNT(*) c FROM briefs_v2').get() as any).c).toBe(0);
      expect((db.query('SELECT COUNT(*) c FROM locks').get() as any).c).toBe(0);
    }
  });

  test('stored records are still read leniently: a stored page with fields missing "quote" still opens', async () => {
    const { app, db } = makeApp(async () => reply());
    const id = (await (await post(app, TEXT)).json() as any).id;
    db.run('UPDATE briefs_v2 SET fields_json = ? WHERE id = ?', [JSON.stringify({ title: { value: 'Old title', status: 'unverified' } }), id]);
    const res = await app.fetch(new Request(`http://localhost/r/${id}`, { headers: { accept: 'text/html' } }));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Old title');
  });
});

// ---------------------------------------------------------------------------------------------
// 7. Unsafe rule ids

describe('7. rule ids', () => {
  test('"__proto__" is rejected by the parser; other odd ids are accepted', () => {
    expect(() => parse({ rules: [rule({ id: '__proto__' })] })).toThrow(/id/);
    expect(parse({ rules: [rule({ id: 'constructor' }), rule({ id: 'toString' })] }).rules.length).toBe(2);
  });

  test('the result function copes with ids like "__proto__" and "constructor" even if one is stored: each can be answered', () => {
    const rules = ['__proto__', 'constructor', 'hasOwnProperty'].map((id) => ({ id, mandatory: true, ambiguous: false, passing_answer: 'yes', any_group: null, status: 'verified' }));
    const none = evaluate(rules, new Map());
    expect(none.overall).toBe('need_to_confirm');
    for (const id of ['__proto__', 'constructor', 'hasOwnProperty']) expect(none.rules[id].reasons).toEqual(['unanswered']);
    const all = evaluate(rules, new Map(rules.map((r) => [r.id, 'yes'])));
    expect(all.overall).toBe('meets');
    for (const id of ['__proto__', 'constructor', 'hasOwnProperty']) expect(all.rules[id].state).toBe('PASS');
    // A plain-object answers argument still works, and only its own keys count.
    expect(evaluate(rules.slice(1), { constructor: 'yes', hasOwnProperty: 'yes' }).overall).toBe('meets');
    expect(evaluate(rules.slice(1, 2), {}).rules.constructor.reasons).toEqual(['unanswered']); // not Object.prototype.constructor
  });
});

// ---------------------------------------------------------------------------------------------
// 5 + 7 + "Start over". The real public/check.js, run against the markup the app really serves.

describe('5. the page script, run for real', () => {
  let n = 0;
  const realFetch = globalThis.fetch;
  afterEach(() => {
    delete (globalThis as any).document;
    delete (globalThis as any).window;
    globalThis.fetch = realFetch;
  });

  /** Serve a brief through the app, build the page from its HTML and load a fresh copy of check.js into it. */
  async function openPage(opts: { patchRow?: (analysis: string) => string; rules?: unknown[] } = {}) {
    const { app, db } = makeApp(async () => reply(opts.rules ? { rules: opts.rules } : {}));
    const id = (await (await post(app, TEXT)).json() as any).id;
    if (opts.patchRow) {
      const row = db.query('SELECT analysis_json FROM briefs_v2 WHERE id = ?').get(id) as any;
      db.run('UPDATE briefs_v2 SET analysis_json = ? WHERE id = ?', [opts.patchRow(row.analysis_json), id]);
    }
    const page = buildPage(await getHtml(app, id));
    const fetches: unknown[] = [];
    // The script looks up `document` again whenever the person clicks, so these stay in place until the test ends.
    (globalThis as any).document = page.document;
    (globalThis as any).window = page.window;
    globalThis.fetch = ((...args: unknown[]) => { fetches.push(args); return Promise.reject(new Error('no network in this test')); }) as any;
    await import(`${join(PUBLIC, 'check.js')}?run=${++n}`);
    return { page, fetches, result: () => page.byId('result').textContent };
  }

  test('the three questions get Yes / No / Not sure buttons with autocomplete off, and the panel starts closed', async () => {
    const { page } = await openPage();
    expect(page.questions.length).toBe(3);
    for (const li of page.questions) {
      const radios = page.radios(li);
      expect(radios.map((r) => r.value)).toEqual(['yes', 'no', 'unsure']);
      expect(radios.every((r) => r.autocomplete === 'off' && r.type === 'radio' && !r.checked)).toBe(true);
    }
    expect(page.byId('check-panel').hidden).toBe(true);
  });

  test('result wording shows the question beside the answer, for both a "yes" and a "no" requirement', async () => {
    const { page, result } = await openPage();
    const [student, , employed] = page.questions;
    page.answer(student, 'yes');
    page.answer(employed, 'no'); // not employed: this MEETS a requirement whose passing answer is "no"
    page.click('see-result');
    expect(result()).toContain('You meet the stated requirements');
    expect(result()).toContain('Are you a current student? — Your answer: Yes');
    expect(result()).toContain('Are you employed full time? — Your answer: No');
    expect(result()).toContain('Not employed full time'); // the requirement is still shown
    expect(result()).toContain('Quote found'); // and so is the evidence
    expect(result()).toContain('Applicants must not be employed full time.');

    page.answer(employed, 'yes'); // employed: fails
    expect(result()).toBe(''); // changing an answer clears the old result
    page.click('see-result');
    expect(result()).toContain('Not eligible');
    expect(result()).toContain('Are you employed full time? — Your answer: Yes');
    expect(result()).not.toContain('Are you employed full time? — Your answer: No');
    expect(result()).not.toContain('You meet the stated requirements');
  });

  test('Start over empties the answers in memory, not just the buttons', async () => {
    const { page, result } = await openPage();
    const [student, , employed] = page.questions;
    page.answer(student, 'yes');
    page.answer(employed, 'no');
    page.click('see-result');
    expect(result()).toContain('You meet the stated requirements');

    page.click('start-over');
    expect(result()).toBe('');
    expect(page.questions.every((li) => page.radios(li).every((r) => !r.checked))).toBe(true);
    page.click('see-result'); // nothing answered any more
    expect(result()).toContain('Need to confirm');
    expect(result()).toContain("You haven't answered this question.");
    expect(result()).not.toContain('You meet the stated requirements');
  });

  test('coming back from the page cache clears answers; an ordinary pageshow does not', async () => {
    const { page, result } = await openPage();
    const [student, , employed] = page.questions;
    page.answer(student, 'yes');
    page.answer(employed, 'no');
    page.window.dispatch('pageshow', { persisted: false });
    page.click('see-result');
    expect(result()).toContain('You meet the stated requirements');

    page.window.dispatch('pageshow', { persisted: true });
    expect(result()).toBe('');
    expect(page.questions.every((li) => page.radios(li).every((r) => !r.checked))).toBe(true);
    page.click('see-result');
    expect(result()).toContain('Need to confirm');
  });

  test('"Not sure" and unanswered questions give Need to confirm with reasons', async () => {
    const { page, result } = await openPage();
    const [student, , employed] = page.questions;
    page.answer(student, 'unsure');
    page.answer(employed, 'no');
    page.click('see-result');
    expect(result()).toContain('Need to confirm');
    expect(result()).toContain('You answered "Not sure".');
  });

  test('answering makes no network request and touches no cookie', async () => {
    const { page, fetches, result } = await openPage();
    // The listeners were attached during load, so run the flow with fetch trapped again.
    let calls = 0;
    globalThis.fetch = (() => { calls++; return Promise.reject(new Error('no network in this test')); }) as any;
    try {
      page.answer(page.questions[0], 'yes');
      page.click('see-result');
      page.click('start-over');
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(result()).toBe('');
    expect(calls).toBe(0);
    expect(fetches.length).toBe(0);
    expect(page.touched).toEqual([]);
  });

  test('a stored rule whose id is "__proto__" can still be answered on the page (older data, defensive)', async () => {
    const { page, result } = await openPage({
      rules: [rule({ id: 'r1', any_group: null })],
      patchRow: (json) => json.replace('"id":"r1"', '"id":"__proto__"'),
    });
    expect(page.questions[0].dataset.id).toBe('__proto__');
    page.click('see-result');
    expect(result()).toContain("You haven't answered this question.");
    page.answer(page.questions[0], 'yes');
    page.click('see-result');
    expect(result()).toContain('You meet the stated requirements');
  });
});

// ---------------------------------------------------------------------------------------------
// A cut-off AI reply, run through the real ai.ts and the real app flow

describe('a cut-off AI reply', () => {
  const cutOff = () => ({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'x',
    content: [{ type: 'text', text: '{"title": {"value": "Campus Builders Fello' }],
    stop_reason: 'max_tokens', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 8192 },
  });
  const finished = () => ({ ...cutOff(), content: [{ type: 'text', text: reply() }], stop_reason: 'end_turn' });

  test('ai.ts asks for 8192 tokens and throws when the reply stopped at the limit', async () => {
    const { complete } = await import('../ai');
    brokerRequests.length = 0;
    brokerReply = cutOff;
    await expect(complete('system', [{ role: 'user', content: 'hi' }])).rejects.toThrow(/cut off/);
    expect(brokerRequests.length).toBe(1); // no silent retry
    expect(brokerRequests[0].max_tokens).toBe(8192);

    brokerReply = finished;
    expect(await complete('system', [{ role: 'user', content: 'hi' }])).toBe(reply());
  });

  test('through the app: a cut-off reply is a 502, saves no brief, frees the lock, counts the attempt and is not retried', async () => {
    const { complete } = await import('../ai');
    brokerRequests.length = 0;
    brokerReply = cutOff;
    const { app, db } = makeApp(complete);
    const res = await post(app, TEXT);
    expect(res.status).toBe(502);
    expect(brokerRequests.length).toBe(1);
    expect((db.query('SELECT COUNT(*) c FROM briefs_v2').get() as any).c).toBe(0);
    expect((db.query('SELECT COUNT(*) c FROM locks').get() as any).c).toBe(0);
    expect(app.usedToday()).toBe(1);

    brokerReply = finished; // the same announcement can then be tried again and saved
    expect((await post(app, TEXT)).status).toBe(201);
    expect((db.query('SELECT COUNT(*) c FROM briefs_v2').get() as any).c).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------

describe('isolation', () => {
  test('the production database was not touched by these tests', () => {
    const after = existsSync(PROD_DB) ? { size: statSync(PROD_DB).size, mtime: statSync(PROD_DB).mtimeMs } : null;
    expect(after).toEqual(prodBefore);
    expect(process.env.DATABASE_URL).not.toBe(PROD_DB);
    expect(process.env.SANTAI_AI_BASE_URL).toStartWith('http://127.0.0.1:'); // the AI client points at the local stand-in
  });
});
