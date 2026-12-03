// "Check before you apply" signals, "Ask the organiser" questions and how they appear on the brief page. Plain code only:
// no AI, no database, nothing stored. Each test runs the real functions; none of them just reads the source text.
import { describe, expect, test } from 'bun:test';
import { renderBrief, renderLegacy, renderNotFound, renderRemoved, type BriefRow } from '../render';
import { checkSignals, MAX_SIGNALS, organiserQuestions, sentencesOf } from '../signals';
import { loadAnalysis, loadFields } from '../render';
import { mountQuestions, questionsMessage } from '../public/questions.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const F = (value: string | null, quote: string | null = null, status: 'verified' | 'unverified' | 'not_stated' = 'verified') => ({ value, quote, status });

/** Stored fields as the database holds them. Organisation is stated unless a test says otherwise. */
function storedFields(over: Record<string, unknown> = {}) {
  return {
    title: F('Lantern Hackathon', 'Lantern Hackathon'),
    organisation: F('Lantern Labs', 'Lantern Labs'),
    type: F('hackathon', 'hackathon'),
    deadline: F('12 December 2026', '12 December 2026'),
    application_link: F(null, null, 'not_stated'),
    ...over,
  };
}

const NOT_MENTIONED = { age: false, location_nationality: false, education: false, experience: false };

/** Stored eligibility data, in the shape the extraction saves. */
function storedAnalysis(over: Record<string, unknown> = {}) {
  return { rules: [], documents: [], fees: { value: null, quote: null, status: 'not_stated' }, unstated: NOT_MENTIONED, ...over };
}

function brief(text: string, fields: Record<string, unknown>, analysis: Record<string, unknown> | null, id = 'abc123'): BriefRow {
  return {
    id,
    original_text: text,
    fields_json: JSON.stringify(fields),
    analysis_json: analysis === null ? null : JSON.stringify(analysis),
    format_version: analysis === null ? 1 : 2,
    created_at: '2026-12-01T10:00:00Z',
  };
}

const signalsOf = (text: string, fields = storedFields()) => checkSignals(text, loadFields(JSON.stringify(fields)));
const idsOf = (text: string, fields = storedFields()) => signalsOf(text, fields).map((s) => s.id);

describe('signals: each pattern fires on a matching sentence, and returns that exact sentence', () => {
  const FIRES: [string, string, string][] = [
    ['payment', 'payment', 'Pay a registration fee of $20 to confirm your slot.'],
    ['payment', 'payment', 'Send N5,000 to the account below.'],
    ['payment', 'payment', 'No application fee, but you must pay a $20 processing fee.'],
    ['sensitive', 'sensitive', 'Send your BVN to apply.'],
    ['sensitive', 'sensitive', 'Enter your ATM card PIN on the form.'],
    ['pressure', 'pressure', 'Limited slots, act now!'],
    ['guarantee', 'guarantee', 'Guaranteed admission for all.'],
    ['guarantee', 'guarantee', 'Our method has 100% success.'],
  ];
  for (const [id, , sentence] of FIRES) {
    test(`"${sentence}" fires ${id} and quotes exactly that sentence`, () => {
      const text = `Open to students. ${sentence} Apply by 12 December 2026.`;
      const found = signalsOf(text).find((s) => s.id === id);
      expect(found).toBeDefined();
      expect(found!.quote).toBe(sentence);
      expect(text.includes(found!.quote!)).toBe(true);
    });
  }
});

describe('signals: negation applies only to the phrase it governs, in the same sentence', () => {
  const QUIET = [
    'No application fee.',
    'Registration is completely free.',
    'Applicants are not required to pay.',
    'Do not send money.',
    'No payment is necessary.',
    'It is free to apply.',
    'We will never ask for your BVN.',
    'We will not hurry you.',
  ];
  for (const sentence of QUIET) {
    test(`"${sentence}" does not fire`, () => {
      expect(idsOf(sentence)).toEqual([]);
    });
  }

  test('a genuine request in the same sentence still fires, even with a negation before it', () => {
    const found = signalsOf('No application fee, but you must pay a $20 processing fee.').find((s) => s.id === 'payment');
    expect(found?.quote).toBe('No application fee, but you must pay a $20 processing fee.');
  });

  test('a negation in one clause does not cancel a genuine request in the next clause', () => {
    const text = 'Do not share your password; you must send your BVN to apply.';
    expect(idsOf(text).sort()).toEqual(['sensitive']);
  });

  test('"never" cancels a warning about sensitive details, not the sentence around it', () => {
    expect(idsOf('We will never ask for your BVN. Pay a registration fee to apply.')).toEqual(['payment']);
  });
});

