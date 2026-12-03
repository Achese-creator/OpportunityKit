// The personal opportunity library. Pure logic with no page code: it reads and writes one localStorage entry on this device,
// and never touches the network, cookies or sessionStorage. Everything it keeps comes from public brief data already on the page.
//
// Rules this file keeps:
//  - A strict allowlist, applied when saving AND when reading: only the fields below survive, each checked. An object that merely
//    parses as JSON is not trusted. A bad entry is ignored and the others are kept.
//  - A deadline date is stored only when the deadline passes the existing strict rules (dates.js, via assessDeadline in the
//    brief data) AND has a verified quote. Anything else stays as stated text and never sorts or expires.
//  - Whether a deadline has passed is decided by the browser's date, passed in by the caller. The server is never asked.
//  - The checklist is read-only here: this file never writes, repairs, migrates or clears checklist data.
//  - If storage is blocked or full, the library keeps working in memory for this page only, and says so. It never writes memory
//    data to storage by itself: only an explicit action of the person can save again.
import { dayNumber, isRealDate } from './dates.js';
import { getStorage, storageKey as checklistKey } from './checklist.js';

export const LIBRARY_KEY = 'opportunitykit:library';
export const MAX_ENTRIES = 200;
export const MAX_TITLE = 120;
export const MAX_ORGANISATION = 120;
export const MAX_DEADLINE = 200;
export const MAX_DOCUMENTS = 100;
export const STATUSES = ['saved', 'preparing', 'applied', 'not_applying'];
export const STATUS_LABELS = { saved: 'Saved', preparing: 'Preparing documents', applied: 'Applied', not_applying: 'Not applying' };
export const DEADLINE_LABELS = { verified: 'Quote found', unverified: 'Unverified', not_stated: 'Not stated' };

const ID_SHAPE = /^[A-Za-z0-9-]{1,64}$/; // the same shape the server gives brief ids
const ISO_SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_TIME = Date.UTC(2100, 0, 1);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const squash = (s) => s.replace(/\s+/g, ' ').trim();
/** Clips to a number of characters (code points), never cutting one in half. */
export function clipText(s, max) {
  const chars = Array.from(squash(String(s)));
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
}

const validTime = (t) => Number.isInteger(t) && t > 0 && t < MAX_TIME;

/** A string field: null stays null, an empty string becomes null, anything else must be a string within its limit. */
function textField(v, max, clip) {
  if (v === null || v === undefined) return { ok: true, value: null };
  if (typeof v !== 'string') return { ok: false };
  const t = clip ? clipText(v, max) : v;
  if (t === '') return { ok: true, value: null };
  return Array.from(t).length > max ? { ok: false } : { ok: true, value: t };
}

/**
 * The allowlist. Returns a new object holding only the library's fields, or null when any field is invalid.
 * clip = true (saving): over-long strings are shortened. clip = false (reading): an over-long string makes the entry invalid.
 */
export function cleanEntry(input, clip = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const id = input.id;
  if (typeof id !== 'string' || !ID_SHAPE.test(id)) return null;
  if (typeof input.status !== 'string' || !STATUSES.includes(input.status)) return null;
  if (!validTime(input.savedAt) || !validTime(input.updatedAt)) return null;
  const title = textField(input.title, MAX_TITLE, clip);
  const organisation = textField(input.organisation, MAX_ORGANISATION, clip);
  const deadlineText = textField(input.deadlineText, MAX_DEADLINE, clip);
  if (!title.ok || !organisation.ok || !deadlineText.ok) return null;
  const deadlineStatus = input.deadlineStatus;
  if (deadlineStatus !== 'verified' && deadlineStatus !== 'unverified' && deadlineStatus !== 'not_stated') return null;
  let documents = null;
  if (input.documents !== null && input.documents !== undefined) {
    if (!Number.isInteger(input.documents) || input.documents < 0 || input.documents > MAX_DOCUMENTS) return null;
    documents = input.documents;
  }
  let deadlineDate = null;
  if (input.deadlineDate !== null && input.deadlineDate !== undefined) {
    const m = typeof input.deadlineDate === 'string' ? input.deadlineDate.match(ISO_SHAPE) : null;
    if (!m || !isRealDate(+m[1], +m[2], +m[3])) return null;
    // A date counts only with its stated text and a found quote. Otherwise it is dropped and the deadline stays text.
    deadlineDate = deadlineStatus === 'verified' && deadlineText.value !== null ? input.deadlineDate : null;
  }
  return {
    id, title: title.value, organisation: organisation.value, deadlineText: deadlineText.value, deadlineDate,
    deadlineStatus: deadlineText.value === null ? 'not_stated' : deadlineStatus, documents,
    path: `/r/${id}`, status: input.status, savedAt: input.savedAt, updatedAt: input.updatedAt,
  };
}

