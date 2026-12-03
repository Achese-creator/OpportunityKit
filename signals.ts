// "Check before you apply" signals and "Ask the organiser" questions. Plain code, no AI. Both are read only from the original
// announcement text and the stored brief fields, and neither changes anything stored. A signal is a pattern found in the
// announcement. It is not proof that anything is wrong, and the page says so.
import { checkLink, type Analysis, type StoredFields } from './extract';

export type Signal = { id: string; title: string; check: string; quote?: string; note?: string };
export type Question = { id: string; text: string };

/** The page never shows more than this many signals. They are kept in the order below, so the last ones are the ones dropped. */
export const MAX_SIGNALS = 6;

// ---- Patterns. Kept here, in plain constants, so they are easy to read and to extend.

/**
 * Words that can cancel a pattern. A cancel applies only when the cue governs the same phrase in the same sentence,
 * with no comma, semicolon, colon or "but" in between (see negatedBy). So "No application fee, but you must pay a $20
 * processing fee" cancels the first fee and still flags the second.
 */
const NEGATION_CUES = String.raw`no|not|never|don'?t|do\s+not|without|won'?t|will\s+not|need\s+not|needn'?t|free|nothing`;

const PAYMENT_TERMS = String.raw`\b(?:registration|processing|application)\s+fees?\b|\bpay\s+to\s+(?:apply|register|confirm|secure|join)\b|\bsend\s+(?:money|funds|cash|payment)\b|\bsend\s+(?:(?:NGN|USD|GBP|EUR|GHS|KES|ZAR)\s?|[$£€₦]\s?|N(?=\d))\d|\b(?:bank|money)\s+transfers?\b|\btransfers?\s+(?:the\s+|your\s+)?(?:fee|money|funds|payment|amount)s?\b|\b(?:security\s+|refundable\s+|application\s+)?deposits?\b`;
// An amount of money counts as a payment request only in a sentence that is about applying.
const AMOUNT_TERMS = String.raw`(?:(?:NGN|USD|GBP|EUR|GHS|KES|ZAR)\s?|[$£€₦]\s?|\bN(?=\d))\d[\d,.]*`;
const APPLY_CONTEXT = /\b(?:appl(?:y|ying|ication)|applicants?|register|registration|submit|confirm|slots?|enrol|enroll|admission|processing)\b/i;
const SENSITIVE_TERMS = String.raw`\bBVN\b|\bbank\s+verification\s+number\b|\bbank\s+account\s+(?:number|details|no\.?)\b|\baccount\s+number\b|\b(?:ATM|card|debit|bank)\s+PIN\b|\bcard\s+number\b|\bOTP\b|\bone[-\s]time\s+(?:password|passcode|code)\b|\bpasswords?\b`;
const PRESSURE_TERMS = String.raw`\blimited\s+(?:slots?|spots?|places?|seats?)\b|\bact\s+now\b|\bhurry\b|\blast\s+chance\b|\bfirst[-\s]come,?\s+first[-\s]served\b|\bapply\s+immediately\b`;
const GUARANTEE_TERMS = String.raw`\bguaranteed\s+(?:admission|job|visa|scholarship)\b|\b100\s?%\s*success\b`;

const CHAT_APP = /\bwhats\s?app\b|\btelegram\b|\bwa\.me\b|\bt\.me\//i;
const FREE_EMAIL = /@(?:gmail|yahoo|outlook|hotmail)\.[a-z]{2,}(?:\.[a-z]{2})?\b/i;
const ORG_EMAIL = /[\w.+-]+@(?!(?:gmail|yahoo|outlook|hotmail)\.)[\w-]+(?:\.[\w-]+)+/i;
const EMAIL_WORD = /\be-?mail\b/i;
// Any other way to apply or get in touch: a portal, a form, a link, a phone call, or an e-mail at an organisation.
const OTHER_CHANNEL = /\b(?:portal|form|website|apply\s+online|online\s+application|submit\s+online|call\s+(?:us|me|the|on)|phone|telephone|sms)\b|https?:\/\/|\bwww\./i;

const SHORTENERS = ['bit.ly', 'tinyurl.com', 't.co', 'cutt.ly', 'rb.gy', 'is.gd', 'ow.ly', 'shorturl.at'];

// ---- Matching

/** Splits text into sentences. Each piece is an exact substring of the original (only surrounding spaces are removed). */
export function sentencesOf(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s !== '');
}

/** A pattern that cancels a term when a negation cue governs that term in the same sentence. */
const negatedBy = (term: string): RegExp =>
  new RegExp(String.raw`\b(?:${NEGATION_CUES})\b(?:\s+(?!but\b)[^\s,;:]+){0,3}?\s+(?:${term})`, 'gi');

type Rule = { term: string; requires?: RegExp };

/** True when a term matches the sentence and no negation covers that very match. */
function unnegated(sentence: string, term: string): boolean {
  const cancelled = [...sentence.matchAll(negatedBy(term))].map((m) => [m.index, m.index + m[0].length]);
  return [...sentence.matchAll(new RegExp(`(?:${term})`, 'gi'))].some((m) => {
    const start = m.index;
    const end = m.index + m[0].length;
    return !cancelled.some(([s, e]) => s <= start && e >= end);
  });
}

