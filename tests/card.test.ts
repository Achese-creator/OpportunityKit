// The WhatsApp image card: its layout (a pure function, run here with a fake text measure, no canvas), the address it prints,
// and what data it is allowed to receive. The browser check (tests/browser-check.mjs) draws it for real.
import { describe, expect, test } from 'bun:test';
import { cardData, renderBrief, type BriefRow } from '../render';
import { loadAnalysis, loadFields } from '../render';
import { CARD_HEIGHT, CARD_WIDTH, deadlinePassed, describeCard, fitText, layoutCard, truncateLine, wrapLines } from '../public/card.js';
import { parseHtml } from './fake-dom';

// A stand-in for canvas measureText: each character is 0.55 of the font size. The layout only needs a width, so this is enough.
const measure = (text: string, font: string) => Array.from(text).length * Number(/(\d+)px/.exec(font)![1]) * 0.55;
const TEXT_WIDTH = CARD_WIDTH - 2 * 96;
const TODAY = { y: 2026, m: 12, d: 3 };

const F = (value: string | null, quote: string | null = null, status: 'verified' | 'unverified' | 'not_stated' = 'verified') => ({ value, quote, status });
const NOT_MENTIONED = { age: false, location_nationality: false, education: false, experience: false };
const rule = (requirement: string, o: Record<string, unknown> = {}) => ({
  id: requirement.replace(/\W+/g, '-').toLowerCase(), requirement, question: `Do you meet: ${requirement}?`, quote: requirement,
  mandatory: true, ambiguous: false, passing_answer: 'yes', any_group: null, status: 'verified', ...o,
});

function storedFields(over: Record<string, unknown> = {}) {
  return {
    title: F('Lantern Hackathon', 'Lantern Hackathon'), organisation: F('Lantern Labs', 'Lantern Labs'), type: F('hackathon', 'hackathon'),
    deadline: F('12 December 2026', '12 December 2026'), application_link: F(null, null, 'not_stated'), ...over,
  };
}

function brief(id: string, fields: Record<string, unknown>, analysis: Record<string, unknown> | null, text = 'Open to students.'): BriefRow {
  return {
    id, original_text: text, fields_json: JSON.stringify(fields),
    analysis_json: analysis === null ? null : JSON.stringify(analysis), format_version: analysis === null ? 1 : 2, created_at: '2026-12-01T10:00:00Z',
  };
}

/** The data-card attribute of the share section, decoded back to the object the browser receives. */
function cardFromPage(html: string): Record<string, unknown> {
  const raw = /data-card="([^"]*)"/.exec(html)![1];
  const decoded = raw.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return JSON.parse(decoded);
}

const base = { briefId: 'abc123', title: 'Lantern Hackathon', organisation: 'Lantern Labs', type: 'hackathon', deadline: '12 December 2026', deadlineStatus: 'verified', requirements: ['University student'], moreRequirements: 0, url: 'https://example.test/r/abc123' };
const layout = (over: Record<string, unknown> = {}, today = TODAY) => layoutCard({ ...base, ...over } as any, measure, today);
const textsOf = (l: { items: { text: string }[] }) => l.items.map((i) => i.text);

describe('card: the address is the configured public address plus the brief path', () => {
  test('the card prints the configured base URL and brief path, and the page hands the same address to the card', () => {
    const fields = loadFields(JSON.stringify(storedFields()));
    const card = cardData(fields, null, 'abc123', 'https://a.example.test/r/abc123');
    expect(layout({ url: card.url }).addressLines.join('')).toBe('https://a.example.test/r/abc123');
    const html = renderBrief(brief('abc123', storedFields(), null), 'https://a.example.test');
    expect(cardFromPage(html).url).toBe('https://a.example.test/r/abc123');
  });

  test('a different configured base URL changes the address on the card', () => {
    const html = renderBrief(brief('abc123', storedFields(), null), 'https://b.example.test');
    expect(cardFromPage(html).url).toBe('https://b.example.test/r/abc123');
    expect(cardFromPage(html).url).not.toContain('a.example.test');
  });

  test('with no configured base URL, the card has no address and nothing is read from the browser location', () => {
    const html = renderBrief(brief('abc123', storedFields(), null), null);
    expect(cardFromPage(html).url).toBeNull();
    expect(layout({ url: null }).addressLines).toEqual([]);
  });

  test('a very long address breaks between characters and is never cut', () => {
    const url = `https://example.test/r/${'x'.repeat(200)}`;
    const l = layout({ url });
    expect(l.addressLines.join('')).toBe(url);
    for (const i of l.items) expect(measure(i.text, i.font)).toBeLessThanOrEqual(TEXT_WIDTH + 0.01);
  });
});