describe('signals: contact only through a chat app or a personal email', () => {
  test('a portal plus a Gmail contact does not fire', () => {
    expect(idsOf('Apply at https://example.org/apply. Questions to help@gmail.com.')).toEqual([]);
  });
  test('WhatsApp as the only way to apply fires, and quotes the sentence that names it', () => {
    const found = signalsOf('Apply via WhatsApp on +2348012345678.').find((s) => s.id === 'chat-only');
    expect(found?.quote).toBe('Apply via WhatsApp on +2348012345678.');
  });
  test('Telegram as the only contact method fires', () => {
    expect(idsOf('Contact @lanternbot on Telegram to apply.')).toEqual(['chat-only']);
  });
  test('an official organisational e-mail does not fire', () => {
    expect(idsOf('Email apply@lantern.org to apply.')).toEqual([]);
  });
  test('an announcement that states no channel at all does not fire', () => {
    expect(idsOf('Open to university students in the region.')).toEqual([]);
  });
  test('a free e-mail address with no other channel fires', () => {
    expect(idsOf('Questions? Email help@gmail.com.')).toEqual(['chat-only']);
  });
});

describe('signals: link shortener, raw IP address and missing organiser', () => {
  const linkFields = (value: string) => storedFields({ application_link: F(value, value, 'verified') });
  test('a shortened application link fires and quotes the sentence with the link', () => {
    const text = 'Open to students. Apply here: https://bit.ly/lantern-apply today.';
    const found = signalsOf(text, linkFields('https://bit.ly/lantern-apply')).find((s) => s.id === 'link');
    expect(found?.quote).toBe('Apply here: https://bit.ly/lantern-apply today.');
  });
  test('a raw IP address link fires', () => {
    expect(idsOf('Apply at http://203.0.113.5/apply now.', linkFields('http://203.0.113.5/apply'))).toEqual(['link']);
  });
  test('an ordinary https link does not fire', () => {
    expect(idsOf('Apply at https://example.org/apply now.', linkFields('https://example.org/apply'))).toEqual([]);
  });
  test('a link that is not in the announcement is not quoted, so no link signal', () => {
    expect(idsOf('Open to students.', linkFields('https://bit.ly/lantern-apply'))).toEqual([]);
  });
  test('no organiser named shows the explanation and never a quotation', () => {
    const found = signalsOf('Open to students.', storedFields({ organisation: F(null, null, 'not_stated') }));
    expect(found).toHaveLength(1);
    expect(found[0].id).toBe('no-organiser');
    expect(found[0].note).toBe('No organiser was named in the announcement.');
    expect('quote' in found[0]).toBe(false);
  });
  test('on the page, the no-organiser explanation is not inside a quotation', () => {
    const html = renderBrief(brief('Open to students. Apply on the portal.', storedFields({ organisation: F(null, null, 'not_stated') }), storedAnalysis()));
    expect(html).toContain('No organiser was named in the announcement.');
    expect(html).not.toMatch(/<blockquote[^>]*>\s*No organiser was named/);
  });
});

describe('signals: pure, capped and in a fixed order', () => {
  test('the cap is six and the order is fixed', () => {
    const text = 'Pay a registration fee of $20. Send your BVN. Limited slots, act now! Guaranteed admission for all. Apply via WhatsApp.';
    const found = signalsOf(text, storedFields({ organisation: F(null, null, 'not_stated') }));
    expect(found.length).toBeLessThanOrEqual(MAX_SIGNALS);
    expect(found.map((s) => s.id)).toEqual(['payment', 'sensitive', 'pressure', 'guarantee', 'chat-only', 'no-organiser']);
  });

  test('checking signals never changes the stored brief data', () => {
    const fields = storedFields({ organisation: F(null, null, 'not_stated') });
    const analysis = storedAnalysis();
    const text = 'Pay a registration fee of $20. Send your BVN.';
    const before = JSON.stringify([text, fields, analysis]);
    renderBrief(brief(text, fields, analysis));
    signalsOf(text, fields);
    expect(JSON.stringify([text, fields, analysis])).toBe(before);
  });

  test('sentence splitting returns exact substrings of the original text', () => {
    const text = 'First sentence here.  Second one!\nThird line?';
    for (const s of sentencesOf(text)) expect(text.includes(s)).toBe(true);
    expect(sentencesOf(text)).toEqual(['First sentence here.', 'Second one!', 'Third line?']);
  });
});

