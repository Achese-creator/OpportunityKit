// Real-browser layout check for the landing page, the workspace (idle, creating with the skeleton, an error, the daily limit), a generated brief
// (with each eligibility result), the removed and not-found pages, the board pages (create, board, removed, not found) and the library page
// (empty and filled), at a 360px phone, a 768px tablet and a 1440px desktop.
// It also presses the library's real controls (Save, Saved, status, Remove, Undo, Save all, Copy) with the keyboard and checks that the focus stays where it was.
// It measures what the stylesheet tests can only read: horizontal overflow, text under 12px (including all-caps labels), body text under 16px
// on the phone, touch targets under 44px, and text contrast against the colour actually behind it.
//
// It is NOT part of `bun test` (it needs a browser, and the project has no browser dependency). Run it by hand:
//   PW_CORE=/path/to/node_modules/playwright-core PW_CHROME=/path/to/chrome-headless-shell node tests/browser-check.mjs
// It reads files only: pages are served to the browser from memory, nothing is started, no database is opened and no AI is called.
// The brief is built from a made-up announcement and stored reply, so there is no real data in it. Exit code 1 means a check failed.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { PW_CORE, PW_CHROME } = process.env;
if (!PW_CORE || !PW_CHROME) { console.error('Set PW_CORE (the playwright-core folder) and PW_CHROME (a Chromium executable). See the top of this file.'); process.exit(2); }
const { chromium } = await import(pathToFileURL(join(PW_CORE, 'index.mjs')).href);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pub = join(root, 'public');

