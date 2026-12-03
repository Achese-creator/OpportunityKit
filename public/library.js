// The personal library on the page: the "Save to my library" button on a brief, "Save all to my library" on a board, and the
// /library page. Everything stays in this browser (see librarystore.js). No request is made from here, and no code in this file
// moves the keyboard focus: results are announced in a polite status region instead. All text is set with textContent.
import { todayParts } from './dates.js';
import { assessDeadline } from './timeline.js';
import {
  STATUSES, STATUS_LABELS, DEADLINE_LABELS, MAX_ENTRIES, arrange, copyText, createLibrary, documentsReady, makeSnapshot, readyText,
} from './librarystore.js';

const pad = (n, w) => String(n).padStart(w, '0');
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export const MEMORY_WARNING = "Your library can't be saved on this device right now. What you change here will be lost if you leave or refresh this page, and other pages will not see it.";
const MEMORY_TAIL = ' This is for this page only and will be lost if you leave or refresh it.';
const RECOVERED = 'Your library can be saved on this device again, and everything on this page is now saved. ';

/** The announcement for a stored change: honest about memory-only changes, and says so when storage works again. */
export const outcome = (message, r) => (r.recovered ? RECOVERED + message : r.persisted ? message : message + MEMORY_TAIL);

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The polite status line. Saying the same thing twice would not be read out again, so a repeat gets an invisible difference. */
function announcer(doc) {
  const region = doc.getElementById('library-status');
  return (message) => {
    if (!region) return;
    region.textContent = region.textContent === message ? message + ' ' : message;
  };
}

/** The persistent warning, shown whenever the library is only in memory. */
function warner(doc, lib) {
  const box = doc.getElementById('library-warning');
  return () => {
    if (!box) return;
    box.textContent = lib.persisted ? '' : MEMORY_WARNING;
    box.hidden = lib.persisted;
  };
}

const isoOf = (date) => `${pad(date.y, 4)}-${pad(date.m, 2)}-${pad(date.d, 2)}`;

/** A snapshot from a brief page's data attributes. The date comes only from the existing strict check (value, quote and status). */
export function snapshotFromBrief(data, now) {
  const assessed = assessDeadline({ value: data.deadline, quote: data.quote, status: data.deadlineStatus });
  return makeSnapshot({
    id: data.brief, title: data.title, organisation: data.organisation, deadlineText: clean(data.deadline) || null,
    deadlineDate: assessed.ok ? isoOf(assessed.date) : null, deadlineStatus: data.deadlineStatus, documents: data.documents,
  }, now);
}

/** A snapshot from a board row. The row's date attribute exists only for a deadline that passed the same strict check. */
export function snapshotFromRow(data, now) {
  return makeSnapshot({
    id: data.brief, title: data.title, organisation: data.organisation, deadlineText: clean(data.deadline) || null,
    deadlineDate: data.deadlineDate || null, deadlineStatus: data.deadlineStatus, documents: data.documents,
  }, now);
}

// ---- A brief page

export function mountSaveButton(doc, win, clock = () => Date.now()) {
  const section = doc.getElementById('library-save');
  const button = doc.getElementById('library-toggle');
  if (!section || !button) return;
  const link = doc.getElementById('library-link');
  const say = announcer(doc);
  const lib = createLibrary(win);
  const syncWarning = warner(doc, lib);
  const id = section.dataset.brief;
  const SAVE = 'Save to my library';

  const paint = () => {
    const saved = lib.has(id);
    button.textContent = saved ? 'Saved' : SAVE;
    button.setAttribute('aria-pressed', saved ? 'true' : 'false');
    if (link) link.hidden = !saved;
    syncWarning();
  };

  button.addEventListener('blur', () => { if (button.dataset.step === 'ask') { button.dataset.step = ''; paint(); } });
  button.addEventListener('click', () => {
    if (!lib.has(id)) {
      const snapshot = snapshotFromBrief(section.dataset, clock());
      const r = snapshot ? lib.save(snapshot) : { result: 'invalid' };
      if (r.result === 'added') {
        paint();
        say(r.persisted ? outcome('Saved to your library. Press Saved again to remove it.', r) : 'Added for this page only. It will be lost if you leave or refresh this page.');
      }
      else if (r.result === 'full') say(`Not saved: your library is full (${MAX_ENTRIES} opportunities). Remove one to make room.`);
      else say('This opportunity could not be saved.');
      return;
    }
    // Saved already: the first press asks, the second removes. The same button keeps the focus the whole time.
    if (button.dataset.step !== 'ask') {
      button.dataset.step = 'ask';
      button.textContent = 'Press again to remove';
      say('Press again to remove this opportunity from your library.');
      return;
    }
    button.dataset.step = '';
    const r = lib.remove(id);
    paint();
    say(r.ok ? outcome('Removed from your library.', r) : 'It was already removed from your library.');
  });

  paint();
  section.hidden = false;
}