describe('ask the organiser: one question for each item the brief marks as not stated', () => {
  const cases: [string, Record<string, unknown>, Record<string, unknown>, string][] = [
    ['age', {}, { unstated: { ...NOT_MENTIONED, age: true } }, 'Is there an age requirement?'],
    ['location', {}, { unstated: { ...NOT_MENTIONED, location_nationality: true } }, 'Is this open to applicants from my country or location?'],
    ['education', {}, { unstated: { ...NOT_MENTIONED, education: true } }, 'What level of education is required?'],
    ['experience', {}, { unstated: { ...NOT_MENTIONED, experience: true } }, 'Is any experience required?'],
    ['deadline', { deadline: F(null, null, 'not_stated') }, {}, 'What is the deadline, including the time zone?'],
    ['fee', {}, { fees: { value: null, quote: null, status: 'not_stated' } }, 'Is there any fee to apply?'],
    ['documents', {}, { documents: [] }, 'Which documents do I need to submit?'],
    ['organisation', { organisation: F(null, null, 'not_stated') }, {}, 'Who is organising this opportunity?'],
    ['link', { application_link: F(null, null, 'not_stated') }, {}, 'Where do I apply?'],
  ];
  for (const [name, fieldOver, analysisOver, question] of cases) {
    test(`the ${name} item produces its question`, () => {
      // Everything else is stated, so the one question under test is the only one.
      const fields = loadFields(JSON.stringify(storedFields({ application_link: F('https://example.org/apply', 'https://example.org/apply'), ...fieldOver })));
      const analysis = loadAnalysis(JSON.stringify(storedAnalysis({ documents: [{ name: 'CV', quote: 'Submit a CV.', status: 'verified' }], fees: { value: '$10 fee', quote: 'There is a $10 fee.', status: 'verified' }, ...analysisOver })));
      expect(organiserQuestions(analysis, fields).map((q) => q.text)).toEqual([question]);
    });
  }

  test('stated items produce no question', () => {
    const fields = loadFields(JSON.stringify(storedFields({ application_link: F('https://example.org/apply', 'https://example.org/apply') })));
    const analysis = loadAnalysis(JSON.stringify(storedAnalysis({ documents: [{ name: 'CV', quote: 'Submit a CV.', status: 'verified' }], fees: { value: '$10 fee', quote: 'There is a $10 fee.', status: 'verified' } })));
    expect(organiserQuestions(analysis, fields)).toEqual([]);
  });
});

describe('ask the organiser: the copied message', () => {
  test('names the opportunity on the first line, then the questions as a numbered list', () => {
    expect(questionsMessage('Lantern Hackathon', ['Is there an age requirement?', 'Where do I apply?'])).toBe(
      'Questions about Lantern Hackathon:\n1. Is there an age requirement?\n2. Where do I apply?',
    );
  });
  test('without a title, the first line still says what the questions are about', () => {
    expect(questionsMessage(null, ['Where do I apply?'])).toBe('Questions about this opportunity:\n1. Where do I apply?');
  });
});

describe('ask the organiser: the copy button in the browser', () => {
  /** A small stand-in for the page elements the copy button uses. */
  function harness(navigator: Record<string, unknown>) {
    const el = (extra: Record<string, unknown> = {}): any => ({
      hidden: true, value: '', textContent: '', dataset: {}, selected: false, listeners: {} as Record<string, () => unknown>,
      addEventListener(type: string, fn: () => unknown) { this.listeners[type] = fn; },
      focus() {}, select() { this.selected = true; }, ...extra,
    });
    const items = [el({ textContent: 'Is there an age requirement?' }), el({ textContent: 'Where do I apply?' })];
    const parts: Record<string, any> = {
      organiser: el({ dataset: { title: 'Lantern Hackathon' } }),
      'organiser-copy': el(), 'organiser-status': el(), 'organiser-text': el(),
    };
    const doc = { getElementById: (id: string) => parts[id], querySelectorAll: () => items };
    mountQuestions(doc, { navigator });
    return parts;
  }
  const MESSAGE = 'Questions about Lantern Hackathon:\n1. Is there an age requirement?\n2. Where do I apply?';

  test('copies the message and confirms it on the page', async () => {
    let written = '';
    const parts = harness({ clipboard: { writeText: async (t: string) => { written = t; } } });
    await parts['organiser-copy'].listeners.click();
    expect(written).toBe(MESSAGE);
    expect(parts['organiser-status'].textContent).toMatch(/^Copied/);
    expect(parts['organiser-text'].hidden).toBe(true);
  });

  test('with no clipboard, the message is shown in a box that is selected for copying', async () => {
    const parts = harness({});
    await parts['organiser-copy'].listeners.click();
    expect(parts['organiser-text'].hidden).toBe(false);
    expect(parts['organiser-text'].value).toBe(MESSAGE);
    expect(parts['organiser-text'].selected).toBe(true);
    expect(parts['organiser-status'].textContent).toMatch(/^Could not copy/);
  });

  test('a clipboard that refuses also falls back to the selectable text', async () => {
    const parts = harness({ clipboard: { writeText: async () => { throw new Error('denied'); } } });
    await parts['organiser-copy'].listeners.click();
    expect(parts['organiser-text'].hidden).toBe(false);
    expect(parts['organiser-text'].value).toBe(MESSAGE);
  });
});