/**
 * A snapshot from public brief data (attributes already on the page). `date` is the ISO day the page's own strict check gave,
 * or null. Returns null when the id is not a brief id.
 */
export function makeSnapshot(data, now) {
  const d = data ?? {};
  return cleanEntry({
    id: d.id, title: d.title ?? null, organisation: d.organisation ?? null, deadlineText: d.deadlineText ?? null,
    deadlineDate: d.deadlineDate ?? null, deadlineStatus: d.deadlineStatus ?? 'not_stated',
    documents: d.documents === undefined || d.documents === null || d.documents === '' ? null : Number(d.documents),
    status: 'saved', savedAt: now, updatedAt: now,
  }, true);
}

/** Entries from a stored string, keeping only the valid ones. Anything unreadable gives an empty list. */
export function parseLibrary(raw) {
  const out = [];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    for (const id of Object.keys(parsed)) {
      if (out.length >= MAX_ENTRIES) break;
      if (!own(parsed, id)) continue;
      const e = cleanEntry(parsed[id], false);
      if (e && e.id === id) out.push(e);
    }
  } catch { /* nothing usable */ }
  return out;
}

export function serializeLibrary(entries) {
  const map = {};
  for (const e of entries) map[e.id] = e;
  return JSON.stringify(map);
}

// ---- Order

/**
 * Splits entries into what to show first and the expired group. today = { y, m, d } from the browser's own date.
 *  - dated (a qualifying, verified date), soonest first, then those without a date in the order saved;
 *  - expired: a qualifying date before today, most recently passed first.
 * Only entries that have a qualifying date can be sorted by it or expire.
 */
export function arrange(entries, today) {
  const t = dayNumber(today);
  const dayOf = (e) => { const m = e.deadlineDate && e.deadlineDate.match(ISO_SHAPE); return m ? dayNumber({ y: +m[1], m: +m[2], d: +m[3] }) : null; };
  const bySaved = (a, b) => a.savedAt - b.savedAt || (a.id < b.id ? -1 : 1);
  const dated = [];
  const undated = [];
  const expired = [];
  for (const e of entries) {
    const day = dayOf(e);
    if (day === null) undated.push(e);
    else if (day < t) expired.push({ e, day });
    else dated.push({ e, day });
  }
  dated.sort((a, b) => a.day - b.day || bySaved(a.e, b.e));
  undated.sort(bySaved);
  expired.sort((a, b) => b.day - a.day || bySaved(a.e, b.e));
  return { upcoming: [...dated.map((x) => x.e), ...undated], expired: expired.map((x) => x.e) };
}

// ---- Copy text

export function deadlineLine(e) {
  if (e.deadlineText === null) return 'Not stated';
  return `${e.deadlineText} (${DEADLINE_LABELS[e.deadlineStatus]})`;
}

/** Plain text of the list: title, deadline as stated, status and the brief link. `origin` is the address the brief links start with. */
export function copyText(entries, today, origin) {
  const { upcoming, expired } = arrange(entries, today);
  const lines = ['My opportunities', ''];
  const add = (e, i, passed) => {
    lines.push(`${i + 1}. ${e.title ?? 'Title not stated'}`);
    lines.push(`Status: ${STATUS_LABELS[e.status]}`);
    lines.push(`Deadline: ${deadlineLine(e)}${passed ? ' - deadline passed' : ''}`);
    lines.push(`Link: ${origin}${e.path}`, '');
  };
  upcoming.forEach((e, i) => add(e, i, false));
  expired.forEach((e, i) => add(e, upcoming.length + i, true));
  return lines.join('\n').trimEnd() + '\n';
}

// ---- Checklist progress (read-only)

/**
 * How many of `count` documents are ticked, from the checklist's own storage entry, or null when that cannot be told.
 * Missing, unreadable or malformed data gives null, and nothing is ever written, repaired or removed here.
 */
export function documentsReady(win, briefId, count) {
  try {
    if (!Number.isInteger(count) || count <= 0) return null;
    const storage = getStorage(win);
    const raw = storage ? storage.getItem(checklistKey(briefId)) : null;
    if (typeof raw !== 'string') return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.some((n) => !Number.isInteger(n) || n < 0)) return null;
    return new Set(parsed.filter((n) => n < count)).size;
  } catch { return null; }
}

export const readyText = (ready, count) => (ready === null ? null : `${ready} of ${count} documents ready`);

// ---- The library itself

/**
 * One library for one page. While storage works, every call reads the stored list fresh and writes the whole list back, so two
 * tabs do not overwrite each other. When storage is blocked or full it switches to a list in memory: changes work on this page
 * only (`persisted` is false). It returns to storage only when the person acts and the write then succeeds.
 */