// ---- A board page

/** What "Save all" reports: how many were saved and, separately, how many were skipped and why. */
export function saveAllMessage(r, removed, persisted = true) {
  const parts = [persisted ? `Saved ${r.saved}.` : `Added ${r.saved} for this page only. They will be lost if you leave or refresh it.`];
  if (r.full > 0) parts.push(`${r.full} not saved because your library is full.`);
  if (r.existing > 0) parts.push(`${r.existing} already in your library.`);
  if (removed > 0) parts.push(`${removed} removed ${removed === 1 ? 'brief was' : 'briefs were'} skipped.`);
  if (r.invalid > 0) parts.push(`${r.invalid} could not be read and ${r.invalid === 1 ? 'was' : 'were'} skipped.`);
  return parts.join(' ');
}

export function mountSaveAll(doc, win, clock = () => Date.now()) {
  const section = doc.getElementById('library-all');
  const button = doc.getElementById('library-all-button');
  if (!section || !button) return;
  const link = doc.getElementById('library-link');
  const say = announcer(doc);
  const lib = createLibrary(win);
  const syncWarning = warner(doc, lib);

  button.addEventListener('click', () => {
    const rows = [...doc.querySelectorAll('.board-row')]; // a NodeList in a real browser, so copied to an array
    const removed = rows.filter((row) => row.classList.contains('board-gone')).length;
    const snapshots = rows.filter((row) => !row.classList.contains('board-gone')).map((row) => snapshotFromRow(row.dataset, clock()));
    // A row whose data is unreadable becomes null here and is counted as skipped, never as saved.
    const readable = snapshots.filter(Boolean);
    const r = lib.saveMany(readable);
    r.invalid += snapshots.length - readable.length;
    if (link) link.hidden = r.saved + r.existing === 0 && lib.count() === 0;
    syncWarning();
    // Memory-only changes are never described as "saved". The recovery notice is added when storage worked again for this action.
    const message = saveAllMessage(r, removed, lib.persisted);
    say(r.recovered ? RECOVERED + message : message);
  });

  syncWarning();
  section.hidden = false;
}

// ---- The /library page

function statusSelect(doc, id, current) {
  const select = el(doc, 'select');
  select.setAttribute('id', `status-${id}`);
  for (const value of STATUSES) {
    const option = el(doc, 'option', '', STATUS_LABELS[value]);
    option.value = value;
    select.append(option);
  }
  select.value = current;
  return select;
}

function deadlineBadge(doc, status) {
  const cls = status === 'verified' ? 'badge ok' : status === 'unverified' ? 'badge warn' : 'badge neutral';
  return el(doc, 'span', cls, DEADLINE_LABELS[status]);
}

/** Writes text to the clipboard with the Clipboard API only (the old select-and-copy way would move the focus). */
async function writeClipboard(win, text) {
  try { await win.navigator.clipboard.writeText(text); return true; } catch { return false; }
}