describe('card: layout', () => {
  test('a long title wraps and no line is wider than the card text width', () => {
    const l = layout({ title: 'A very long opportunity title that keeps going and going for the whole card and beyond it '.repeat(2) });
    const titleItems = l.items.filter((i) => i.font.startsWith('700 84px') || i.font.startsWith('700 72px') || i.font.startsWith('700 62px') || i.font.startsWith('700 52px') || i.font.startsWith('700 44px'));
    expect(titleItems.length).toBeGreaterThan(1);
    for (const i of l.items) expect(measure(i.text, i.font)).toBeLessThanOrEqual(TEXT_WIDTH + 0.01);
    expect(l.fits).toBe(true);
  });

  test('a very long word never overflows the card', () => {
    const l = layout({ title: 'Supercalifragilisticexpialidocious'.repeat(8) });
    for (const i of l.items) expect(measure(i.text, i.font)).toBeLessThanOrEqual(TEXT_WIDTH + 0.01);
  });

  test('a title that is too long is cut only as a last resort, and then ends in "..."', () => {
    const l = layout({ title: 'word '.repeat(200) });
    expect(textsOf(l).some((t) => t.endsWith('...'))).toBe(true);
    expect(l.fits).toBe(true);
  });

  test('the deadline is never cut, however long it is', () => {
    const deadline = 'Applications close on the twelfth of December in the year two thousand and twenty six at five in the evening local time for everyone';
    const l = layout({ deadline });
    // The deadline's lines are the bold lines between the "Deadline" label and "Who can apply", so the brand line is left out.
    const deadlineLines = l.items.filter((i) => i.font.startsWith('700') && i.text !== 'OpportunityKit' && ![84, 72, 62, 52, 44, 30].some((s) => i.font.startsWith(`700 ${s}px`)));
    expect(deadlineLines.map((i) => i.text).join(' ')).toBe(deadline);
    expect(textsOf(l).join(' ')).not.toMatch(/\.\.\.$/m);
  });

  test('an unverified deadline is marked "Unverified" beside its label', () => {
    const marked = layout({ deadlineStatus: 'unverified' });
    expect(textsOf(marked)).toContain('Unverified');
    const label = marked.items.find((i) => i.text === 'Deadline')!;
    const badge = marked.items.find((i) => i.text === 'Unverified')!;
    expect(badge.y).toBe(label.y);
    expect(badge.x).toBeGreaterThan(label.x);
    expect(textsOf(layout({ deadlineStatus: 'verified' }))).not.toContain('Unverified');
  });

  test('up to three requirements are shown, then "and N more"', () => {
    const requirements = ['University student', 'Aged 18 or over', 'Based in Lagos', 'Can code', 'Has a laptop'];
    const card = { ...base, requirements: requirements.slice(0, 3), moreRequirements: 2 };
    const texts = textsOf(layoutCard(card as any, measure, TODAY));
    expect(texts.filter((t) => t.startsWith('• '))).toHaveLength(3);
    expect(texts).toContain('and 2 more');
    expect(texts.join('\n')).not.toContain('Has a laptop');
  });

  test('requirements from the page: only mandatory, verified ones, at most three', () => {
    const analysis = loadAnalysis(JSON.stringify({
      rules: [rule('A'), rule('B'), rule('C'), rule('D'), rule('E', { status: 'unverified' }), rule('F', { mandatory: false })],
      documents: [], fees: { value: null, quote: null, status: 'not_stated' }, unstated: NOT_MENTIONED,
    }));
    const card = cardData(loadFields(JSON.stringify(storedFields())), analysis, 'abc123', null);
    expect(card.requirements).toEqual(['A', 'B', 'C']);
    expect(card.moreRequirements).toBe(1);
  });

  test('an older brief without eligibility data has no requirements block at all', () => {
    const card = cardData(loadFields(JSON.stringify(storedFields())), null, 'abc123', null);
    expect(card.requirements).toBeNull();
    expect(textsOf(layoutCard(card as any, measure, TODAY))).not.toContain('Who can apply');
  });

  test('not-stated wording: organisation and deadline and type', () => {
    const texts = textsOf(layout({ organisation: null, deadline: null, type: null, requirements: [] }));
    expect(texts).toContain('Organisation not stated');
    expect(texts).toContain('Deadline not stated');
    expect(texts).toContain('Type not stated');
    expect(texts).toContain('See the brief for the requirements.');
  });

  test('a passed deadline says "Deadline passed"; a future one does not; an unclear one is never called passed', () => {
    expect(textsOf(layout({ deadline: '1 December 2026' }))).toContain('Deadline passed');
    expect(textsOf(layout({ deadline: '20 December 2026' }))).not.toContain('Deadline passed');
    expect(textsOf(layout({ deadline: '12/01/2026' }))).not.toContain('Deadline passed');
    expect(deadlinePassed('1 December 2026', TODAY)).toBe(true);
    expect(deadlinePassed('3 December 2026', TODAY)).toBe(false);
  });

  test('a long deadline that cannot fit makes the card refuse to draw, rather than cutting it', () => {
    const l = layout({ deadline: 'Closing date to be confirmed by the organisers after review. '.repeat(40) });
    expect(l.fits).toBe(false);
  });

  test('a normal card fits inside the canvas height', () => {
    const l = layout();
    expect(l.fits).toBe(true);
    for (const i of l.items) expect(i.y).toBeLessThan(CARD_HEIGHT);
  });

  test('the card has no eligibility answers, results or personal data', () => {
    const analysis = loadAnalysis(JSON.stringify({ rules: [rule('A')], documents: [], fees: { value: null, quote: null, status: 'not_stated' }, unstated: NOT_MENTIONED }));
    const card = cardData(loadFields(JSON.stringify(storedFields())), analysis, 'abc123', 'https://example.test/r/abc123');
    expect(Object.keys(card).sort()).toEqual(['briefId', 'deadline', 'deadlineStatus', 'moreRequirements', 'organisation', 'requirements', 'title', 'type', 'url']);
    const json = JSON.stringify(card);
    expect(json).not.toMatch(/answer|result|passing|yes|no_|personal/i);
  });

  test('the screen-reader description matches what the card shows', () => {
    const text = describeCard({ ...base, deadlineStatus: 'unverified' } as any, false);
    expect(text).toContain('WhatsApp card for Lantern Hackathon.');
    expect(text).toContain('Deadline: 12 December 2026 (unverified).');
    expect(text).toContain('Address: https://example.test/r/abc123');
    expect(describeCard({ ...base, deadline: '1 December 2026' } as any, true)).toContain('Deadline passed:');
  });
});