export function createLibrary(win) {
  let memory = null; // the list held in memory while storage is not working
  let reason = null; // why: 'unavailable' | 'failed'
  let last = []; // the last list read or written, so a later failure keeps what the page already shows

  const readStored = () => {
    const storage = getStorage(win);
    if (!storage) throw new Error('no storage');
    last = parseLibrary(storage.getItem(LIBRARY_KEY));
    return last;
  };
  const writeStored = (entries) => {
    const storage = getStorage(win);
    if (!storage) throw new Error('no storage');
    const text = serializeLibrary(entries);
    if (entries.length === 0) storage.removeItem(LIBRARY_KEY); else storage.setItem(LIBRARY_KEY, text);
    const back = storage.getItem(LIBRARY_KEY);
    if (entries.length === 0 ? back !== null : back !== text) throw new Error('not kept');
    last = entries;
  };

  // The initial read. A read failure starts the page in memory mode with nothing in it.
  try { readStored(); } catch { memory = []; reason = 'unavailable'; }

  function current() {
    if (memory !== null) return memory;
    try { return readStored(); } catch { memory = last.map((e) => ({ ...e })); reason = 'unavailable'; return memory; }
  }

  /** Applies a change to the list and stores it. Returns { persisted, recovered }. */
  function commit(next) {
    if (memory === null) {
      try { writeStored(next); return { persisted: true, recovered: false }; } catch { memory = next; reason = 'failed'; return { persisted: false, recovered: false }; }
    }
    // In memory mode: this is an explicit action, so try storage once. What is stored now wins; this page's entries are added
    // to it where there is room, and the one just changed replaces its stored copy.
    memory = next;
    try {
      const stored = readStored();
      const ids = new Set(memory.map((e) => e.id));
      const merged = [...memory, ...stored.filter((e) => !ids.has(e.id))].slice(0, MAX_ENTRIES);
      writeStored(merged);
      memory = null;
      reason = null;
      return { persisted: true, recovered: true };
    } catch { return { persisted: false, recovered: false }; }
  }

  return {
    get persisted() { return memory === null; },
    get reason() { return reason; },
    entries: () => current().map((e) => ({ ...e })),
    get: (id) => { const e = current().find((x) => x.id === id); return e ? { ...e } : null; },
    has: (id) => current().some((x) => x.id === id),
    count: () => current().length,
    isFull: () => current().length >= MAX_ENTRIES,

    /** Saves one snapshot. result: 'added' | 'exists' | 'full' | 'invalid'. An existing entry is never changed. */
    save(snapshot) {
      const e = cleanEntry(snapshot, true);
      if (!e) return { result: 'invalid' };
      const list = current();
      if (list.some((x) => x.id === e.id)) return { result: 'exists' };
      if (list.length >= MAX_ENTRIES) return { result: 'full' };
      return { result: 'added', ...commit([...list, e]) };
    },

    /** Saves many, up to the limit. Existing entries are never changed. Counts every outcome and writes once. */
    saveMany(snapshots) {
      const list = current();
      const next = [...list];
      const ids = new Set(list.map((x) => x.id));
      const out = { saved: 0, existing: 0, full: 0, invalid: 0 };
      for (const s of snapshots) {
        const e = cleanEntry(s, true);
        if (!e) { out.invalid++; continue; }
        if (ids.has(e.id)) { out.existing++; continue; }
        if (next.length >= MAX_ENTRIES) { out.full++; continue; }
        ids.add(e.id);
        next.push(e);
        out.saved++;
      }
      if (out.saved === 0) return { ...out, persisted: this.persisted, recovered: false, wrote: false };
      return { ...out, ...commit(next), wrote: true };
    },

    setStatus(id, status, now) {
      if (!STATUSES.includes(status)) return { ok: false };
      const list = current();
      const at = list.findIndex((x) => x.id === id);
      if (at < 0) return { ok: false };
      const next = list.map((x, i) => (i === at ? { ...x, status, updatedAt: Math.max(now, x.savedAt) } : x));
      return { ok: true, ...commit(next) };
    },

    remove(id) {
      const list = current();
      if (!list.some((x) => x.id === id)) return { ok: false };
      return { ok: true, ...commit(list.filter((x) => x.id !== id)) };
    },

    /** Puts back an entry exactly as it was (the Undo after Remove). Same limit as saving. */
    restore(entry) {
      const e = cleanEntry(entry, false);
      if (!e) return { result: 'invalid' };
      const list = current();
      if (list.some((x) => x.id === e.id)) return { result: 'exists' };
      if (list.length >= MAX_ENTRIES) return { result: 'full' };
      return { result: 'added', ...commit([...list, e]) };
    },
  };
}
