// Calendar-day arithmetic and deadline-date reading. Pure functions: no I/O, no storage, no network.
// Imported by the brief page in the browser and by the tests, so both run exactly the same code.
//
// Rules this file keeps:
//  - Dates are calendar days: { y, m, d } with m = 1..12. Never times, never converted between zones.
//  - Date.UTC is used only to count or add days from those components, and results are read back with UTC getters.
//  - Date strings are never given to `new Date(...)`, and toISOString() is never used.
//  - Only unambiguous forms are accepted: "12 December 2026", "12th December 2026", "12 Dec 2026",
//    "December 12, 2026" and "2026-12-12". Numeric forms such as 01/02/2026 are refused, because they read two ways.

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_NUMBER = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sept: 9, sep: 9, oct: 10, nov: 11, dec: 12,
};
const MONTH = 'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec';
const DAY = '\\d{1,2}(?:st|nd|rd|th)?';
const DAY_MS = 86400000;

// ---- Day arithmetic

/** Today's calendar day in the browser's own time zone. Local getters, never toISOString(). */
export function todayParts(now = new Date()) {
  return { y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() };
}

/** True only for a real calendar date with a four-digit year (so 31 February is refused). */
export function isRealDate(y, m, d) {
  if (![y, m, d].every(Number.isInteger) || y < 1000 || y > 9999) return false;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** Whole days since 1 January 1970 for a calendar day. Used only to count and add days. */
export function dayNumber({ y, m, d }) {
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
}

export function fromDayNumber(n) {
  const t = new Date(n * DAY_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

export const addDays = (date, n) => fromDayNumber(dayNumber(date) + n);
export const sameDay = (a, b) => a.y === b.y && a.m === b.m && a.d === b.d;
export const formatDate = ({ y, m, d }) => `${d} ${MONTH_NAMES[m - 1]} ${y}`;

// ---- Reading dates out of text

const DMY = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH})\\s+(\\d{4})(?!\\d)`, 'gi'); // 12 December 2026
const MDY = new RegExp(`\\b(${MONTH})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})(?!\\d)`, 'gi'); // December 12, 2026
const ISO = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g; // 2026-12-12

// Forms we refuse because they can be read two ways (01/02/2026) or are not one of the accepted forms.
const NUMERIC = [
  /(?<![\d/.\-])\d{1,2}\s*[/.\-]\s*\d{1,2}\s*[/.\-]\s*\d{2,4}(?!\d)/,
  /(?<!\d)\d{4}\s*[/.]\s*\d{1,2}\s*[/.]\s*\d{1,2}(?!\d)/,
];

const SEP = '(?:[-–—]|\\b(?:to|until|till|through|and)\\b)';
const DM = `(?:${DAY}\\s+(?:${MONTH})|(?:${MONTH})\\s+${DAY})`;
const RANGE = [
  new RegExp(`\\b${DAY}\\s*${SEP}\\s*${DM}\\b`, 'i'), //  12-15 December, 12 to 15 Dec
  new RegExp(`\\b${DM}\\s*${SEP}\\s*${DAY}(?!\\d)`, 'i'), // December 12 - 15, 12 December - 15 January
];

// A day and month with no year after it.
const NO_YEAR = [
  new RegExp(`\\b${DAY}\\s+(?:${MONTH})\\b(?!\\.?,?\\s*\\d{4})`, 'i'),
  new RegExp(`\\b(?:${MONTH})\\s+\\d{1,2}(?:st|nd|rd|th)?(?!\\d)(?!,?\\s*\\d{4})`, 'i'),
];

// Wording that makes a date approximate or open-ended.
const VAGUE = /\b(?:around|approximately|approx|about|roughly|circa|early|mid|late|tbc|tba|tbd|end of|beginning of|middle of|week of|weeks of|rolling|or so|estimated)\b/i;

/** Every candidate date in the text, in the accepted forms. Each is { y, m, d, real }. */
export function findDates(text) {
  const found = [];
  for (const m of String(text ?? '').matchAll(DMY)) found.push({ at: m.index, y: +m[3], m: MONTH_NUMBER[m[2].toLowerCase()], d: +m[1] });
  for (const m of String(text ?? '').matchAll(MDY)) found.push({ at: m.index, y: +m[3], m: MONTH_NUMBER[m[1].toLowerCase()], d: +m[2] });
  for (const m of String(text ?? '').matchAll(ISO)) found.push({ at: m.index, y: +m[1], m: +m[2], d: +m[3] });
  return found.sort((a, b) => a.at - b.at).map(({ y, m, d }) => ({ y, m, d, real: isRealDate(y, m, d) }));
}

/**
 * Reads exactly one date from a piece of text, or says why it cannot.
 * Returns { ok: true, date: { y, m, d } } or { ok: false, why } where `why` finishes a sentence like "The deadline ...".
 */
export function readDate(text) {
  const t = String(text ?? '');
  if (NUMERIC.some((re) => re.test(t))) return { ok: false, why: 'uses a numeric date (such as 01/02/2026) that can be read two ways' };
  if (RANGE.some((re) => re.test(t))) return { ok: false, why: 'looks like a range of dates, not one day' };
  const found = findDates(t);
  if (found.length > 1) return { ok: false, why: 'contains more than one date' };
  if (VAGUE.test(t)) return { ok: false, why: 'is worded as an approximate or open-ended date' };
  if (found.length === 0) {
    return { ok: false, why: NO_YEAR.some((re) => re.test(t)) ? 'has a day and month but no year' : 'does not give one exact day, month and year' };
  }
  if (!found[0].real) return { ok: false, why: 'names a date that does not exist' };
  return { ok: true, date: { y: found[0].y, m: found[0].m, d: found[0].d } };
}

// ---- Time zones (only noticed, never converted)

const ZONE_CODES = /\b(?:UTC|GMT|WAT|CAT|EAT|SAST|CET|CEST|EET|EEST|WET|WEST|BST|IST|PKT|SGT|HKT|JST|KST|AEST|AEDT|ACST|AWST|NZST|NZDT|EST|EDT|CST|CDT|MST|MDT|PST|PDT|AKST|HST|ET|PT|CT|MT)(?:\s*[+-]\s*\d{1,2}(?::?\d{2})?)?(?![\w:])/;
const ZONE_NAMES = /\b(?:eastern|pacific|central|mountain|greenwich|west africa|east africa|central africa|south africa|british|indian|nigerian|kenyan|ghanaian)\s+(?:standard\s+|daylight\s+|summer\s+)?time\b/i;
const ZONE_OFFSET = /(?<=\d{1,2}:\d{2}(?::\d{2})?\s?)[+-]\d{2}:\d{2}\b/;

/** The time zone the text states, as written, or null. "Local time" is not a stated time zone. */
export function findZone(text) {
  const t = String(text ?? '');
  return t.match(ZONE_CODES)?.[0] ?? t.match(ZONE_NAMES)?.[0] ?? t.match(ZONE_OFFSET)?.[0] ?? null;
}
