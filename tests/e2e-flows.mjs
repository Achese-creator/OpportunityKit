// End-to-end flows in a real browser, against a local instance of the real app (tests/e2e-server.ts: STUBBED AI, TEMPORARY database).
// Every flow runs at a 360px phone and a 1440px desktop, each width with its own new database, using only the stub's fictional announcements.
// It is NOT part of `bun test` (it needs a browser). Run it by hand:
//   PW_CORE=/path/to/node_modules/playwright-core PW_CHROME=/path/to/chrome-headless-shell node tests/e2e-flows.mjs
// Set PW_SHOTS to a folder to keep pictures of the key pages. Exit code 1 means a flow failed. Keys are never printed.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { PW_CORE, PW_CHROME, PW_SHOTS } = process.env;
if (!PW_CORE || !PW_CHROME) { console.error('Set PW_CORE (the playwright-core folder) and PW_CHROME (a Chromium executable).'); process.exit(2); }
const { chromium } = await import(pathToFileURL(join(PW_CORE, 'index.mjs')).href);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TEXT = {
  lantern: 'Lantern Coding Fellowship 2027 (fictional)\nLantern Trust (fictional) invites applications for its coding fellowship.\nOpen to current university students.\nApplicants must have built at least one software project.\nSubmit a CV and a short project description.\nThere is a $10 application fee.\nApplications close on 15 January 2027.\nApply at https://example.org/lantern-fellowship',
  riverbank: 'Riverbank Design Sprint (fictional)\nA weekend design sprint for young designers.\nOpen to applicants aged 18 to 25.\nSend your portfolio on WhatsApp to register.\nRegistration closes on 20 December 2026.',
  northfield: 'Northfield Writing Scholarship (fictional)\nNorthfield Library (fictional) offers a writing scholarship.\nOpen to residents of Northfield.\nSubmit one short story of up to 2,000 words.\nEntries close on 31 January 2027.\nApply at https://example.org/northfield-scholarship',
};

function startServer(port, dbPath) {
  const child = spawn('bun', [join(root, 'tests', 'e2e-server.ts'), String(port), dbPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stderr.on('data', (d) => { log += d; });
  return new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('ready on')) resolve({ child, log: () => log }); });
    child.on('exit', (code) => reject(new Error(`the local server stopped (${code})`)));
    setTimeout(() => reject(new Error('the local server did not start')), 15000);
  });
}