describe('card: text helpers', () => {
  test('wrapLines keeps every character of the text, in order', () => {
    const text = 'one two three four five six seven eight nine ten';
    expect(wrapLines(text, 80, '400 20px x', measure).join(' ')).toBe(text);
  });
  test('truncateLine adds "..." and fits the width', () => {
    const t = truncateLine('a very long line of text that will not fit', 120, '400 20px x', measure);
    expect(t.endsWith('...')).toBe(true);
    expect(measure(t, '400 20px x')).toBeLessThanOrEqual(120);
  });
  test('fitText picks the largest size that fits and reports it', () => {
    expect(fitText('Short', { sizes: [84, 40], maxLines: 1, truncate: true }, measure).font).toBe('400 84px "Segoe UI", system-ui, -apple-system, Roboto, Helvetica, Arial, sans-serif');
  });
});

describe('card: the page', () => {
  test('the share section carries the card button, the picture and its buttons, hidden until drawn', () => {
    const html = renderBrief(brief('abc123', storedFields(), null), 'https://example.test');
    expect(html).toContain('id="card-make"');
    expect(html).toContain('Make a card for WhatsApp');
    expect(html).toContain('<canvas id="card-canvas" class="card-canvas" width="1080" height="1350"');
    expect(html).toContain('<div id="card-out" class="card-out" hidden>');
    expect(html).toContain('id="card-share"');
    expect(html).toContain('id="card-download"');
  });

  test('the card is inside the share section, after the WhatsApp link', () => {
    const html = renderBrief(brief('abc123', storedFields(), null), 'https://example.test');
    const share = html.indexOf('class="share"');
    expect(html.indexOf('id="card-make"')).toBeGreaterThan(html.indexOf('id="whatsapp"', share));
    expect(html.indexOf('id="card-make"')).toBeLessThan(html.indexOf('</section>', share));
  });

  test('the brief page loads the two new scripts, and no inline script is added', () => {
    const html = renderBrief(brief('abc123', storedFields(), null), 'https://example.test');
    expect(html).not.toMatch(/<script(?![^>]*src=)/);
    expect(parseHtml(html).querySelector('#card-make')).toBeTruthy();
  });

  test('the card and the browser helpers import without a page (they touch the page only when mounted)', async () => {
    const card = await import('../public/card.js');
    const questions = await import('../public/questions.js');
    expect(typeof card.layoutCard).toBe('function');
    expect(typeof questions.questionsMessage).toBe('function');
  });
});
