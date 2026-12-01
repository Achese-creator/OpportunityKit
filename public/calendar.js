// Builds the "Add to calendar" file: one all-day event with a fixed structure. Pure: no I/O, no storage, no network.
//
// The only content that comes from the page is the title (in SUMMARY) and the brief URL (in DESCRIPTION and URL).
// Both are values. Announcement text is never used as a property name or a parameter, so it cannot add properties.
import { addDays } from './dates.js';

const pad = (n, width = 2) => String(n).padStart(width, '0');
const ymd = ({ y, m, d }) => `${pad(y, 4)}${pad(m)}${pad(d)}`;

/** Escape a TEXT value (RFC 5545): backslash, semicolon, comma and line breaks; drop every other control character. */
export function escapeText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n|\u2028|\u2029|\u0085/g, '\\n')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
}

/** Fold a content line to at most 75 octets per line, never splitting a character (RFC 5545: CRLF plus one space). */
export function foldLine(line) {
  const encoder = new TextEncoder();
  const out = [];
  let current = '';
  let bytes = 0;
  let limit = 75;
  for (const ch of line) {
    const size = encoder.encode(ch).length;
    if (bytes + size > limit) { out.push(current); current = ''; bytes = 0; limit = 74; } // the leading space takes one octet
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join('\r\n ');
}

/** A web address that is safe to use as a URI value, or null. */
function safeUrl(url) {
  const u = String(url ?? '');
  return /^https?:\/\/[^\s\\<>"]+$/.test(u) && !/[\u0000-\u001F\u007F-\u009F]/.test(u) ? u : null;
}

/**
 * title: the brief's title (may be empty). date: { y, m, d } of the deadline. url: the brief URL.
 * briefId: used only in the UID. now: a Date, used only for DTSTAMP (read with UTC getters).
 */
export function buildIcs({ title, date, url, briefId, now = new Date() }) {
  const stamp = `${pad(now.getUTCFullYear(), 4)}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  const safeId = String(briefId ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64) || 'brief';
  const name = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || 'Opportunity brief';
  const link = safeUrl(url);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//OpportunityKit//Deadline//EN',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${safeId}-${ymd(date)}@opportunitykit`,
    `DTSTAMP:${stamp}`,
    `DTSTART;VALUE=DATE:${ymd(date)}`,
    `DTEND;VALUE=DATE:${ymd(addDays(date, 1))}`, // all-day events end on the next day (exclusive)
    `SUMMARY:${escapeText(`Deadline: ${name}`)}`,
    ...(link ? [`DESCRIPTION:${escapeText(link)}`, `URL:${link}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.map(foldLine).join('\r\n') + '\r\n';
}