const browser = await chromium.launch({ executablePath: PW_CHROME, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const results = [];
let failures = 0;

for (const width of [360, 1440]) {
  const dir = mkdtempSync(join(tmpdir(), 'opportunitykit-e2e-'));
  const port = 4600 + width % 97;
  const base = `http://127.0.0.1:${port}`;
  const server = await startServer(port, join(dir, 'e2e.db'));
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'no-preference' });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  let page = await ctx.newPage(); // closed and reopened around the fresh-browser checks, to stay within the container's memory
  const ids = {};
  let boardId = null;

  // Runs one named flow. Any thrown error or failed expectation marks it Failed; the run carries on with the next one.
  const flow = async (name, fn) => {
    const problems = [];
    const expect = (ok, what) => { if (!ok) problems.push(what); };
    try { await fn(expect); } catch (err) { problems.push(`error: ${String(err.message).split('\n')[0]}`); }
    if (await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth).catch(() => false)) problems.push('sideways scroll on this page');
    results.push({ width, name, ok: problems.length === 0, problems });
    if (problems.length) failures++;
    console.log(`${width}px  ${problems.length ? 'FAILED' : 'passed'}  ${name}`);
    for (const p of problems) console.log(`        - ${p}`);
  };
  const shot = (name, opts = {}) => (PW_SHOTS ? page.screenshot({ path: join(PW_SHOTS, `${name}-${width}.jpg`), type: 'jpeg', quality: 72, fullPage: true, animations: 'disabled', ...opts }) : null);

  // Creates a brief from the workspace the way a person does, and returns its id.
  async function createBrief(key, expect, pictures) {
    await page.goto(`${base}/workspace`);
    await page.fill('#text', TEXT[key]);
    await page.click('#submit');
    await page.waitForFunction(() => document.getElementById('form').getAttribute('aria-busy') === 'true');
    expect((await page.textContent('#message')) === 'Reading the announcement. This can take up to a minute.', `status text while waiting: ${await page.textContent('#message')}`);
    const sk = await page.evaluate(() => { const e = document.querySelector('.skeleton'); return { h: e.getBoundingClientRect().height, hidden: e.getAttribute('aria-hidden') }; });
    expect(sk.h > 40 && sk.hidden === 'true', `skeleton while waiting: ${JSON.stringify(sk)}`);
    expect(await page.isDisabled('#submit'), 'the button is not disabled while busy');
    if (pictures) await shot('workspace-creating', { animations: 'allow' });
    await page.waitForURL(/\/r\/[A-Za-z0-9-]+$/, { timeout: 20000 });
    return new URL(page.url()).pathname.slice(3);
  }

  await flow('create a brief from the workspace (skeleton and status text, then the brief opens)', async (expect) => {
    ids.lantern = await createBrief('lantern', expect, true);
    expect(/Lantern Coding Fellowship 2027/.test(await page.textContent('h1')), 'the brief did not open on its title');
  });

  await flow('read the brief (summary, signals, organiser and eligibility questions, documents, timeline, share)', async (expect) => {
    await page.goto(`${base}/r/${ids.lantern}`);
    const body = await page.textContent('body');
    for (const text of ['Lantern Trust (fictional)', '15 January 2027', 'Quote found', 'Payment requested', 'They are not proof that anything is wrong', 'Based on AI-read requirements. Check the original announcement.'])
      expect(body.includes(text), `missing on the brief: "${text}"`);
    for (const sel of ['#signals', '#organiser', '#check-panel', '#checklist', '#timeline', '#whatsapp', '#copy', '#card-make', '#library-toggle', '#add-to-board']) expect(await page.$(sel), `missing section or control ${sel}`);
    expect((await page.$$('#organiser-list li')).length > 0, 'no organiser questions');
    expect((await page.$$('#checklist .doc')).length === 2, 'the document checklist does not list 2 documents');
    expect((await page.$$('#timeline-body li, #timeline li')).length > 0 || /15 January 2027/.test(await page.textContent('#timeline')), 'the timeline is empty');
    const wa = await page.getAttribute('#whatsapp', 'href');
    expect(wa.startsWith('https://wa.me/?text=') && decodeURIComponent(wa).includes(`${base}/r/${ids.lantern}`), 'the WhatsApp link does not carry the brief address');
    expect((await page.getAttribute('link[rel="canonical"]', 'href')) === `${base}/r/${ids.lantern}`, 'canonical is not the configured address');
    await shot('brief');
  });

  for (const [answer, expected] of [['Yes', 'meets'], ['Not sure', 'need_to_confirm'], ['No', 'not_eligible']]) {
    await flow(`eligibility: answer "${answer}" and get ${expected}`, async (expect) => {
      await page.goto(`${base}/r/${ids.lantern}`);
      await page.click('#open-check');
      await page.locator('.q').first().getByText(answer, { exact: true }).click();
      await page.click('#see-result');
      const label = await page.getAttribute('#result .result-label', 'class');
      expect(label?.includes(expected), `result was "${label}"`);
      const tick = await page.evaluate(() => { const c = document.querySelector('.q .choice:has(input:checked)'); return c ? getComputedStyle(c.querySelector('span'), '::after').content : null; });
      expect(tick && tick !== 'none', 'the chosen answer shows no tick');
      await page.evaluate(() => document.getElementById('result').scrollIntoView());
      await shot(`eligibility-${expected.replace(/_/g, '-')}`, { fullPage: false });
    });
  }

  await flow('tick a document (kept after reload)', async (expect) => {
    await page.goto(`${base}/r/${ids.lantern}`);
    await page.locator('#checklist input[type="checkbox"]').first().check();
    await page.reload();
    expect(await page.locator('#checklist input[type="checkbox"]').first().isChecked(), 'the tick was not kept');
    expect(!(await page.locator('#checklist input[type="checkbox"]').nth(1).isChecked()), 'the wrong document was ticked');
  });

  await flow('copy the organiser questions', async (expect) => {
    await page.click('#organiser-copy');
    await page.waitForFunction(() => document.getElementById('organiser-status').textContent !== '');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied.startsWith('Questions about Lantern Coding Fellowship 2027 (fictional):\n1. '), `copied text: ${copied.slice(0, 60)}`);
    expect((await page.textContent('#organiser-status')).startsWith('Copied.'), `status: ${await page.textContent('#organiser-status')}`);
  });

  await flow('draw the WhatsApp card', async (expect) => {
    await page.click('#card-make');
    await page.waitForFunction(() => { const c = document.getElementById('card-canvas'); return c && c.getBoundingClientRect().height > 0; }, null, { timeout: 5000 });
    const ink = await page.evaluate(() => { const c = document.getElementById('card-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4 * 97) if (d[i] < 200) n++; return n; });
    expect(ink > 200, 'the card canvas is blank');
    const w = await page.evaluate(() => document.getElementById('card-canvas').getBoundingClientRect().width);
    expect(w <= width - 32, `the card is ${w}px wide on a ${width}px screen`);
    if (PW_SHOTS) await (await page.$('#card-canvas')).screenshot({ path: join(PW_SHOTS, `card-${width}.png`) });
  });

  await flow('save the brief to the library, then change its status', async (expect) => {
    await page.click('#library-toggle');
    expect((await page.getAttribute('#library-toggle', 'aria-pressed')) === 'true', 'Save did not become Saved');
    const requests = [];
    page.on('request', (r) => requests.push(`${r.method()} ${new URL(r.url()).pathname}`));
    await page.goto(`${base}/library`);
    expect((await page.$$('#library-list .board-row')).length === 1, 'the saved brief is not in the library');
    await page.selectOption(`#status-${ids.lantern}`, 'preparing');
    await page.reload();
    expect((await page.inputValue(`#status-${ids.lantern}`)) === 'preparing', 'the status change was not kept');
    page.removeAllListeners('request');
    const unexpected = requests.filter((r) => !/^GET \/(library|[a-z]+\.(js|css))$/.test(r));
    expect(unexpected.length === 0, `the library page made other requests: ${unexpected.join(', ')}`);
    await shot('library');
  });

  await flow('create a board from three briefs', async (expect) => {
    ids.riverbank = await createBrief('riverbank', expect, false);
    ids.northfield = await createBrief('northfield', expect, false);
    await page.goto(`${base}/boards/new`);
    await page.fill('#board-title-input', 'Campus opportunities (fictional)');
    await page.fill('#board-description-input', 'Collected for the coding club. Check each brief before you apply.');
    await page.fill('#board-briefs-input', [ids.lantern, ids.riverbank, ids.northfield].map((id) => `${base}/r/${id}`).join('\n'));
    await page.click('#board-submit');
    await page.waitForURL(/\/b\/[A-Za-z0-9-]+$/, { timeout: 10000 });
    boardId = new URL(page.url()).pathname.slice(3);
    expect((await page.$$('.board-row')).length === 3, 'the board does not list 3 briefs');
    expect(await page.isVisible('#board-edit'), 'the edit controls are not shown on the device that made the board');
    expect(!page.url().includes('key'), 'the address mentions a key');
    await shot('board-owner');
  });

  await flow('open the board in a fresh browser with no key (read-only)', async (expect) => {
    const key = await page.evaluate((id) => JSON.parse(localStorage.getItem('opportunitykit:boards'))[id].key, boardId);
    await page.close();
    const other = await browser.newContext({ viewport: { width, height: 900 } });
    const p2 = await other.newPage();
    const res = await p2.goto(`${base}/b/${boardId}`);
    expect(res.status() === 200, `status ${res.status()}`);
    expect((await p2.$$('.board-row')).length === 3, 'the read-only board does not list 3 briefs');
    expect(!(await p2.isVisible('#board-edit')) && !(await p2.isVisible('#board-delete')), 'edit or delete controls are visible without the key');
    expect((await p2.$$('.board-remove')).length === 0, 'remove buttons appear without the key');
    expect(!(await res.text()).includes(key), 'the board page contains the key');
    if (PW_SHOTS) await p2.screenshot({ path: join(PW_SHOTS, `board-readonly-${width}.jpg`), type: 'jpeg', quality: 72, fullPage: true });
    await other.close();
    page = await ctx.newPage();
  });

  await flow('edit the board with the key', async (expect) => {
    await page.goto(`${base}/b/${boardId}`);
    await page.fill('#edit-title', 'Campus opportunities, December (fictional)');
    await Promise.all([page.waitForURL(`${base}/b/${boardId}`), page.waitForEvent('load'), page.click('#edit-save')]);
    expect((await page.textContent('#board-title')).includes('Campus opportunities, December (fictional)'), 'the new title is not shown');
  });

  await flow('save all from the board to the library', async (expect) => {
    await page.click('#library-all-button');
    await page.waitForFunction(() => document.getElementById('library-status').textContent !== '');
    const kept = await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('opportunitykit:library') ?? '{}')));
    expect([ids.lantern, ids.riverbank, ids.northfield].every((id) => kept.includes(id)), `the library holds ${kept.length} of the 3 briefs`);
    expect(/Saved/.test(await page.textContent('#library-status')), `status: ${await page.textContent('#library-status')}`);
  });

  await flow('remove a brief from the board', async (expect) => {
    const button = page.locator('.board-row').first().locator('.board-remove');
    await button.click();
    await Promise.all([page.waitForEvent('load'), button.click()]);
    expect((await page.$$('.board-row')).length === 2, `the board lists ${(await page.$$('.board-row')).length} briefs after removing one`);
  });

  await flow('delete the board', async (expect) => {
    await page.click('#board-delete-open');
    const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith(`/b/${boardId}`) && r.request().method() === 'GET'), page.click('#board-delete-yes')]);
    await page.locator('h1', { hasText: /removed/i }).waitFor();
    expect(res.status() === 410, `the board address answers ${res.status()}`);
    expect(/removed/i.test(await page.textContent('h1')), `heading: ${await page.textContent('h1')}`);
    expect(!(await page.evaluate((id) => id in JSON.parse(localStorage.getItem('opportunitykit:boards') ?? '{}'), boardId)), 'the key was not cleared from this device');
  });

  await flow('delete a brief with its delete key', async (expect) => {
    await page.goto(`${base}/r/${ids.lantern}`);
    expect(await page.isVisible('#delete-open'), 'no delete button on the device that made the brief');
    await page.click('#delete-open');
    const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith(`/r/${ids.lantern}`) && r.request().method() === 'GET'), page.click('#delete-yes')]);
    await page.locator('h1', { hasText: /removed/i }).waitFor();
    expect(res.status() === 410, `the brief address answers ${res.status()}`);
    expect(!(await page.evaluate((id) => localStorage.getItem(`opportunitykit:delete:${id}`), ids.lantern)), 'the delete key was not cleared');
  });

  await flow('open a removed brief, a removed board and missing pages', async (expect) => {
    await page.close();
    const fresh = await browser.newContext({ viewport: { width, height: 900 } });
    const p3 = await fresh.newPage();
    for (const [path, status, picture] of [[`/r/${ids.lantern}`, 410, 'removed-brief'], [`/b/${boardId}`, 410, 'removed-board'], ['/r/no-such-brief', 404, 'not-found'], ['/b/no-such-board', 404, 'board-missing']]) {
      const res = await p3.goto(`${base}${path}`);
      expect(res.status() === status, `${path} answered ${res.status()}, expected ${status}`);
      expect(await p3.evaluate(() => getComputedStyle(document.body).fontFamily !== '' && !!document.querySelector('link[rel="stylesheet"][href="/style.css"]') && document.querySelectorAll('nav[aria-label="Main navigation"] a').length === 4), `${path} is not the styled page with the header`);
      if (PW_SHOTS) await p3.screenshot({ path: join(PW_SHOTS, `${picture}-${width}.jpg`), type: 'jpeg', quality: 72, fullPage: true });
    }
    await fresh.close();
    page = await ctx.newPage();
  });

  await flow('security headers on every kind of route (pages, static files, API answers)', async (expect) => {
    const paths = ['/', '/workspace', '/library', '/boards/new', `/boards/new?brief=${ids.riverbank}`, '/style.css', '/home.js', '/library.js', '/board.js', `/r/${ids.riverbank}`, `/r/${ids.lantern}`, '/r/no-such-brief', `/b/${boardId}`, '/b/no-such-board', '/api/status', '/nothing-here', '/app'];
    for (const path of paths) {
      const res = await fetch(`${base}${path}`, { redirect: 'manual' });
      expect(res.headers.get('content-security-policy') === CSP, `${path}: CSP is ${res.headers.get('content-security-policy')}`);
      expect(res.headers.get('x-content-type-options') === 'nosniff' && res.headers.get('referrer-policy') === 'no-referrer', `${path}: nosniff or referrer policy missing`);
    }
    const posts = [['/api/briefs', 'not json', 'text/plain'], ['/api/boards', '{}', 'application/json'], [`/api/boards/${boardId}/delete`, '{}', 'application/json'], ['/api/briefs/x/delete', '{}', 'application/json']];
    for (const [path, body, type] of posts) {
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': type }, body });
      expect(res.headers.get('content-security-policy') === CSP && res.headers.get('cache-control') === 'no-store', `POST ${path}: headers missing (${res.status})`);
    }
    const calls = await (await fetch(`${base}/__stub-calls`)).json();
    expect(calls.calls === 3, `the stubbed AI was called ${calls.calls} times, expected 3`);
  });

  await ctx.close();
  server.child.kill();
  if (/\b(token|key)\b.*[A-Za-z0-9_-]{43}/.test(server.log())) { console.log(`${width}px  FAILED  the server log contains something that looks like a key`); failures++; }
  rmSync(dir, { recursive: true, force: true });
}

await browser.close();
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed} of ${results.length} flow runs passed (${results.length / 2} flows x 2 widths).`);
process.exit(failures ? 1 : 0);