export function mountLibrary(doc, win, clock = () => new Date()) {
  const page = doc.getElementById('library-page');
  if (!page) return;
  const lib = createLibrary(win);
  const say = announcer(doc);
  const syncWarning = warner(doc, lib);
  const now = () => clock().getTime();
  const today = () => todayParts(clock());

  const lists = { upcoming: doc.getElementById('library-list'), expired: doc.getElementById('library-expired-list') };
  const expiredSection = doc.getElementById('library-expired');
  const upcomingSection = doc.getElementById('library-upcoming');
  const empty = doc.getElementById('library-empty');
  const count = doc.getElementById('library-count');
  const copySection = doc.getElementById('library-copy');
  const copyButton = doc.getElementById('library-copy-button');
  const copyBox = doc.getElementById('library-copy-box');
  const copyField = doc.getElementById('library-copy-text');

  const chrome = () => {
    const n = lib.count();
    count.textContent = plural(n, 'saved opportunity', 'saved opportunities');
    empty.hidden = n > 0;
    copySection.hidden = n === 0;
    syncWarning();
  };

  function row(entry, passed) {
    const id = entry.id;
    const title = entry.title ?? 'Title not stated';
    const li = el(doc, 'li', 'board-row');
    li.dataset.brief = id;
    li.append(el(doc, 'h3', 'board-title', title));

    const body = el(doc, 'div');
    const facts = el(doc, 'dl', 'board-facts');
    const fact = (label, ...content) => {
      const box = el(doc, 'div');
      const dd = el(doc, 'dd');
      dd.append(...content);
      box.append(el(doc, 'dt', 'label', label), dd);
      facts.append(box);
    };
    fact('Organisation', entry.organisation ?? 'Not stated');
    const deadline = [entry.deadlineText ?? 'Not stated', ' ', deadlineBadge(doc, entry.deadlineText === null ? 'not_stated' : entry.deadlineStatus)];
    if (passed) deadline.push(' ', el(doc, 'span', 'badge warn deadline-passed', 'Deadline passed'));
    fact('Deadline', ...deadline);
    const ready = entry.documents === null ? null : readyText(documentsReady(win, id, entry.documents), entry.documents);
    if (ready) fact('Documents', ready);
    body.append(facts);

    const label = el(doc, 'label', 'label', 'Status');
    label.setAttribute('for', `status-${id}`);
    const select = statusSelect(doc, id, entry.status);
    body.append(label, select);

    const open = el(doc, 'a', 'btn alt');
    open.href = entry.path;
    open.append('Open the brief', el(doc, 'span', 'sr-only', `: ${title}`));
    body.append(open);

    select.addEventListener('change', () => {
      const r = lib.setStatus(id, select.value, now());
      if (!r.ok) { const cur = lib.get(id); if (cur) select.value = cur.status; say('The status could not be changed.'); return; }
      syncWarning();
      say(outcome(`Status of ${title} changed to ${STATUS_LABELS[select.value]}.`, r));
    });

    // Remove: two steps. The row stays in place with an undo on the same button, so the focus is never taken away.
    const remove = el(doc, 'button', 'btn alt');
    remove.type = 'button';
    const REST = 'Remove from my library';
    const gone = el(doc, 'p', 'value', 'Removed from your library.');
    gone.hidden = true;
    let removedEntry = null;
    remove.textContent = REST;
    remove.setAttribute('aria-label', `${REST}: ${title}`);
    const reset = () => { remove.dataset.step = ''; remove.textContent = removedEntry ? 'Undo: save it again' : REST; };
    remove.addEventListener('blur', () => { if (remove.dataset.step === 'ask') reset(); });
    remove.addEventListener('click', () => {
      if (removedEntry) { // undo
        const r = lib.restore(removedEntry);
        if (r.result !== 'added') { say(r.result === 'full' ? 'It could not be put back because your library is full.' : 'It is already in your library.'); return; }
        removedEntry = null;
        body.hidden = false; gone.hidden = true;
        remove.textContent = REST;
        chrome();
        say(outcome(`${title} is back in your library.`, r));
        return;
      }
      if (remove.dataset.step !== 'ask') {
        remove.dataset.step = 'ask';
        remove.textContent = 'Press again to remove';
        say(`Press again to remove ${title} from your library.`);
        return;
      }
      removedEntry = lib.get(id);
      const r = lib.remove(id);
      remove.dataset.step = '';
      if (!r.ok) { removedEntry = null; remove.textContent = REST; say('It was already removed.'); return; }
      body.hidden = true; gone.hidden = false;
      remove.textContent = 'Undo: save it again';
      chrome();
      say(outcome(`Removed ${title} from your library.`, r));
    });
    li.append(body, gone, remove);
    return li;
  }

  function render() {
    const { upcoming, expired } = arrange(lib.entries(), today());
    lists.upcoming.replaceChildren(...upcoming.map((e) => row(e, false)));
    lists.expired.replaceChildren(...expired.map((e) => row(e, true)));
    upcomingSection.hidden = upcoming.length === 0;
    expiredSection.hidden = expired.length === 0;
    chrome();
  }

  copyButton.addEventListener('click', async () => {
    const entries = lib.entries();
    if (entries.length === 0) { say('Your library is empty. There is nothing to copy.'); return; }
    const text = copyText(entries, today(), win.location.origin);
    if (await writeClipboard(win, text)) {
      copyBox.hidden = true;
      say('List copied.');
    } else {
      // No clipboard: show the list as selectable text instead.
      copyField.value = text;
      copyBox.hidden = false;
      say('Could not copy automatically. The list is shown below so you can select and copy it.');
    }
  });

  render();
  page.hidden = false;
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  // Only the /library page mounts itself. The brief and board pages call mountSaveButton / mountSaveAll from their own entry scripts.
  try { mountLibrary(document, window); } catch (err) { console.error(err); }
}
