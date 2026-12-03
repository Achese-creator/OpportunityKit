// Tests for prompt 3 (checklist, timeline, calendar, sharing and polish). Same rules as the other test files:
// STUBBED AI only, a separate temporary database for every app, no real model call, no use of the production allowance.
//
// What "ran the code" means here: the real browser scripts in public/ are executed by Bun against the real HTML the
// app serves, using the small stand-in page in tests/fake-dom.ts. That is not a real browser. It cannot show layout,
// form restore, the page cache, the system share sheet or how a phone imports an .ics file.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app';
import { addDays, dayNumber, findZone, formatDate, readDate, todayParts } from '../public/dates.js';
import { buildIcs, escapeText, foldLine } from '../public/calendar.js';
import { assessDeadline, buildTimeline, mountTimeline } from '../public/timeline.js';
import { mountChecklist, readTicks, storageKey } from '../public/checklist.js';
import { mountShare } from '../public/share.js';
import { whatsappHref, whatsappMessage } from '../public/share.js';
import { loadPage } from './fake-dom';

const ROOT = join(import.meta.dir, '..');
const PUBLIC = join(ROOT, 'public');
const PROD_DB = join(ROOT, 'data', 'app.db');
const prodBefore = existsSync(PROD_DB) ? { size: statSync(PROD_DB).size, mtime: statSync(PROD_DB).mtimeMs } : null;

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'opportunitykit-polish-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// ---- Fixtures: the fictional example announcement from the home page, and a matching stubbed reply

const EXAMPLE = `Lantern Hackathon (fictional)
Open to current university students or people who graduated in 2026.
Applicants must be at least 18. Design experience is preferred but not required.
Submit a CV and a project idea.
There is a $10 application fee. Submit by 12 December 2026.
Apply at https://example.org/lantern`;

const f = (value: string | null, quote: string | null) => ({ value, quote });
const BASE_FIELDS = {
  title: f('Lantern Hackathon (fictional)', 'Lantern Hackathon (fictional)'),
  organisation: f(null, null),
  type: f('hackathon', 'Hackathon'),
  deadline: f('12 December 2026', 'Submit by 12 December 2026.'),
  application_link: f('https://example.org/lantern', 'Apply at https://example.org/lantern'),
};
const rule = (o: Record<string, unknown>) => ({ id: 'r1', requirement: 'University student', quote: 'Open to current university students or people who graduated in 2026.', mandatory: true, ambiguous: false, question: 'Are you a current university student?', passing_answer: 'yes', any_group: 'status', ...o });
const BASE_ANALYSIS = {
  rules: [
    rule({}),
    rule({ id: 'r2', requirement: 'Graduated in 2026', question: 'Did you graduate in 2026?' }),
    rule({ id: 'r3', requirement: 'At least 18', quote: 'Applicants must be at least 18.', question: 'Are you at least 18 years old?', any_group: null }),
    rule({ id: 'r4', requirement: 'Design experience', quote: 'Design experience is preferred but not required.', question: 'Do you have design experience?', mandatory: false, any_group: null }),
  ],
  documents: [
    { name: 'CV', quote: 'Submit a CV and a project idea.' },
    { name: 'Project idea', quote: 'Submit a CV and a project idea.' },
    { name: 'Passport photo', quote: 'a photo that is not in the text' }, // an unverified one
  ],
  fees: f('$10 application fee', 'There is a $10 application fee.'),
  unstated: { age: false, location_nationality: true, education: false, experience: false },
};

type Over = { fields?: Record<string, unknown>; analysis?: Record<string, unknown> };
const replyJson = (o: Over = {}) => JSON.stringify({ ...BASE_FIELDS, ...BASE_ANALYSIS, ...(o.fields ?? {}), ...(o.analysis ?? {}) });