describe('brief page: the new sections, their place and their rules', () => {
  const text = 'Open to students. Pay a registration fee of $20 to confirm your slot. Submit a CV.';
  const fields = storedFields({ application_link: F('https://example.org/apply', 'https://example.org/apply') });
  const analysis = storedAnalysis({
    documents: [{ name: 'CV', quote: 'Submit a CV.', status: 'verified' }],
    fees: { value: '$20 registration fee', quote: 'Pay a registration fee of $20 to confirm your slot.', status: 'verified' },
    unstated: { ...NOT_MENTIONED, age: true },
  });
  const html = renderBrief(brief(text, fields, analysis));

  test('the signals and questions appear after the fee warning and before the document checklist', () => {
    const at = (s: string) => html.indexOf(s);
    expect(at('id="f-fees"')).toBeGreaterThan(-1);
    expect(at('id="signals"')).toBeGreaterThan(at('id="f-fees"'));
    expect(at('id="organiser"')).toBeGreaterThan(at('id="signals"'));
    expect(at('id="f-documents"')).toBeGreaterThan(at('id="organiser"'));
  });

  test('the signals section has the required heading and the required caveat', () => {
    expect(html).toContain('<h2 class="label" id="f-signals">Check before you apply</h2>');
    expect(html).toContain('These are signals found in the announcement. They are not proof that anything is wrong, and some real opportunities have them. Check the original source.');
  });

  test('the quotation is shown as plain, escaped text and is labelled as coming from the announcement', () => {
    expect(html).toContain('<p class="signal-source">From the announcement</p>');
    expect(html).toContain('<blockquote class="signal-quote">Pay a registration fee of $20 to confirm your slot.</blockquote>');
  });

  test('the organiser section lists the questions in order and has a copy button', () => {
    expect(html).toContain('<ol class="organiser-list" id="organiser-list"><li>Is there an age requirement?</li></ol>');
    expect(html).toContain('id="organiser-copy"');
  });

  test('quoted text is escaped, never written as markup', () => {
    const hostile = 'Pay a registration fee <b>now</b> to <img src=x onerror=alert(1)> apply.';
    const out = renderBrief(brief(hostile, fields, analysis));
    expect(out).toContain('&lt;b&gt;now&lt;/b&gt;');
    expect(out).not.toContain('<b>now</b>');
    expect(out).not.toContain('<img src=x');
  });

  test('a brief with no signals shows no section and no "safe" wording', () => {
    const quiet = renderBrief(brief('Open to students. Apply on the portal.', storedFields(), storedAnalysis()));
    expect(quiet).not.toContain('id="signals"');
    expect(quiet).not.toMatch(/\bsafe\b|no problems|all clear|looks fine|no signals/i);
  });

  test('a brief with every question answered shows no organiser section', () => {
    const complete = renderBrief(brief('Open to students. Apply at https://example.org/apply.', storedFields({ application_link: F('https://example.org/apply', 'https://example.org/apply') }), storedAnalysis({ documents: [{ name: 'CV', quote: 'Submit a CV.', status: 'verified' }], fees: { value: '$10 fee', quote: 'There is a $10 fee.', status: 'verified' } })));
    expect(complete).not.toContain('id="organiser"');
  });

  test('an older brief with no eligibility data omits both sections and still renders', () => {
    const older = renderBrief(brief(text, fields, null));
    expect(older).not.toContain('id="signals"');
    expect(older).not.toContain('id="organiser"');
    expect(older).toContain('Eligibility check isn');
  });

  test('the word "scam" never appears on any page', () => {
    const pages = [
      html,
      renderBrief(brief('Pay a registration fee of $20.', fields, analysis)),
      renderBrief(brief(text, fields, null)),
      renderLegacy({ id: 'x', title: 'Old', deadline: '1 Jan 2026', deadline_quote: null, created_at: '2025-01-01' }),
      renderRemoved(),
      renderNotFound(),
      readFileSync(join(ROOT, 'public', 'index.html'), 'utf8'),
      readFileSync(join(ROOT, 'public', 'workspace.html'), 'utf8'),
    ];
    for (const page of pages) expect(page).not.toMatch(/scam/i);
  });

  test('the signal and question code is also free of the word "scam"', () => {
    for (const file of ['signals.ts', 'public/questions.js', 'public/card.js']) {
      expect(readFileSync(join(ROOT, file), 'utf8')).not.toMatch(/scam/i);
    }
  });
});