const fixture = `
import { renderBrief, renderNotFound, renderRemoved } from ${JSON.stringify(join(root, 'render.ts'))};
import { renderBoard, renderBoardNotFound, renderBoardRemoved, renderNewBoard } from ${JSON.stringify(join(root, 'boardpages.ts'))};
const text = 'Lantern Hackathon (fictional)\\nOpen to current university students.\\nApplicants must be at least 18.\\nSubmit a CV and a project idea.\\nThere is a $10 application fee. Submit by 12 December 2026.\\nApply at https://example.org/lantern';
const f = (value, quote, status) => ({ value, quote, status });
const fields = { title: f('Lantern Hackathon (fictional)', 'Lantern Hackathon (fictional)', 'verified'), organisation: f(null, null, 'not_stated'), type: f('hackathon', 'Hackathon', 'unverified'),
  deadline: f('12 December 2026', 'Submit by 12 December 2026.', 'verified'), application_link: f('https://example.org/lantern', 'Apply at https://example.org/lantern', 'verified') };
const rule = (o) => ({ id: 'r1', requirement: 'University student', question: 'Are you a current university student?', quote: 'Open to current university students.', mandatory: true, ambiguous: false, passing_answer: 'yes', any_group: null, status: 'verified', ...o });
const analysis = { rules: [rule({}), rule({ id: 'r2', requirement: 'Design experience', question: 'Do you have design experience?', quote: 'not in the text', mandatory: false, ambiguous: true, status: 'unverified' })],
  documents: [{ name: 'CV', quote: 'Submit a CV and a project idea.', status: 'verified' }, { name: 'Passport photo', quote: 'not in the text', status: 'unverified' }],
  fees: { value: '$10 application fee', quote: 'There is a $10 application fee.', status: 'verified' }, unstated: { age: false, location_nationality: true, education: false, experience: false } };
const row = { id: 'abc123', original_text: text, fields_json: JSON.stringify(fields), analysis_json: JSON.stringify(analysis), format_version: 2, created_at: '2026-12-01T10:00:00Z' };
// A board with every kind of row: dated, unverified, not stated, a verified fee, a very long unbroken title, and a removed brief.
const live = (id, o) => ({ removed: false, briefId: id, position: 0, title: 'A brief', organisation: 'Lantern Trust', type: 'hackathon', deadline: '12 December 2026', deadlineStatus: 'verified', fee: false, documents: 2, day: 1, dateAttr: '2026-12-12', ...o });
const rows = [live('r1', { position: 0, title: 'Lantern Hackathon (fictional)', fee: true }), live('r2', { position: 1, title: 'Early record from long ago', dateAttr: '2020-01-05', deadline: '5 January 2020' }),
  live('r3', { position: 2, organisation: null, type: null, deadline: '9 December 2026', deadlineStatus: 'unverified', day: null, dateAttr: null }), live('r4', { position: 3, title: null, deadline: null, day: null, dateAttr: null }),
  live('r5', { position: 4, title: 'W'.repeat(90), organisation: 'O'.repeat(70) }), { removed: true, briefId: 'r6', position: 5 }];
const board = { id: 'board-1', title: 'Campus opportunities (fictional)', description: 'Collected for the robotics club. Check each brief before you apply.', created_at: 'x', updated_at: 'x' };
console.log(JSON.stringify({ brief: renderBrief(row, 'https://example.test'), removed: renderRemoved(), notFound: renderNotFound(), board: renderBoard(board, rows, 'https://example.test', Date.UTC(2026, 11, 3)), boardNew: renderNewBoard('https://example.test/r/abc123'), boardGone: renderBoardRemoved(), boardMissing: renderBoardNotFound() }));`;
const generated = JSON.parse(execFileSync('bun', ['-e', fixture], { encoding: 'utf8' }));
const libraryHtml = readFileSync(join(pub, 'library.html'));
const workspaceHtml = readFileSync(join(pub, 'workspace.html'));
const pages = {
  landing: readFileSync(join(pub, 'index.html')), workspace: workspaceHtml, 'workspace-creating': workspaceHtml, 'workspace-error': workspaceHtml, 'workspace-limit': workspaceHtml,
  brief: generated.brief, 'brief-meets': generated.brief, 'brief-confirm': generated.brief, 'brief-not-eligible': generated.brief, 'brief-full': generated.brief,
  removed: generated.removed, 'not-found': generated.notFound, board: generated.board, 'board-new': generated.boardNew, 'board-gone': generated.boardGone, 'board-missing': generated.boardMissing,
  'library-empty': libraryHtml, library: libraryHtml,
};
// The header link each page marks as current (null: none), and how.
const navMark = { landing: ['/', 'page'], library: ['/library', 'page'], 'library-empty': ['/library', 'page'], 'board-new': ['/boards/new', 'page'], board: ['/boards/new', 'true'], 'board-gone': ['/boards/new', 'true'], 'board-missing': ['/boards/new', 'true'] };
for (const n of Object.keys(pages)) if (n.startsWith('workspace')) navMark[n] = ['/workspace', 'page'];
// What the made-up server says to "Create brief" on the workspace states. "creating" never answers, so the busy state stays on screen.
const apiReply = { 'workspace-error': [502, { error: 'The AI service could not read this announcement. Please try again.' }], 'workspace-limit': [429, { error: 'Today\'s limit of new briefs has been reached. Try again tomorrow.' }] };

// Made-up saved opportunities for the library page: dated, far, text only with a long unbroken string, not stated, expired.
const entry = (id, o) => ({ id, title: 'A saved opportunity', organisation: 'Lantern Trust', deadlineText: '1 January 2099', deadlineDate: '2099-01-01', deadlineStatus: 'verified', documents: 2, path: `/r/${id}`, status: 'saved', savedAt: 1790000000000, updatedAt: 1790000000000, ...o });
const saved = [
  entry('near-1', { title: 'Lantern Hackathon (fictional)', deadlineDate: '2098-06-01', deadlineText: '1 June 2098', savedAt: 1790000000001 }),
  entry('far-1', { title: 'T'.repeat(120), organisation: 'O'.repeat(100), status: 'preparing', savedAt: 1790000000002 }),
  entry('text-1', { title: 'Text only', deadlineDate: null, deadlineText: 'D'.repeat(150), deadlineStatus: 'unverified', documents: null, savedAt: 1790000000003 }),
  entry('none-1', { title: null, organisation: null, deadlineDate: null, deadlineText: null, deadlineStatus: 'not_stated', documents: null, status: 'applied', savedAt: 1790000000004 }),
  entry('old-1', { title: 'Expired one', deadlineDate: '2020-01-05', deadlineText: '5 January 2020', status: 'not_applying', savedAt: 1790000000005 }),
];