const matchesRules = (sentence: string, rules: Rule[]): boolean =>
  rules.some((r) => (!r.requires || r.requires.test(sentence)) && unnegated(sentence, r.term));

const PATTERN_SIGNALS: { id: string; title: string; check: string; rules: Rule[] }[] = [
  { id: 'payment', title: 'Payment requested', check: 'Check whether you have to pay anything to apply, and where the announcement says so.',
    rules: [{ term: PAYMENT_TERMS }, { term: AMOUNT_TERMS, requires: APPLY_CONTEXT }] },
  { id: 'sensitive', title: 'Sensitive details requested', check: 'Check why banking or login details are being asked for before you share anything.',
    rules: [{ term: SENSITIVE_TERMS }] },
  { id: 'pressure', title: 'Pressure to act quickly', check: 'Check the deadline and the official source before you rush into applying.',
    rules: [{ term: PRESSURE_TERMS }] },
  { id: 'guarantee', title: 'Guaranteed outcome', check: 'Check how any guarantee is backed up before you rely on it.',
    rules: [{ term: GUARANTEE_TERMS }] },
];

/** Contact only through a chat app or a free personal e-mail: every stated way to apply or get in touch is one of those. */
function chatOnlySignal(text: string, fields: StoredFields, sentences: string[]): Signal | null {
  if (!CHAT_APP.test(text) && !FREE_EMAIL.test(text)) return null;
  const otherChannel = OTHER_CHANNEL.test(text) || ORG_EMAIL.test(text) || (EMAIL_WORD.test(text) && !FREE_EMAIL.test(text)) || fields.application_link.value !== null;
  if (otherChannel) return null;
  const quote = sentences.find((s) => CHAT_APP.test(s) || FREE_EMAIL.test(s));
  return quote ? { id: 'chat-only', title: 'Contact only through a chat app or personal email', check: 'Check that the organiser can also be reached through an official channel.', quote } : null;
}

/** A link shortener or a raw IP address. Only a link that appears in the announcement is considered, so it can be quoted. */
function linkSignal(text: string, fields: StoredFields, sentences: string[]): Signal | null {
  const value = fields.application_link.value;
  if (value === null || !checkLink(value, text).ok) return null;
  const host = new URL(value).hostname.toLowerCase();
  const shortened = SHORTENERS.some((s) => host === s || host.endsWith(`.${s}`));
  const rawAddress = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
  const quote = sentences.find((s) => s.includes(value));
  if ((!shortened && !rawAddress) || !quote) return null;
  return { id: 'link', title: 'Shortened or unusual link', check: 'Check where the application link really goes before you open it.', quote };
}

/** Found from the stored organisation alone. Shown as an explanation, never as a quotation. */
const noOrganiserSignal = (fields: StoredFields): Signal | null => (fields.organisation.value === null
  ? { id: 'no-organiser', title: 'No organiser named', check: 'Find out who is organising this before you apply.', note: 'No organiser was named in the announcement.' }
  : null);

/** The signals for a brief, in display order, at most MAX_SIGNALS. Plain text only: quotes are exact sentences from the announcement. */
export function checkSignals(originalText: string, fields: StoredFields): Signal[] {
  const sentences = sentencesOf(originalText);
  const found: Signal[] = [];
  for (const def of PATTERN_SIGNALS) {
    const quote = sentences.find((s) => matchesRules(s, def.rules));
    if (quote) found.push({ id: def.id, title: def.title, check: def.check, quote });
  }
  for (const s of [chatOnlySignal(originalText, fields, sentences), linkSignal(originalText, fields, sentences), noOrganiserSignal(fields)]) {
    if (s) found.push(s);
  }
  return found.slice(0, MAX_SIGNALS);
}

// ---- Ask the organiser

const QUESTION_TEXT = {
  age: 'Is there an age requirement?',
  location: 'Is this open to applicants from my country or location?',
  education: 'What level of education is required?',
  experience: 'Is any experience required?',
  deadline: 'What is the deadline, including the time zone?',
  fee: 'Is there any fee to apply?',
  documents: 'Which documents do I need to submit?',
  organisation: 'Who is organising this opportunity?',
  link: 'Where do I apply?',
} as const;

/** One question for each item the brief marks as not stated. Only for briefs with eligibility data; older briefs get none. */
export function organiserQuestions(analysis: Analysis, fields: StoredFields): Question[] {
  const u = analysis.unstated; // true means "not mentioned"
  const asked: [boolean, keyof typeof QUESTION_TEXT][] = [
    [u.age, 'age'],
    [u.location_nationality, 'location'],
    [u.education, 'education'],
    [u.experience, 'experience'],
    [fields.deadline.value === null, 'deadline'],
    [analysis.fees.value === null, 'fee'],
    [analysis.documents.length === 0, 'documents'],
    [fields.organisation.value === null, 'organisation'],
    [fields.application_link.value === null, 'link'],
  ];
  return asked.filter(([needed]) => needed).map(([, id]) => ({ id, text: QUESTION_TEXT[id] }));
}