function makeApp(over: Over = {}) {
  const db = new Database(join(tmp(), 'test.db'), { create: true });
  const calls: unknown[] = [];
  const app = createApp({ db, complete: async (...args: unknown[]) => { calls.push(args); return replyJson(over); }, dailyLimit: 20, publicDir: PUBLIC });
  return { app, db, calls };
}
type App = ReturnType<typeof makeApp>['app'];
const get = (app: App, path: string, accept = 'text/html') => app.fetch(new Request(`http://localhost${path}`, { headers: { accept } }));
const post = (app: App, text: string) => app.fetch(new Request('http://localhost/api/briefs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }));

/** Create a brief from the text through the app (stubbed AI) and return the served HTML. */
async function brief(over: Over = {}, text = EXAMPLE) {
  const env = makeApp(over);
  const created = await (await post(env.app, text)).json() as any;
  const html = await (await get(env.app, `/r/${created.id}`)).text();
  return { ...env, id: created.id as string, html };
}

/** The announcement with its deadline sentence swapped, and a stubbed reply whose deadline quote is that sentence. */
async function briefWithDeadline(value: string | null, sentence: string, extra: Over = {}) {
  const text = EXAMPLE.replace('Submit by 12 December 2026.', sentence);
  const quote = sentence;
  return brief({ ...extra, fields: { deadline: value === null ? f(null, null) : f(value, quote), ...(extra.fields ?? {}) } }, text);
}

// Each call loads a fresh copy of a page script, so it runs against the page the test just built. The query string
// is unique per call (and to this file), so the module cache never hands back an earlier copy.
let loads = 0;
const loadScript = (name: string) => import(`${join(PUBLIC, name)}?polish=${++loads}`);

const local = (y: number, m: number, d: number, h = 9) => new Date(y, m - 1, d, h, 0, 0); // a local-time instant

// =============================================================================================
// 3. Date rules

describe('timeline: reading the deadline date (the real browser code)', () => {
  test('accepted forms each give one exact day', () => {
    for (const text of ['12 December 2026', '12th December 2026', '12 Dec 2026', 'December 12, 2026', 'December 12th, 2026', '2026-12-12', 'Submit by 12 December 2026 at 11:59 PM']) {
      expect(readDate(text), text).toEqual({ ok: true, date: { y: 2026, m: 12, d: 12 } });
    }
    expect(readDate('1st March 2027')).toEqual({ ok: true, date: { y: 2027, m: 3, d: 1 } });
    expect(readDate('29 February 2028').ok).toBe(true); // a real leap day
  });

  test('numeric forms are refused, because 01/02/2026 and 02-03-2026 read two ways', () => {
    for (const text of ['01/02/2026', '02-03-2026', '12.12.2026', '2026/12/12', '12/12/26']) {
      const r = readDate(text);
      expect(r.ok, text).toBe(false);
      expect((r as any).why).toContain('numeric');
    }
  });

  test('dates that do not exist, and years that are not four digits, are refused', () => {
    for (const text of ['31 February 2026', '29 February 2027', '31 April 2026', '2026-13-01', '2026-02-30', '0012-12-12']) {
      expect(readDate(text).ok, text).toBe(false);
    }
    expect((readDate('29 February 2027') as any).why).toContain('does not exist');
  });

  test('a missing year, vague wording, ranges and several dates give no date, with a reason', () => {
    expect((readDate('12 December') as any).why).toContain('no year');
    expect((readDate('December 12') as any).why).toContain('no year');
    for (const text of ['end of December 2026', 'around 12 December 2026', 'approximately 12 December 2026', 'early December 2026', 'TBC']) {
      expect(readDate(text).ok, text).toBe(false);
    }
    for (const text of ['12-15 December 2026', '12 to 15 December 2026', 'December 12-15, 2026', '12 December - 15 January 2027']) {
      expect((readDate(text) as any).why, text).toContain('range');
    }
    for (const text of ['12 December 2026 to 15 December 2026', 'Opens 1 November 2026 and closes 12 December 2026', '12 December 2026 (or 2026-12-13)']) {
      expect((readDate(text) as any).why, text).toContain('more than one date');
    }
    expect(readDate('December 2026').ok).toBe(false); // no day
    expect(readDate('').ok).toBe(false);
  });

  test('assessDeadline needs a verified quote and the same single date in the value and in the quote', () => {
    const good = { value: '12 December 2026', quote: 'Submit by 12 December 2026.', status: 'verified' };
    expect(assessDeadline(good)).toEqual({ ok: true, date: { y: 2026, m: 12, d: 12 }, zone: null });

    const no = (over: Record<string, unknown>) => assessDeadline({ ...good, ...over } as any) as { ok: false; reason: string };
    expect(no({ status: 'unverified' }).ok).toBe(false);
    expect(no({ status: 'unverified' }).reason).toContain('not found');
    expect(no({ status: 'not_stated', value: null, quote: null }).reason).toContain('No deadline');
    expect(no({ quote: 'Submit by 13 December 2026.' }).reason).toContain('different dates'); // value and quote disagree
    expect(no({ quote: 'Opens 1 November 2026, closes 12 December 2026.' }).reason).toContain('more than one date'); // the quote has two
    expect(no({ value: '12 December 2026 or 13 December 2026' }).reason).toContain('more than one date'); // the value has two
    expect(no({ value: '12 December', quote: 'Submit by 12 December 2026.' }).reason).toContain('no year');
    expect(no({ value: '12/12/2026', quote: 'Submit by 12/12/2026.' }).reason).toContain('numeric');
    expect(no({ value: '12 December 2026', quote: 'Submit by 12 December.' }).reason).toContain('no year');
    expect(no({ quote: '' }).ok).toBe(false);
    // The same date written two different accepted ways is still one date.
    expect(assessDeadline({ value: '2026-12-12', quote: 'Submit by 12th December 2026.', status: 'verified' }).ok).toBe(true);
  });

  test('time zones are noticed, never converted', () => {
    expect(findZone('11:59 PM WAT')).toBe('WAT');
    expect(findZone('23:59 UTC+1')).toBe('UTC+1');
    expect(findZone('11:59 PM Pacific Standard Time')).toBe('Pacific Standard Time');
    expect(findZone('local time')).toBeNull();
    expect(findZone('Submit by 12 December 2026')).toBeNull();
    expect(assessDeadline({ value: '12 December 2026', quote: 'Closes 12 December 2026, 11:59 PM WAT.', status: 'verified' })).toEqual({ ok: true, date: { y: 2026, m: 12, d: 12 }, zone: 'WAT' });
  });
});

describe('timeline: the suggested steps', () => {
  const deadline = { y: 2026, m: 12, d: 12 };
  const plan = (y: number, m: number, d: number) => buildTimeline(deadline, { y, m, d });
  const days = (p: ReturnType<typeof plan>) => p.steps.map((s: any) => formatDate(s.date));

  test('more than 2 days away: four steps, in order, between today and 2 days before the deadline', () => {
    const p = plan(2026, 12, 1);
    expect(p.state).toBe('upcoming');
    expect(p.daysLeft).toBe(11);
    expect(p.steps.map((s: any) => s.label)).toEqual(['Check eligibility', 'Prepare documents', 'Review', 'Submit']);
    expect(days(p)).toEqual(['1 December 2026', '4 December 2026', '7 December 2026', '10 December 2026']);
    const nums = p.steps.map((s: any) => dayNumber(s.date));
    expect(nums).toEqual([...nums].sort((a, b) => a - b));
    expect(Math.max(...nums)).toBe(dayNumber(deadline) - 2);
  });

  test('a short window lets steps share a date; month and year boundaries are crossed correctly', () => {
    expect(days(plan(2026, 12, 9))).toEqual(['9 December 2026', '9 December 2026', '10 December 2026', '10 December 2026']); // 3 days away
    expect(days(buildTimeline({ y: 2027, m: 1, d: 5 }, { y: 2026, m: 12, d: 28 }))).toEqual(['28 December 2026', '30 December 2026', '1 January 2027', '3 January 2027']);
  });

  test('0 to 2 days away: very close, all four steps today', () => {
    for (const [d, left] of [[12, 0], [11, 1], [10, 2]] as const) {
      const p = plan(2026, 12, d);
      expect(p.state).toBe('close');
      expect(p.daysLeft).toBe(left);
      expect(p.steps.length).toBe(4);
      expect(p.steps.every((s: any) => s.date.d === d)).toBe(true);
    }
  });

  test('a deadline before today has passed and has no steps', () => {
    const p = plan(2026, 12, 13);
    expect(p).toEqual({ state: 'passed', daysLeft: -1, steps: [] });
    expect(plan(2027, 1, 1).state).toBe('passed');
  });

  test('"today" is the local calendar day, whatever the time zone (checked in separate processes with different TZ)', () => {
    // 23:30 UTC on 12 December is already the 13th on the Line Islands (UTC+14) and still the 12th in Los Angeles / Samoa.
    const script = `import { todayParts } from ${JSON.stringify(join(PUBLIC, 'dates.js'))}; console.log(JSON.stringify(todayParts(new Date(Date.UTC(2026, 11, 12, 23, 30)))));`;
    const run = (tz: string) => JSON.parse(new TextDecoder().decode(Bun.spawnSync([process.execPath, '-e', script], { env: { ...process.env, TZ: tz } }).stdout));
    expect(run('Pacific/Kiritimati')).toEqual({ y: 2026, m: 12, d: 13 });
    expect(run('America/Los_Angeles')).toEqual({ y: 2026, m: 12, d: 12 });
    expect(run('Pacific/Pago_Pago')).toEqual({ y: 2026, m: 12, d: 12 });
    expect(run('UTC')).toEqual({ y: 2026, m: 12, d: 12 });
    // And in this process: local components in, the same components out.
    expect(todayParts(new Date(2026, 11, 12, 23, 59))).toEqual({ y: 2026, m: 12, d: 12 });
    expect(todayParts(new Date(2026, 0, 1, 0, 1))).toEqual({ y: 2026, m: 1, d: 1 });
  });

  test('adding days crosses month, year and leap-day boundaries', () => {
    expect(addDays({ y: 2026, m: 12, d: 31 }, 1)).toEqual({ y: 2027, m: 1, d: 1 });
    expect(addDays({ y: 2027, m: 2, d: 28 }, 1)).toEqual({ y: 2027, m: 3, d: 1 });
    expect(addDays({ y: 2028, m: 2, d: 28 }, 1)).toEqual({ y: 2028, m: 2, d: 29 });
  });
});

// ---------------------------------------------------------------------------------------------
// The timeline section on the served page

describe('timeline section on the brief page (mounted from the real served HTML)', () => {
  const body = (page: ReturnType<typeof loadPage>) => page.byId('timeline-body').textContent;
  const addButton = (page: ReturnType<typeof loadPage>) => page.byId('timeline-body').querySelectorAll('button').find((b) => b.textContent === 'Add to calendar');

  test('an exact, verified deadline shows four Suggested steps, the time-zone line and the calendar button', async () => {
    const { html } = await brief();
    const page = loadPage(html);
    expect(body(page)).toContain('needs JavaScript'); // before the script runs
    mountTimeline(page.document, page.window, local(2026, 12, 1));
    const text = body(page);
    expect(text).toContain('11 days until the deadline (12 December 2026).');
    expect((text.match(/Suggested/g) ?? []).length).toBe(4);
    for (const step of ['Check eligibility', 'Prepare documents', 'Review', 'Submit']) expect(text).toContain(step);
    expect(text).toContain('1 December 2026');
    expect(text).toContain('10 December 2026');
    expect(text).toContain('No time zone stated. Submit early and check the original.');
    expect(addButton(page)).toBeDefined();
  });

  test('a stated time zone replaces the "no time zone" line and nothing is converted', async () => {
    const { html } = await briefWithDeadline('12 December 2026', 'Submit by 12 December 2026, 11:59 PM WAT.');
    const page = loadPage(html);
    mountTimeline(page.document, page.window, local(2026, 12, 1));
    expect(body(page)).not.toContain('No time zone stated');
    expect(body(page)).toContain('time zone (WAT)');
    expect(body(page)).toContain('Times are not converted');
  });

  test('today, tomorrow and two days before: "very close" with all four steps today, and the calendar button', async () => {
    const { html } = await brief();
    for (const [d, line] of [[12, 'The deadline is today.'], [11, '1 day until'], [10, '2 days until']] as const) {
      const page = loadPage(html);
      mountTimeline(page.document, page.window, local(2026, 12, d));
      expect(body(page)).toContain('This deadline is very close.');
      expect(body(page)).toContain(line);
      expect(body(page)).toContain('All four steps are suggested for today.');
      expect((body(page).match(new RegExp(formatDate({ y: 2026, m: 12, d }), 'g')) ?? []).length).toBe(4);
      expect(addButton(page)).toBeDefined();
    }
  });

  test('a deadline that has passed says so, shows no steps and no calendar button', async () => {
    const { html } = await brief();
    const page = loadPage(html);
    mountTimeline(page.document, page.window, local(2026, 12, 13));
    expect(body(page)).toContain('appears to have passed');
    expect(body(page)).not.toContain('Suggested');
    expect(page.byId('timeline-body').querySelectorAll('button').length).toBe(0);
    expect(page.byId('timeline-body').querySelectorAll('ol').length).toBe(0);
  });

  const noTimeline: [string, string | null, string, string][] = [
    ['a missing year', '12 December', 'Submit by 12 December.', 'no year'],
    ['an ambiguous numeric date', '01/02/2026', 'Submit by 01/02/2026.', 'numeric'],
    ['a range', '12-15 December 2026', 'Submit between 12-15 December 2026.', 'range'],
    ['several dates in the quote', '12 December 2026', 'Opens 1 November 2026, submit by 12 December 2026.', 'more than one date'],
    ['vague wording', 'end of December 2026', 'Submit by the end of December 2026.', 'approximate'],
    ['a date that does not exist', '31 February 2026', 'Submit by 31 February 2026.', 'does not exist'],
    ['no deadline at all', null, 'Submit soon.', 'No deadline'],
  ];
  for (const [name, value, sentence, why] of noTimeline) {
    test(`${name}: no timeline, no calendar button, and the page says why`, async () => {
      const { html } = await briefWithDeadline(value, sentence);
      const page = loadPage(html);
      mountTimeline(page.document, page.window, local(2026, 12, 1));
      expect(body(page)).toContain('No timeline:');
      expect(body(page)).toContain(why);
      expect(body(page)).not.toContain('Suggested');
      expect(addButton(page)).toBeUndefined();
    });
  }

  test('a deadline and quote that disagree, or a quote that was not found, give no timeline', async () => {
    const mismatch = await brief({ fields: { deadline: f('13 December 2026', 'Submit by 12 December 2026.') } });
    const page1 = loadPage(mismatch.html);
    mountTimeline(page1.document, page1.window, local(2026, 12, 1));
    expect(body(page1)).toContain('different dates');
    expect(addButton(page1)).toBeUndefined();

    // The quote is not in the announcement, so the server marks the deadline Unverified and no timeline is built.
    const unverified = await brief({ fields: { deadline: f('12 December 2026', 'Entries close on 12 December 2026.') } });
    expect(unverified.html).toContain('data-deadline-status="unverified"');
    const page2 = loadPage(unverified.html);
    mountTimeline(page2.document, page2.window, local(2026, 12, 1));
    expect(body(page2)).toContain('not found in the announcement');
    expect(body(page2)).not.toContain('Suggested');
    expect(addButton(page2)).toBeUndefined();
  });

  test('hostile text in the title is only ever shown as text', async () => {
    const title = '<img src=x onerror=alert(1)>';
    const { html } = await brief({ fields: { title: f(title, 'Lantern Hackathon (fictional)') } });
    const page = loadPage(html);
    mountTimeline(page.document, page.window, local(2026, 12, 1));
    expect(page.$$('img').length).toBe(0);
    expect(page.byId('timeline').dataset.title).toBe(title);
  });
});

// =============================================================================================
// 4. Calendar

/** A strict reader for the one file shape we make. Fails the test if the file is not well formed. */
function readIcs(text: string) {
  expect(text.endsWith('\r\n')).toBe(true);
  expect(text.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/); // CRLF everywhere, never a bare CR or LF
  for (const physical of text.split('\r\n')) expect(Buffer.byteLength(physical), physical).toBeLessThanOrEqual(75);
  const logical = text.replace(/\r\n[ \t]/g, '').split('\r\n').filter((l) => l !== '');
  const props = logical.map((line) => {
    const m = line.match(/^([A-Z][A-Z-]*)((?:;[A-Z-]+=[A-Za-z0-9-]+)*):(.*)$/);
    expect(m, line).not.toBeNull();
    return { name: m![1], params: m![2], value: m![3] };
  });
  return { logical, props, value: (name: string) => props.find((p) => p.name === name)?.value };
}
const unescapeText = (s: string) => s.replace(/\\n/g, '\n').replace(/\\([\\;,])/g, '$1');

describe('calendar file (.ics)', () => {
  const date = { y: 2026, m: 12, d: 12 };
  const now = new Date(Date.UTC(2026, 11, 1, 11, 16, 5));
  const url = 'https://opps.example/r/abc-123';

  test('has the fixed structure: one all-day event with the required properties', () => {
    const ics = buildIcs({ title: 'Lantern Hackathon (fictional)', date, url, briefId: 'abc-123', now });
    const r = readIcs(ics);
    expect(r.props.map((p) => p.name)).toEqual(['BEGIN', 'VERSION', 'PRODID', 'CALSCALE', 'BEGIN', 'UID', 'DTSTAMP', 'DTSTART', 'DTEND', 'SUMMARY', 'DESCRIPTION', 'URL', 'END', 'END']);
    expect(r.logical[0]).toBe('BEGIN:VCALENDAR');
    expect(r.logical.at(-1)).toBe('END:VCALENDAR');
    expect(r.value('VERSION')).toBe('2.0');
    expect(r.value('PRODID')).toBeTruthy();
    expect(r.value('UID')).toBe('abc-123-20261212@opportunitykit');
    expect(r.value('DTSTAMP')).toBe('20261201T111605Z');
    expect(r.logical).toContain('DTSTART;VALUE=DATE:20261212');
    expect(r.logical).toContain('DTEND;VALUE=DATE:20261213'); // exclusive: the next day
    expect(unescapeText(r.value('SUMMARY')!)).toBe('Deadline: Lantern Hackathon (fictional)');
    expect(r.value('URL')).toBe(url);
    expect(unescapeText(r.value('DESCRIPTION')!)).toBe(url);
  });

  test('the exclusive end date rolls over months, years and leap days', () => {
    const end = (d: { y: number; m: number; d: number }) => buildIcs({ title: 't', date: d, url, now }).match(/DTEND;VALUE=DATE:(\d+)/)![1];
    expect(end({ y: 2026, m: 12, d: 31 })).toBe('20270101');
    expect(end({ y: 2027, m: 2, d: 28 })).toBe('20270301');
    expect(end({ y: 2028, m: 2, d: 28 })).toBe('20280229');
  });

  test('backslash, semicolon, comma and newlines are escaped; other control characters are removed', () => {
    expect(escapeText('a\\b;c,d')).toBe('a\\\\b\\;c\\,d');
    expect(escapeText('one\r\ntwo\nthree\rfour')).toBe('one\\ntwo\\nthree\\nfour');
    expect(escapeText('x\u0000y\u0007z\u001Bw\u007Fv\ttab')).toBe('xyzwvtab');
    expect(escapeText('a\u0085b\u2028c\u2029d')).toBe('a\\nb\\nc\\nd'); // other line breaks count as newlines
  });

  test('a hostile title cannot add properties, parameters or lines', () => {
    const evil = 'Evil\r\nATTENDEE:mailto:x@y.z;ROLE=CHAIR\nBEGIN:VALARM\u0000\u0007; \\ , end';
    const r = readIcs(buildIcs({ title: evil, date, url, briefId: 'abc', now }));
    expect(r.props.map((p) => p.name)).toEqual(['BEGIN', 'VERSION', 'PRODID', 'CALSCALE', 'BEGIN', 'UID', 'DTSTAMP', 'DTSTART', 'DTEND', 'SUMMARY', 'DESCRIPTION', 'URL', 'END', 'END']);
    expect(r.logical.some((l) => l.startsWith('ATTENDEE') || l.startsWith('BEGIN:VALARM'))).toBe(false);
    const summary = r.value('SUMMARY')!;
    expect(summary).not.toMatch(/[\u0000-\u001F]/);
    expect(unescapeText(summary)).toBe('Deadline: Evil ATTENDEE:mailto:x@y.z;ROLE=CHAIR BEGIN:VALARM; \\ , end');
    expect(r.props.find((p) => p.name === 'SUMMARY')!.params).toBe(''); // the text is a value, never a parameter
  });

  test('long lines are folded at 75 octets without splitting a character, and unfold back to the original', () => {
    const title = 'Résumé 🎓 '.repeat(30);
    const ics = buildIcs({ title, date, url, now });
    const r = readIcs(ics); // readIcs checks every physical line is at most 75 octets
    expect(ics).toContain('\r\n '); // something was folded
    expect(unescapeText(r.value('SUMMARY')!)).toBe(`Deadline: ${title.trim()}`);
    expect(foldLine('x'.repeat(200)).split('\r\n').every((l) => l.length <= 75)).toBe(true);
    expect(foldLine('short')).toBe('short');
  });

  test('an unusable URL is left out rather than written; an empty title gets a plain fallback', () => {
    const r = readIcs(buildIcs({ title: '   ', date, url: 'javascript:alert(1)', now }));
    expect(r.props.some((p) => p.name === 'URL' || p.name === 'DESCRIPTION')).toBe(false);
    expect(unescapeText(r.value('SUMMARY')!)).toBe('Deadline: Opportunity brief');
    expect(readIcs(buildIcs({ title: 't', date, url: 'https://a.example/r/x y', now })).props.some((p) => p.name === 'URL')).toBe(false);
  });

  test('clicking "Add to calendar" on the served page produces a real .ics download with the right content', async () => {
    const { html, id } = await brief();
    const page = loadPage(html, { origin: 'https://opps.example', path: `/r/${id}` });
    mountTimeline(page.document, page.window, local(2026, 12, 1));
    const button = page.byId('timeline-body').querySelectorAll('button').find((b) => b.textContent === 'Add to calendar')!;
    await button.dispatch('click');
    expect(page.downloads.length).toBe(1);
    expect(page.downloads[0].name).toBe('deadline.ics');
    expect(page.downloads[0].type).toBe('text/calendar;charset=utf-8');
    const text = await page.downloads[0].text;

    // Save it as a real file and read it back, to be sure the bytes are what a calendar app would be given.
    const file = join(tmp(), 'deadline.ics');
    writeFileSync(file, text);
    const r = readIcs(readFileSync(file, 'utf8'));
    expect(r.logical).toContain('DTSTART;VALUE=DATE:20261212');
    expect(r.logical).toContain('DTEND;VALUE=DATE:20261213');
    expect(unescapeText(r.value('SUMMARY')!)).toBe('Deadline: Lantern Hackathon (fictional)');
    expect(r.value('URL')).toBe(`https://opps.example/r/${id}`);
    expect(r.value('UID')).toBe(`${id}-20261212@opportunitykit`);
    expect(page.byId('timeline-status').textContent).toContain('Calendar file created');
    // The file holds the title and the link, and nothing else from the announcement.
    for (const leaked of ['$10', 'CV', 'example.org/lantern', 'university']) expect(text).not.toContain(leaked);
  });

  test('a title with special characters comes through the page and the file correctly escaped', async () => {
    const title = 'Fund; "Future", 2027 \\ Edition';
    const { html, id } = await brief({ fields: { title: f(title, 'Lantern Hackathon (fictional)') } });
    const page = loadPage(html, { path: `/r/${id}` });
    mountTimeline(page.document, page.window, local(2026, 12, 1));
    await page.byId('timeline-body').querySelectorAll('button')[0].dispatch('click');
    const r = readIcs(await page.downloads[0].text);
    expect(r.value('SUMMARY')).toBe('Deadline: Fund\\; "Future"\\, 2027 \\\\ Edition');
    expect(unescapeText(r.value('SUMMARY')!)).toBe(`Deadline: ${title}`);
  });

  test('if the browser cannot make the file, the page says so and nothing breaks', async () => {
    const { html } = await brief();
    const page = loadPage(html);
    page.window.URL.createObjectURL = () => { throw new Error('not allowed'); };
    mountTimeline(page.document, page.window, local(2026, 12, 1));
    await page.byId('timeline-body').querySelectorAll('button')[0].dispatch('click');
    expect(page.downloads.length).toBe(0);
    expect(page.byId('timeline-status').textContent).toContain("Couldn't create the calendar file");
  });
});

// =============================================================================================
// 5. Sharing and previews

describe('WhatsApp message and share buttons', () => {
  const url = 'https://opps.example/r/abc-123';

  test('message: title, deadline as stated, "(unverified)" only when its quote is unverified, then the link', () => {
    expect(whatsappMessage('Lantern Hackathon', '12 December 2026', url, 'verified')).toBe(`Lantern Hackathon\nDeadline: 12 December 2026\nCheck if you can apply: ${url}`);
    expect(whatsappMessage('Lantern Hackathon', '12 December 2026', url, 'unverified')).toBe(`Lantern Hackathon\nDeadline: 12 December 2026 (unverified)\nCheck if you can apply: ${url}`);
    expect(whatsappMessage('Lantern Hackathon', null, url, 'not_stated')).toBe(`Lantern Hackathon\nDeadline: Not stated\nCheck if you can apply: ${url}`);
    expect(whatsappMessage('', '', url, 'unverified')).toBe(`Opportunity brief\nDeadline: Not stated\nCheck if you can apply: ${url}`);
    expect(decodeURIComponent(whatsappHref('A & B', '1 May 2027', url, 'unverified').slice('https://wa.me/?text='.length))).toBe(`A & B\nDeadline: 1 May 2027 (unverified)\nCheck if you can apply: ${url}`);
  });

  test('on the served page the buttons appear, WhatsApp carries the right message and Copy link confirms', async () => {
    const { html, id } = await brief();
    const page = loadPage(html, { path: `/r/${id}` });
    expect(page.$('.share').hidden).toBe(true); // hidden until the script has wired the buttons
    mountShare(page.document, page.window);
    expect(page.$('.share').hidden).toBe(false);
    const href = page.byId('whatsapp').href;
    expect(decodeURIComponent(href.slice('https://wa.me/?text='.length))).toBe(`Lantern Hackathon (fictional)\nDeadline: 12 December 2026\nCheck if you can apply: https://opps.example/r/${id}`);
    await page.byId('copy').dispatch('click');
    expect(page.copied).toEqual([`https://opps.example/r/${id}`]);
    expect(page.byId('copy-status').textContent).toBe('Link copied.');
  });

  test('an unverified deadline is marked "(unverified)" in the WhatsApp message built from the page', async () => {
    const { html } = await brief({ fields: { deadline: f('12 December 2026', 'Entries close on 12 December 2026.') } });
    const page = loadPage(html);
    mountShare(page.document, page.window);
    expect(decodeURIComponent(page.byId('whatsapp').href)).toContain('Deadline: 12 December 2026 (unverified)');
  });

  test('copy falls back when the clipboard is missing, and says so when nothing works', async () => {
    const { html } = await brief();
    const fallback = loadPage(html, { clipboard: false });
    mountShare(fallback.document, fallback.window);
    await fallback.byId('copy').dispatch('click');
    expect(fallback.byId('copy-status').textContent).toBe('Link copied.');

    const broken = loadPage(html, { clipboard: false });
    (broken.document as any).execCommand = () => false;
    mountShare(broken.document, broken.window);
    await broken.byId('copy').dispatch('click');
    expect(broken.byId('copy-status').textContent).toContain('Could not copy');
  });
});

describe('link previews are in the first HTML, with no JavaScript', () => {
  const metaOf = (html: string, attr: string, name: string) => {
    const head = loadPage(html).root;
    return head.querySelectorAll('meta').find((m) => m.attrs[attr] === name)?.attrs.content;
  };
  const rawTitle = (html: string) => html.match(/<title>([\s\S]*?)<\/title>/)![1];

  test('<title>, og:title and og:description are present for each brief, with the brief\'s own details', async () => {
    const { html } = await brief();
    expect(rawTitle(html)).toBe('Lantern Hackathon (fictional) · OpportunityKit');
    expect(metaOf(html, 'property', 'og:title')).toBe('Lantern Hackathon (fictional) · OpportunityKit');
    expect(metaOf(html, 'property', 'og:description')).toContain('Deadline: 12 December 2026.');
    expect(metaOf(html, 'name', 'description')).toContain('Check if you can apply.');
    // Two different briefs, two different previews.
    const other = await brief({ fields: { title: f('Another Prize', 'Lantern Hackathon (fictional)') } });
    expect(rawTitle(other.html)).toBe('Another Prize · OpportunityKit');
  });

  test('an unverified deadline is marked in the preview text; a missing one says Not stated', async () => {
    const unverified = await brief({ fields: { deadline: f('12 December 2026', 'Entries close on 12 December 2026.') } });
    expect(metaOf(unverified.html, 'property', 'og:description')).toContain('Deadline: 12 December 2026 (unverified).');
    const none = await brief({ fields: { deadline: f(null, null) } });
    expect(metaOf(none.html, 'property', 'og:description')).toContain('Deadline: Not stated.');
  });

  test('quotes, angle brackets and ampersands in a title are escaped in the title and in both attributes', async () => {
    const title = `"><script>alert(1)</script> Tom & Jerry's <b>cup</b>`;
    const { html } = await brief({ fields: { title: f(title, 'Lantern Hackathon (fictional)') } });
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<b>cup');
    expect(html).not.toMatch(/content="[^"]*"><script/);
    expect(rawTitle(html)).toBe('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt; Tom &amp; Jerry&#39;s &lt;b&gt;cup&lt;/b&gt; · OpportunityKit');
    // Read back through an HTML parser: the attribute value is exactly the title, so nothing broke out of it.
    expect(metaOf(html, 'property', 'og:title')).toBe(`${title} · OpportunityKit`);
    expect(metaOf(html, 'property', 'og:description')).not.toContain('<');
    // Only the page's own two script tags exist.
    expect((html.match(/<script/g) ?? []).length).toBe(2);
  });

  test('a very long title is shortened for previews without cutting a character in half', async () => {
    const title = '🎓'.repeat(400);
    const { html } = await brief({ fields: { title: f(title, 'Lantern Hackathon (fictional)') } });
    const og = metaOf(html, 'property', 'og:title')!;
    expect(Array.from(og).length).toBeLessThan(200);
    expect(og).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); // no half of a surrogate pair
  });

  test('no canonical link or og:url is written, because no public address is configured', async () => {
    const { html } = await brief();
    expect(html).not.toContain('rel="canonical"');
    expect(html).not.toContain('og:url');
  });

  test('security headers are still sent on brief pages, home and the new scripts', async () => {
    const { app, id } = await brief();
    for (const path of ['/', `/r/${id}`, '/dates.js', '/timeline.js', '/calendar.js', '/checklist.js', '/share.js', '/brief.js']) {
      const res = await get(app, path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(res.headers.get('referrer-policy'), path).toBe('no-referrer');
      expect(res.headers.get('content-security-policy'), path).toContain("script-src 'self'");
      expect(res.headers.get('content-security-policy'), path).toContain("default-src 'none'");
    }
    expect((await get(app, '/dates.js')).headers.get('content-type')).toContain('javascript');
  });
});

// =============================================================================================
// 2. Checklist

describe('document checklist', () => {
  const boxes = (page: ReturnType<typeof loadPage>) => page.$$('.doc input');
  const key = (id: string) => storageKey(id);

  test('lists the documents, with their quote and status available, and no form controls come from the server', async () => {
    const { html } = await brief();
    expect(html).toContain('Document checklist');
    expect(html).not.toMatch(/type="checkbox"|<input|checked/);
    const page = loadPage(html);
    const docs = page.$$('.doc');
    expect(docs.map((d) => d.querySelector('.doc-name')!.textContent)).toEqual(['CV', 'Project idea', 'Passport photo']);
    expect(docs.map((d) => d.dataset.index)).toEqual(['0', '1', '2']);
    expect(docs[0].querySelector('details')!.textContent).toContain('Quote found');
    expect(docs[2].textContent).toContain('Unverified'); // visible without opening anything
    expect(docs[2].querySelector('details')!.textContent).toContain('Unverified');
  });

  test('none extracted: "None found. Check the original." and no tick boxes', async () => {
    const { html } = await brief({ analysis: { documents: [] } });
    const page = loadPage(html);
    expect(page.byId('checklist').textContent).toContain('None found. Check the original.');
    mountChecklist(page.document, page.window);
    expect(boxes(page).length).toBe(0);
  });

  test('tick boxes are made in the browser, with autocomplete off, and nothing starts ticked', async () => {
    const { html, id } = await brief();
    const page = loadPage(html);
    mountChecklist(page.document, page.window);
    expect(boxes(page).length).toBe(3);
    expect(boxes(page).every((b) => b.type === 'checkbox' && b.autocomplete === 'off' && !b.checked)).toBe(true);
    expect(page.calls.every((c) => c.op === 'get' && c.key === key(id))).toBe(true); // it only looked
  });

  test('ticks are stored by brief id and position only, and come back on a later visit', async () => {
    const { html, id } = await brief();
    const first = loadPage(html);
    mountChecklist(first.document, first.window);
    boxes(first)[0].checked = true; await boxes(first)[0].dispatch('change');
    boxes(first)[2].checked = true; await boxes(first)[2].dispatch('change');
    expect([...first.data]).toEqual([[key(id), '[0,2]']]); // positions only: no names, no quotes, nothing else
    for (const name of ['CV', 'Project', 'Passport', 'Lantern']) expect(first.data.get(key(id))).not.toContain(name);

    const later = loadPage(html, { stored: Object.fromEntries(first.data) });
    mountChecklist(later.document, later.window);
    expect(boxes(later).map((b) => b.checked)).toEqual([true, false, true]);

    boxes(later)[0].checked = false; await boxes(later)[0].dispatch('change');
    boxes(later)[2].checked = false; await boxes(later)[2].dispatch('change');
    expect(later.data.size).toBe(0); // un-ticking everything leaves nothing behind
  });

  test('a different brief has its own ticks', async () => {
    const a = await brief();
    const b = await brief({}, `${EXAMPLE}\nSecond brief.`);
    expect(a.id).not.toBe(b.id);
    const pageA = loadPage(a.html);
    mountChecklist(pageA.document, pageA.window);
    boxes(pageA)[1].checked = true; await boxes(pageA)[1].dispatch('change');
    const pageB = loadPage(b.html, { stored: Object.fromEntries(pageA.data) });
    mountChecklist(pageB.document, pageB.window);
    expect(boxes(pageB).some((x) => x.checked)).toBe(false);
  });

  test('storage that throws when it is touched: the checklist still works in memory and says so', async () => {
    const { html } = await brief();
    const page = loadPage(html, { storage: 'blocked' });
    mountChecklist(page.document, page.window); // must not throw
    expect(boxes(page).length).toBe(3);
    boxes(page)[1].checked = true; await boxes(page)[1].dispatch('change');
    expect(boxes(page)[1].checked).toBe(true); // still ticked on this page
    expect(page.byId('checklist-status').textContent).toContain("can't be saved");
    expect(page.calls.length).toBe(0);
  });

  test('storage that refuses writes (full or private mode): ticking still works and the page says it is not saved', async () => {
    const { html } = await brief();
    const page = loadPage(html, { storage: 'quota' });
    mountChecklist(page.document, page.window);
    expect(page.byId('checklist-status').textContent).toBe('');
    boxes(page)[0].checked = true; await boxes(page)[0].dispatch('change');
    expect(boxes(page)[0].checked).toBe(true);
    expect(page.byId('checklist-status').textContent).toContain("can't be saved");
    // ...and a second tick still works.
    boxes(page)[2].checked = true; await boxes(page)[2].dispatch('change');
    expect(boxes(page).map((b) => b.checked)).toEqual([true, false, true]);
  });

  test('storage that is missing altogether behaves the same', async () => {
    const { html } = await brief();
    const page = loadPage(html, { storage: 'missing' });
    mountChecklist(page.document, page.window);
    boxes(page)[0].checked = true; await boxes(page)[0].dispatch('change');
    expect(boxes(page)[0].checked).toBe(true);
    expect(page.byId('checklist-status').textContent).toContain("can't be saved");
  });

  test('corrupted stored values are ignored, and valid positions in a mixed list are kept', async () => {
    const { html, id } = await brief();
    for (const bad of ['not json', '{"a":1}', '"[0]"', 'null', '42', '', '[{"x":1}]', '[-1,99,1.5,"0",null]']) {
      const page = loadPage(html, { stored: { [key(id)]: bad } });
      mountChecklist(page.document, page.window);
      expect(boxes(page).some((b) => b.checked), bad).toBe(false);
    }
    const mixed = loadPage(html, { stored: { [key(id)]: '[1,"x",99,-3,2,2]' } });
    mountChecklist(mixed.document, mixed.window);
    expect(boxes(mixed).map((b) => b.checked)).toEqual([false, true, true]);
    expect([...readTicks({ getItem: () => { throw new Error('boom'); } }, id, 3)]).toEqual([]);
  });
});

// =============================================================================================
// Eligibility answers are still never stored, and Start over leaves ticks alone

describe('eligibility answers stay in memory; the checklist storage is separate', () => {
  let undo: (() => void) | null = null;
  afterEach(() => { undo?.(); undo = null; delete (globalThis as any).location; });

  async function openFull(opts: Parameters<typeof loadPage>[1] = {}) {
    const { html, id } = await brief();
    const page = loadPage(html, { path: `/r/${id}`, ...opts });
    undo = page.install();
    await loadScript('check.js'); // the real eligibility script, against the real page
    mountChecklist(page.document, page.window);
    return { page, id };
  }
  const answerAll = (page: ReturnType<typeof loadPage>) => {
    const qs = page.$$('.q');
    page.answer(qs[0], 'yes'); page.answer(qs[1], 'no'); page.answer(qs[2], 'yes');
  };

  test('answering, showing the result and Start over write nothing to storage and touch no cookie', async () => {
    const { page } = await openFull();
    page.calls.length = 0;
    answerAll(page);
    page.click('see-result');
    expect(page.byId('result').textContent).toContain('You meet the stated requirements');
    page.click('start-over');
    expect(page.calls).toEqual([]); // not one read, write or remove
    expect(page.touched).toEqual([]);
    expect(page.data.size).toBe(0);
  });

  test('ticking a document stores only the tick; eligibility answers never join it, in either direction', async () => {
    const { page, id } = await openFull();
    answerAll(page);
    page.click('see-result');
    const box = page.$$('.doc input')[0];
    box.checked = true; await box.dispatch('change');
    expect([...page.data]).toEqual([[storageKey(id), '[0]']]);
    const stored = JSON.stringify([...page.data]);
    for (const word of ['yes', 'no', 'unsure', 'r1', 'r3', 'meet', 'eligible', 'student']) expect(stored.toLowerCase()).not.toContain(word);
    // Everything the page ever wrote went to the checklist key.
    expect(page.calls.filter((c) => c.op !== 'get').every((c) => c.key === storageKey(id))).toBe(true);
  });

  test('"Start over" clears the eligibility answers only: ticks stay ticked, in the page and in storage', async () => {
    const { page, id } = await openFull();
    const box = page.$$('.doc input')[1];
    box.checked = true; await box.dispatch('change');
    answerAll(page);
    page.click('see-result');
    page.click('start-over');
    expect(page.$$('.q input').every((r) => !r.checked)).toBe(true); // answers gone
    expect(page.byId('result').textContent).toBe('');
    expect(box.checked).toBe(true); // tick kept
    expect(page.data.get(storageKey(id))).toBe('[1]');
  });
});

// =============================================================================================
// 6. "Share this opportunity" after a result

describe('"Share this opportunity" after the result', () => {
  let undo: (() => void) | null = null;
  afterEach(() => { undo?.(); undo = null; });

  async function openCheck(opts: Parameters<typeof loadPage>[1] = {}, over: Over = {}) {
    const { html, id } = await brief(over);
    const page = loadPage(html, { path: `/r/${id}`, ...opts });
    undo = page.install();
    await loadScript('check.js');
    return { page, id };
  }
  const links = (page: ReturnType<typeof loadPage>) => page.byId('result').querySelectorAll('a').filter((a) => a.textContent === 'Share this opportunity');

  test('it is offered once a result is shown, not before, and it disappears when an answer changes', async () => {
    const { page } = await openCheck();
    expect(links(page).length).toBe(0);
    page.click('see-result');
    expect(links(page).length).toBe(1);
    page.answer(page.$$('.q')[0], 'yes'); // a new answer clears the old result, and its share link with it
    expect(links(page).length).toBe(0);
  });

  test('it shares the brief only: title, deadline and link. Never answers or the result', async () => {
    const { page, id } = await openCheck();
    const [a, b, c] = page.$$('.q');
    page.answer(a, 'yes'); page.answer(b, 'no'); page.answer(c, 'no'); // this gives "Not eligible"
    page.click('see-result');
    expect(page.byId('result').textContent).toContain('Not eligible');
    const href = links(page)[0].href;
    const message = decodeURIComponent(href.slice('https://wa.me/?text='.length));
    expect(message).toBe(`Lantern Hackathon (fictional)\nDeadline: 12 December 2026\nCheck if you can apply: https://opps.example/r/${id}`);
    for (const word of ['eligible', 'Your answer', 'Not sure', 'student', 'at least 18', 'meet']) expect(href + message).not.toContain(word);
    expect(links(page)[0].attrs.rel).toBe('noopener noreferrer');
  });

  test('where the system share sheet exists it is used, with the same brief-only message', async () => {
    const shared: any[] = [];
    const { page, id } = await openCheck({ share: async (data: any) => { shared.push(data); } });
    page.answer(page.$$('.q')[0], 'yes');
    page.click('see-result');
    let prevented = false;
    await links(page)[0].dispatch('click', { preventDefault() { prevented = true; } });
    expect(prevented).toBe(true);
    expect(shared).toEqual([{ title: 'Lantern Hackathon (fictional)', text: `Lantern Hackathon (fictional)\nDeadline: 12 December 2026\nCheck if you can apply: https://opps.example/r/${id}` }]);
  });

  test('cancelling the share sheet is not an error', async () => {
    const { page } = await openCheck({ share: async () => { throw new Error('AbortError'); } });
    page.click('see-result');
    await links(page)[0].dispatch('click', { preventDefault() {} }); // must not throw
  });
});

// =============================================================================================
// 1 and older records. Page order, older briefs, legacy records.

describe('brief page order and sections', () => {
  const at = (html: string, needle: string) => { const i = html.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i; };

  test('new briefs follow the required order from title to disclaimer', async () => {
    const { html } = await brief();
    const order = [
      'id="f-title"', 'id="f-organisation"', 'id="f-type"', 'id="f-deadline"', 'id="open-check"', 'id="f-application_link"',
      'id="f-fees"', 'id="f-documents"', 'id="f-timeline"', 'id="copy"', 'id="source-evidence"', 'Full original announcement',
      'Made from user-pasted text. Not verified with the organiser.', 'Got another opportunity? Create a brief.',
    ].map((s) => (s === 'Made from user-pasted text. Not verified with the organiser.' ? html.lastIndexOf(s) : at(html, s)));
    expect(order).toEqual([...order].sort((x, y) => x - y));
  });

  test('the deadline shows its quote and status, the link shows its domain and notice, and the fee warning sits beside the link', async () => {
    const { html } = await brief();
    const page = loadPage(html);
    const deadline = page.byId('f-deadline').parent!;
    expect(deadline.textContent).toContain('Submit by 12 December 2026.');
    expect(deadline.textContent).toContain('Quote found');
    const link = page.byId('f-application_link').parent!;
    expect(link.textContent).toContain('Domain: example.org');
    expect(link.textContent).toContain('has not been verified as trustworthy');
    // The fee warning is the very next section after the link's.
    const sections = page.$$('section');
    expect(sections[sections.indexOf(link) + 1].textContent).toContain('Warning: a fee was found');
    expect(html.indexOf('id="open-check"')).toBeLessThan(html.indexOf('id="f-application_link"')); // the button comes first
  });

  test('"Not stated" and "Unverified" are visible without opening anything', async () => {
    const { html } = await brief({ fields: { type: f('hackathon', 'a quote that is not in the text') } });
    const page = loadPage(html);
    expect(page.byId('f-organisation').parent!.textContent).toContain('Not stated');
    expect(page.byId('f-type').parent!.textContent).toContain('Unverified');
    // Neither label sits inside a collapsed <details>.
    const hidden = (el: any): boolean => { for (let p = el.parent; p; p = p.parent) if (p.tagName === 'DETAILS') return true; return false; };
    expect(hidden(page.byId('f-organisation'))).toBe(false);
    expect(hidden(page.byId('f-type').parent!.querySelector('.badge')!)).toBe(false);
  });

  test('Source evidence is collapsed and holds every quote with its status; the original announcement has its own collapsed section', async () => {
    const { html } = await brief();
    const page = loadPage(html);
    const evidence = page.byId('source-evidence');
    expect(evidence.tagName).toBe('DETAILS');
    expect(evidence.attrs.open).toBeUndefined();
    const text = evidence.textContent;
    for (const quote of ['Lantern Hackathon (fictional)', 'Submit by 12 December 2026.', 'Apply at https://example.org/lantern', 'Applicants must be at least 18.', 'Submit a CV and a project idea.', 'There is a $10 application fee.', 'a photo that is not in the text']) {
      expect(text, quote).toContain(quote);
    }
    expect(text).toContain('Quote found');
    expect(text).toContain('Unverified');
    expect(text).toContain('Not stated'); // the organisation
    const originals = page.$$('details').filter((d) => d.querySelector('summary')?.textContent === 'Full original announcement');
    expect(originals.length).toBe(1);
    expect(originals[0].textContent).toContain(EXAMPLE.split('\n')[0]);
  });
});

describe('older and legacy records still open', () => {
  const V1_FIELDS = JSON.stringify({
    title: { value: 'Old Fellowship', quote: 'Old Fellowship', status: 'verified' },
    organisation: { value: null, quote: null, status: 'not_stated' },
    type: { value: 'fellowship', quote: 'Fellowship', status: 'verified' },
    deadline: { value: '5 January 2027', quote: 'closes 5 January 2027', status: 'verified' },
    application_link: { value: null, quote: null, status: 'not_stated' },
  });
  const V1_TEXT = 'Old Fellowship\nThe call closes 5 January 2027.\n';

  function withOlderRows() {
    const env = makeApp();
    env.db.query('INSERT INTO briefs (id, format_version, original_text, norm_hash, fields_json, char_count, model, prompt_version) VALUES (?, 1, ?, ?, ?, ?, NULL, 1)')
      .run('11111111-aaaa-4aaa-8aaa-111111111111', V1_TEXT, 'hash-v1', V1_FIELDS, V1_TEXT.length);
    env.db.query('INSERT INTO records (id, input_text, title, deadline, deadline_quote) VALUES (?, ?, ?, ?, ?)')
      .run('22222222-bbbb-4bbb-8bbb-222222222222', 'x', 'Early record', '1 June 2026', 'closes 1 June');
    return env;
  }

  test('a Prompt 1 brief renders with only the sections its data supports and no AI call', async () => {
    const { app, calls } = withOlderRows();
    const res = await get(app, '/r/11111111-aaaa-4aaa-8aaa-111111111111');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Old Fellowship');
    expect(html).toContain("Eligibility check isn't available for this older brief.");
    for (const absent of ['id="open-check"', 'id="checklist"', 'Warning: a fee', 'id="start-over"', 'src="/check.js"']) expect(html, absent).not.toContain(absent);
    expect((html.match(/<script/g) ?? []).length).toBe(1); // only brief.js: no eligibility script for a brief that has no rules
    // What its data does support still works: share, timeline and source evidence.
    expect(html).toContain('id="copy"');
    expect(html).toContain('id="source-evidence"');
    const page = loadPage(html);
    mountTimeline(page.document, page.window, local(2026, 12, 20));
    expect(page.byId('timeline-body').textContent).toContain('16 days until the deadline (5 January 2027).');
    mountChecklist(page.document, page.window); // nothing to mount, and nothing breaks
    mountShare(page.document, page.window);
    expect(page.$('.share').hidden).toBe(false);
    expect(calls.length).toBe(0);
    // The JSON view is unchanged in shape.
    const api = await (await get(app, '/r/11111111-aaaa-4aaa-8aaa-111111111111', 'application/json')).json() as any;
    expect(api.eligibility_available).toBe(false);
    expect(api.fields.title.value).toBe('Old Fellowship');
  });

  test('an early validation record still renders as before, with no controls, and no AI call', async () => {
    const { app, calls } = withOlderRows();
    const html = await (await get(app, '/r/22222222-bbbb-4bbb-8bbb-222222222222')).text();
    expect(html).toContain('Early record');
    expect(html).toContain('Early validation record');
    expect(html).toContain('Unverified');
    for (const absent of ['<script', 'id="copy"', 'id="open-check"', 'id="checklist"', 'id="timeline"']) expect(html, absent).not.toContain(absent);
    const api = await (await get(app, '/r/22222222-bbbb-4bbb-8bbb-222222222222', 'application/json')).json() as any;
    expect(Object.keys(api).sort()).toEqual(['created_at', 'deadline', 'deadline_quote', 'id', 'title']);
    expect(calls.length).toBe(0);
  });

  test('opening any brief never calls the AI or changes what is stored', async () => {
    const { app, db, id, calls } = await brief();
    const before = JSON.stringify([db.query('SELECT * FROM briefs_v2').all(), db.query('SELECT * FROM ai_usage').all()]);
    const callsBefore = calls.length;
    for (let i = 0; i < 3; i++) { await get(app, `/r/${id}`); await get(app, `/r/${id}`, 'application/json'); }
    expect(calls.length).toBe(callsBefore);
    expect(JSON.stringify([db.query('SELECT * FROM briefs_v2').all(), db.query('SELECT * FROM ai_usage').all()])).toBe(before);
  });
});

// =============================================================================================
// 6. Home page

describe('home page', () => {
  let undo: (() => void) | null = null;
  const realFetch = globalThis.fetch;
  afterEach(() => { undo?.(); undo = null; globalThis.fetch = realFetch; delete (globalThis as any).location; });

  type Pending = { resolve: (r: Response) => void; reject: (e: unknown) => void; body: any };
  async function openHome(opts: { confirm?: (q: string) => boolean } = {}) {
    const { app } = makeApp();
    const html = await (await get(app, '/workspace')).text(); // the paste form lives in the workspace
    const page = loadPage(html, opts);
    undo = page.install();
    const requests: Pending[] = [];
    const assigned: string[] = [];
    globalThis.fetch = ((_url: string, init: any) => new Promise<Response>((resolve, reject) => { requests.push({ resolve, reject, body: JSON.parse(init.body) }); })) as any;
    (globalThis as any).location = { assign: (u: string) => assigned.push(u) };
    await loadScript('home.js');
    const submit = () => page.byId('form').dispatch('submit', { preventDefault() {} });
    return { page, html, requests, assigned, submit, text: page.byId('text'), msg: () => page.byId('message') };
  }
  const jsonRes = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  test('the page explains the three steps, in order: Paste, Share, Check', async () => {
    // The explanation belongs to the landing page ("/"), not the workspace. The redesign shortened the third label to "Check".
    const { app } = makeApp();
    const page = loadPage(await (await get(app, '/')).text());
    const steps = page.$('.steps').querySelectorAll('li').map((li) => li.querySelector('strong')!.textContent);
    expect(steps).toEqual(['Paste', 'Share', 'Check']);
  });

  // The "Try an example" button was removed on purpose in the redesign. These three tests used to cover it; they now guard what
  // is still true without it: the box starts empty, nothing fills it or sends anything, and pasted text is never replaced.
  test('the workspace starts with an empty box, has no example button, and sends nothing until the person submits', async () => {
    const { page, requests, text, html } = await openHome();
    expect(html).not.toContain('id="example"');
    expect(text.value).toBe('');
    expect(page.byId('counter').textContent).toBe('0 / 15,000');
    expect(requests.length).toBe(0); // nothing was sent
    expect(page.byId('submit').disabled).toBe(false);
  });

  test('pasted text is never replaced by the page script, and the person is never asked to confirm a replacement', async () => {
    let asked = 0;
    const { page, text } = await openHome({ confirm: () => { asked++; return true; } });
    text.value = 'My own pasted announcement';
    text.dispatch('input', {});
    expect(text.value).toBe('My own pasted announcement');
    expect(page.byId('counter').textContent).toBe('26 / 15,000');
    expect(asked).toBe(0);
  });

  test('while creating: the button is disabled and the message says it can take up to a minute', async () => {
    const { page, requests, submit, text, msg } = await openHome();
    text.value = EXAMPLE; // the redesigned workspace has no "Try an example" button, so the text is typed in
    const done = submit();
    expect(page.byId('submit').disabled).toBe(true);
    expect(page.byId('submit').textContent).toBe('Creating brief…');
    expect(msg().textContent).toBe('Reading the announcement. This can take up to a minute.');
    expect(requests.length).toBe(1);
    expect(requests[0].body).toEqual({ text: EXAMPLE });
    requests[0].resolve(jsonRes({ id: 'x', url: '/r/x', duplicate: false }, 201));
    await done;
    expect(text.value).toBe(EXAMPLE);
  });

  test('success opens the brief; a duplicate says it already existed', async () => {
    const { page, requests, assigned, submit, msg, text } = await openHome();
    text.value = EXAMPLE; // typed in: the redesigned workspace has no "Try an example" button
    let done = submit();
    requests[0].resolve(jsonRes({ id: 'abc', url: '/r/abc', duplicate: false }, 201));
    await done;
    expect(assigned).toEqual(['/r/abc']);
    expect(msg().textContent).toBe('Brief ready. Opening it…');
    done = submit();
    requests[1].resolve(jsonRes({ id: 'abc', url: '/r/abc', duplicate: true }, 200));
    await done;
    expect(msg().textContent).toContain('already has a brief');
    expect(page.byId('submit').disabled).toBe(false);
  });

  test('errors and the daily limit show a clear message, keep the pasted text and re-enable the button', async () => {
    const { page, requests, submit, text, msg } = await openHome();
    text.value = 'A long announcement the person pasted and does not want to lose.';
    const cases: [Response, string][] = [
      [jsonRes({ error: "Today's limit of 20 new briefs has been reached. Briefs that already exist still open. Please try again tomorrow (the limit resets at midnight UTC).", code: 'limit' }, 429), "Today's limit of 20 new briefs has been reached"],
      [jsonRes({ error: 'The announcement could not be turned into a brief. Nothing was saved. You can try again.' }, 502), 'could not be turned into a brief'],
      [jsonRes({ error: "The assistant isn't available right now. No brief was saved. Please try again later." }, 503), "isn't available right now"],
      [new Response('<html>gateway timeout</html>', { status: 504 }), 'Something went wrong. Please try again.'],
    ];
    for (const [i, [res, expected]] of cases.entries()) {
      const done = submit();
      requests[i].resolve(res);
      await done;
      expect(msg().textContent).toContain(expected);
      expect(msg().classList.contains('error')).toBe(true);
      expect(text.value).toBe('A long announcement the person pasted and does not want to lose.');
      expect(page.byId('submit').disabled).toBe(false);
      expect(page.byId('submit').textContent).toBe('Create opportunity brief');
    }
  });

  test('a network failure keeps the text and says the server could not be reached', async () => {
    const { page, requests, submit, text, msg } = await openHome();
    text.value = 'Pasted text';
    const done = submit();
    requests[0].reject(new TypeError('failed to fetch'));
    await done;
    expect(msg().textContent).toContain('Could not reach the server');
    expect(text.value).toBe('Pasted text');
    expect(page.byId('submit').disabled).toBe(false);
  });

  test('an empty box is not sent', async () => {
    const { requests, submit, msg } = await openHome();
    await submit();
    expect(requests.length).toBe(0);
    expect(msg().textContent).toBe('Paste an announcement first.');
  });

  test('the example text goes through the real app once, then later requests reuse the same brief without another AI call', async () => {
    const { app, calls } = makeApp();
    const first = await (await post(app, EXAMPLE)).json() as any;
    expect(first.duplicate).toBe(false);
    const second = await (await post(app, EXAMPLE)).json() as any;
    const third = await (await post(app, `  ${EXAMPLE}  `)).json() as any;
    expect(second).toMatchObject({ id: first.id, duplicate: true });
    expect(third).toMatchObject({ id: first.id, duplicate: true });
    expect(calls.length).toBe(1);
    expect(app.usedToday()).toBe(1);
  });

  test('the script on the home page carries no example text and no example handler (the example was removed on purpose)', () => {
    const src = readFileSync(join(PUBLIC, 'home.js'), 'utf8');
    expect(src).not.toContain(EXAMPLE);
    expect(src).not.toContain('Lantern');
    expect(src).not.toMatch(/getElementById\(['"]example['"]\)/);
  });
});

// =============================================================================================
// Entry script wiring, new files and isolation

describe('entry script and isolation', () => {
  let undo: (() => void) | null = null;
  afterEach(() => { undo?.(); undo = null; });

  test('brief.js, run for real, wires sharing, the checklist and the timeline on the served page', async () => {
    const { html, id } = await brief();
    const page = loadPage(html, { path: `/r/${id}` });
    undo = page.install();
    await loadScript('brief.js');
    expect(page.$('.share').hidden).toBe(false);
    expect(page.byId('whatsapp').href.startsWith('https://wa.me/?text=')).toBe(true);
    expect(page.$$('.doc input').length).toBe(3);
    expect(page.byId('timeline-body').textContent).not.toContain('needs JavaScript');
  });

  test('new scripts never use HTML-injecting APIs, and only the checklist script touches storage', () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
    for (const name of ['dates.js', 'calendar.js', 'timeline.js', 'checklist.js', 'share.js', 'brief.js', 'home.js', 'check.js']) {
      expect(strip(readFileSync(join(PUBLIC, name), 'utf8')), name).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
    }
    for (const name of ['dates.js', 'calendar.js', 'timeline.js', 'share.js', 'check.js', 'eligibility.js', 'home.js']) {
      expect(strip(readFileSync(join(PUBLIC, name), 'utf8')), name).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie/);
    }
    // No toISOString, and no date string is ever handed to Date().
    for (const name of ['dates.js', 'calendar.js', 'timeline.js']) {
      const src = strip(readFileSync(join(PUBLIC, name), 'utf8'));
      expect(src, name).not.toMatch(/toISOString|Date\.parse|new Date\(\s*['"`]/);
    }
  });

  test('this file used only stubbed AI and temporary databases: the production database is unchanged', () => {
    if (prodBefore) {
      expect(statSync(PROD_DB).size).toBe(prodBefore.size);
      expect(statSync(PROD_DB).mtimeMs).toBe(prodBefore.mtime);
    }
  });
});