const browser = await chromium.launch({ executablePath: PW_CHROME, args: ['--no-sandbox'] });
let failures = 0;
for (const [name, body] of Object.entries(pages)) for (const width of [360, 768, 1440]) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'no-preference' });
  const page = await context.newPage();
  // On the board page, pretend this device made the board (a made-up key), so the edit controls are measured too.
  if (name === 'board') await page.addInitScript(() => localStorage.setItem('opportunitykit:boards', JSON.stringify({ 'board-1': { key: 'K'.repeat(43), title: 'x' } })));
  if (name === 'library') await page.addInitScript(([list, ticks]) => { localStorage.setItem('opportunitykit:library', JSON.stringify(Object.fromEntries(list.map((e) => [e.id, e])))); localStorage.setItem('opportunitykit:checklist:near-1', ticks); }, [saved, '[0]']);
  if (name === 'brief-full') await page.addInitScript(() => { Storage.prototype.setItem = () => { throw new Error('QuotaExceededError'); }; }); // full storage: the library falls back to memory and warns
  await page.route('http://page.test/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/page') return route.fulfill({ contentType: 'text/html', body });
    if (path === '/api/briefs') return apiReply[name] ? route.fulfill({ status: apiReply[name][0], contentType: 'application/json', body: JSON.stringify(apiReply[name][1]) }) : undefined; // "creating": never answered
    try { return route.fulfill({ contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript', body: readFileSync(join(pub, path.slice(1))) }); } catch { return route.fulfill({ status: 404, body: '' }); }
  });
  await page.goto('http://page.test/page', { waitUntil: 'networkidle' });
  // Open everything that starts collapsed or hidden, so it is measured too.
  await page.evaluate(() => { document.querySelectorAll('details').forEach((d) => { d.open = true; }); document.getElementById('open-check')?.click(); document.getElementById('delete')?.removeAttribute('hidden'); document.getElementById('delete-confirm')?.removeAttribute('hidden'); document.getElementById('board-delete-confirm')?.removeAttribute('hidden'); document.getElementById('board-notice')?.removeAttribute('hidden'); });
  // Press the library's real controls with the keyboard, and check that the focus stays on the control that was used.
  const problems = [];
  const press = async (selector, times = 1) => {
    await page.focus(selector);
    for (let i = 0; i < times; i++) await page.keyboard.press('Enter');
    const still = await page.evaluate((sel) => document.activeElement === document.querySelector(sel), selector);
    if (!still) problems.push(`the focus moved away from ${selector}`);
  };
  const said = () => page.evaluate(() => document.getElementById('library-status')?.textContent ?? '');
  // The header: four links, the right one marked as current.
  const nav = await page.evaluate(() => [...document.querySelectorAll('nav[aria-label="Main navigation"] a')].map((a) => [a.getAttribute('href'), a.getAttribute('aria-current')]));
  if (nav.map((n) => n[0]).join(' ') !== '/ /workspace /boards/new /library') problems.push(`header links: ${JSON.stringify(nav)}`);
  const marked = nav.filter((n) => n[1] !== null);
  const want = navMark[name] ?? null;
  if (JSON.stringify(marked) !== JSON.stringify(want ? [want] : [])) problems.push(`current link: ${JSON.stringify(marked)}, expected ${JSON.stringify(want)}`);
  if (want) {
    const style = await page.evaluate(() => { const a = document.querySelector('nav a[aria-current]'); const cs = getComputedStyle(a); return { line: cs.textDecorationLine, thick: parseFloat(cs.textDecorationThickness) }; });
    if (!style.line.includes('underline') || !(style.thick >= 2)) problems.push(`the current link is not underlined: ${JSON.stringify(style)}`);
  }
  // Workspace states: type an announcement and press the real button. The server here is made up (see apiReply above).
  if (name.startsWith('workspace-')) {
    await page.fill('#text', 'Lantern Hackathon (fictional). Open to current university students. Submit by 12 December 2026.');
    await page.click('#submit');
    if (name === 'workspace-creating') {
      await page.waitForFunction(() => document.getElementById('form').getAttribute('aria-busy') === 'true');
      if ((await page.textContent('#message')) !== 'Reading the announcement. This can take up to a minute.') problems.push(`status text while creating: ${await page.textContent('#message')}`);
      const sk = await page.evaluate(() => { const e = document.querySelector('.skeleton'); const r = e.getBoundingClientRect(); return { shown: r.height > 40, hidden: e.getAttribute('aria-hidden'), anim: getComputedStyle(e, '::after').animationName, below: r.top >= document.getElementById('message').getBoundingClientRect().bottom }; });
      if (!sk.shown) problems.push('the skeleton is not shown while creating');
      if (sk.hidden !== 'true') problems.push('the skeleton is not aria-hidden');
      if (!sk.below) problems.push('the skeleton is not under the status message');
      if (sk.anim !== 'skeleton-shimmer') problems.push(`the shimmer does not run when motion is welcome (${sk.anim})`);
      // Same page with reduced motion asked for: the skeleton stays, still.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const still = await page.evaluate(() => { const e = document.querySelector('.skeleton'); return { shown: e.getBoundingClientRect().height > 40, anim: getComputedStyle(e, '::after').animationName, content: getComputedStyle(e, '::after').content }; });
      if (!still.shown) problems.push('the skeleton disappears under reduced motion');
      if (still.anim !== 'none' || still.content !== 'none') problems.push(`the skeleton still moves under reduced motion: ${JSON.stringify(still)}`);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    } else {
      await page.waitForFunction(() => document.getElementById('message').classList.contains('error'));
      if (await page.evaluate(() => document.querySelector('.skeleton').getBoundingClientRect().height > 0)) problems.push('the skeleton stays after an error');
      if (!(await page.textContent('#message')).includes(apiReply[name][1].error)) problems.push(`error text: ${await page.textContent('#message')}`);
    }
  }
  // Eligibility results: answer the one required question the way each result needs.
  const answerWith = { 'brief-meets': 'Yes', 'brief-confirm': 'Not sure', 'brief-not-eligible': 'No' }[name];
  if (answerWith) {
    await page.locator('.q').first().getByText(answerWith, { exact: true }).click();
    const tick = await page.evaluate(() => { const c = document.querySelector('.q .choice:has(input:checked)'); return c ? getComputedStyle(c.querySelector('span'), '::after').content : null; });
    if (tick === null || tick === 'none') problems.push('the chosen answer shows no tick');
    await page.click('#see-result');
    const label = await page.evaluate(() => document.querySelector('#result .result-label')?.className ?? '');
    const expected = { 'brief-meets': 'meets', 'brief-confirm': 'need_to_confirm', 'brief-not-eligible': 'not_eligible' }[name];
    if (!label.includes(expected)) problems.push(`result was "${label}", expected ${expected}`);
  }
  if (name === 'brief') {
    await press('#library-toggle');
    if ((await page.getAttribute('#library-toggle', 'aria-pressed')) !== 'true' || (await page.textContent('#library-toggle')) !== 'Saved') problems.push('Save did not become Saved');
    if (await page.isHidden('#library-link')) problems.push('the link to the library did not appear after saving');
    await press('#library-toggle', 2);
    if ((await page.getAttribute('#library-toggle', 'aria-pressed')) !== 'false') problems.push('Remove (two presses) did not unsave');
    await press('#library-toggle'); // saved again, so the measured state is the saved one
  }
  if (name === 'brief-full') {
    await press('#library-toggle');
    if (await page.isHidden('#library-warning')) problems.push('the memory warning did not show when storage was full');
    if (/^Saved to your library/.test(await said())) problems.push('it claimed a save while storage was full');
  }
  if (name === 'board') {
    await press('#library-all-button');
    if (!/^Saved 5\./.test(await said())) problems.push(`Save all said: ${await said()}`);
    const kept = await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('opportunitykit:library') ?? '{}')).length);
    if (kept !== 5) problems.push(`Save all kept ${kept} entries, expected 5`);
  }
  if (name === 'library') {
    // (the order below is the page's own: dated soonest first, then undated in the order saved, then the expired group)
    const order = await page.evaluate(() => [...document.querySelectorAll('#library-list .board-title, #library-expired-list .board-title')].map((n) => n.textContent.slice(0, 12)));
    if (order.join('|') !== ['Lantern Hack', 'TTTTTTTTTTTT', 'Text only', 'Title not st', 'Expired one'].join('|')) problems.push(`unexpected order: ${order.join(' | ')}`);
    if (!(await page.textContent('body')).includes('1 of 2 documents ready')) problems.push('the documents-ready indicator is missing');
    await page.focus('#status-near-1');
    await page.selectOption('#status-near-1', 'applied'); // as a person picking a status from the list
    if (!(await page.evaluate(() => document.activeElement.id === 'status-near-1'))) problems.push('the focus moved away from the status list');
    if (!/Status of Lantern Hackathon \(fictional\) changed to /.test(await said())) problems.push(`status change was not announced: ${await said()}`);
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('opportunitykit:library'))['near-1'].status);
    if (stored === 'saved') problems.push('the status change was not stored');
    const remove = '#library-list .board-row:first-child button';
    await press(remove, 2);
    if ((await page.textContent(remove)) !== 'Undo: save it again') problems.push('Remove did not leave an undo');
    if (await page.evaluate(() => 'near-1' in JSON.parse(localStorage.getItem('opportunitykit:library')))) problems.push('Remove did not remove');
    await press(remove);
    if (!(await page.evaluate(() => 'near-1' in JSON.parse(localStorage.getItem('opportunitykit:library'))))) problems.push('Undo did not restore');
    await page.focus('#library-copy-button'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => /copied|shown below/.test(document.getElementById('library-status').textContent), null, { timeout: 3000 }).catch(() => problems.push('Copy gave no message'));
    if (!(await page.evaluate(() => document.activeElement.id === 'library-copy-button'))) problems.push('the focus moved away from Copy');
    const boxShown = await page.isVisible('#library-copy-text');
    console.log(`  copy: ${boxShown ? 'clipboard unavailable here, fallback text shown' : 'copied'}`);
  }
  // Draw the WhatsApp card (brief pages only) so its canvas is measured too.
  if (await page.$('#card-make')) await page.click('#card-make');
  // Set PW_SHOTS to a folder to keep a picture of every page at every width, and of the drawn card (for a person to look at).
  if (process.env.PW_SHOTS && name === 'brief' && await page.$('#card-canvas')) await (await page.$('#card-canvas')).screenshot({ path: join(process.env.PW_SHOTS, `card-${width}.png`) });
  if (process.env.PW_SHOTS) {
    // The eligibility pages are pictured from the result down; the rest from the top. Animations are paused for a still picture.
    if (answerWith) await page.evaluate(() => document.getElementById('result').scrollIntoView());
    const shot = answerWith ? { clip: await page.evaluate(() => { const r = document.getElementById('check-panel').getBoundingClientRect(); return { x: 0, y: r.top + scrollY, width: innerWidth, height: Math.min(r.height, 2400) }; }), fullPage: true } : { fullPage: true };
    await page.screenshot({ path: join(process.env.PW_SHOTS, `${name}-${width}.jpg`), type: 'jpeg', quality: 72, animations: 'disabled', ...shot });
  }
  const issues = await page.evaluate((width) => {
    const out = [];
    const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r, g, b, a }; };
    const lum = ({ r, g, b }) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const backdrop = (e) => { for (let n = e; n; n = n.parentElement) { const c = parse(getComputedStyle(n).backgroundColor); if (c && c.a > 0.5) return c; } return { r: 255, g: 255, b: 255 }; };
    const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !e.closest('[hidden]') && getComputedStyle(e).visibility !== 'hidden'; };
    const de = document.documentElement;
    if (de.scrollWidth > de.clientWidth) out.push(`horizontal overflow: the page is ${de.scrollWidth}px wide in a ${de.clientWidth}px window`);
    if (width <= 520 && parseFloat(getComputedStyle(document.body).fontSize) < 16) out.push('body text is under 16px on the phone');
    const seen = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode; const e = node.parentElement;
      if (!node.textContent.trim() || !shown(e) || e.closest('.sr-only')) continue;
      const cs = getComputedStyle(e); const size = parseFloat(cs.fontSize);
      const large = size >= 24 || (size >= 18.66 && parseInt(cs.fontWeight) >= 700);
      const cr = ratio(parse(cs.color), backdrop(e));
      const key = `${e.tagName}.${e.className}|${size}|${cr.toFixed(1)}`;
      if (seen.has(key)) continue; seen.add(key);
      if (size < 12) out.push(`text under 12px (${size}px): ${e.tagName}.${e.className} "${node.textContent.trim().slice(0, 30)}"`);
      if (cr < (large ? 3 : 4.5)) out.push(`low contrast ${cr.toFixed(2)}: ${e.tagName}.${e.className} "${node.textContent.trim().slice(0, 30)}"`);
    }
    for (const e of document.querySelectorAll('a, button, summary, label.choice, input[type="text"], select')) {
      if (!shown(e)) continue;
      if (e.tagName === 'A' && e.closest('p, li') && !e.classList.contains('btn')) continue; // a link inside a sentence is exempt
      const h = e.getBoundingClientRect().height;
      if (h < 43.5) out.push(`touch target ${h.toFixed(1)}px tall: ${e.tagName}.${e.className} "${(e.textContent || '').trim().slice(0, 24)}"`);
    }
    const card = document.getElementById('card-canvas');
    if (card && card.getBoundingClientRect().height > 0) {
      const r = card.getBoundingClientRect();
      if (r.width > width - 32) out.push(`card canvas is ${r.width.toFixed(0)}px wide on a ${width}px screen`);
      // Painted means more than the plain paper background is on the canvas.
      const ctx = card.getContext('2d');
      const data = ctx.getImageData(0, 0, card.width, card.height).data;
      let ink = 0;
      for (let i = 0; i < data.length; i += 4 * 97) if (data[i] < 200) ink++;
      if (ink < 200) out.push('card canvas is blank: the card was not drawn');
    }
    for (const e of document.querySelectorAll('textarea, input[type="text"], select, .btn.alt, .choice')) {
      if (!shown(e)) continue;
      const cs = getComputedStyle(e); const border = parse(cs.borderTopColor); const own = parse(cs.backgroundColor);
      const behind = ratio(border, backdrop(e.parentElement)); const inside = own && own.a > 0.5 ? ratio(border, own) : 21;
      // A filled button (lime on the dark share panel) is identified by its fill, not its border.
      const fillVsBehind = own && own.a > 0.5 ? ratio(own, backdrop(e.parentElement)) : 0;
      if (Math.max(behind, fillVsBehind) < 3 || inside < 3 && fillVsBehind < 3) out.push(`control boundary under 3:1: ${e.tagName}.${e.className}`);
    }
    return out;
  }, width);
  issues.push(...problems);
  console.log(`${name} @ ${width}px: ${issues.length ? '' : 'ok'}`);
  for (const i of issues) { console.log(`  FAIL ${i}`); failures++; }
  await context.close(); // many pages in one run: free each one's memory
}
await browser.close();
process.exit(failures ? 1 : 0);
