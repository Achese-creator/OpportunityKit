// The board page. Reading needs no script. This adds: Copy link and WhatsApp, "Deadline passed" marks (from the browser's own
// date), a warning when the edit key could not be saved, and, only on the device holding the board's key, editing and deleting.
// All text is set with textContent. The key is read from this device's storage, sent in a request body to this site only, and never shown.
import { copy, pageUrl } from './share.js';
import { dayNumber, todayParts } from './dates.js';
import { loadBoardKey, removeBoard, saveBoard } from './boardkeys.js';
import { mountSaveAll } from './library.js';

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
export const opportunities = (n) => `${n} ${n === 1 ? 'opportunity' : 'opportunities'}`;

/** What WhatsApp gets: the board's title, how many opportunities, and its address. Never a key. */
export function boardMessage(title, count, url) {
  return `${clean(title) || 'Opportunity board'}\n${opportunities(count)}\nOpen the board: ${url}`;
}

export function mountBoardShare(doc, win) {
  const share = doc.querySelector('.share');
  if (!share) return;
  const url = pageUrl(share.dataset, win.location);
  const message = boardMessage(share.dataset.title, Number(share.dataset.count) || 0, url);
  const status = doc.getElementById('copy-status');
  doc.getElementById('whatsapp').href = 'https://wa.me/?text=' + encodeURIComponent(message);
  doc.getElementById('copy').addEventListener('click', async () => {
    status.textContent = (await copy(doc, win, url)) ? 'Link copied.' : 'Could not copy. Copy the address from your browser bar instead.';
  });
  share.hidden = false;
}

/** Marks rows whose deadline is before today in the browser's own time zone. Only rows with a strictly readable date carry one. */
export function markPassed(doc, today = todayParts()) {
  for (const row of doc.querySelectorAll('.board-row')) {
    const m = String(row.dataset.deadlineDate ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const target = row.querySelector('.board-deadline');
    if (!m || !target || row.querySelector('.deadline-passed')) continue;
    if (dayNumber({ y: +m[1], m: +m[2], d: +m[3] }) < dayNumber(today)) {
      const badge = doc.createElement('span');
      badge.className = 'badge warn deadline-passed';
      badge.textContent = 'Deadline passed';
      target.append(badge);
    }
  }
}

export function mountNotice(doc, win) {
  const notice = doc.getElementById('board-notice');
  if (!notice) return;
  try { if (new URLSearchParams(win.location.search).get('saved') === '0') notice.hidden = false; } catch { /* no notice */ }
}

export function mountBoardEdit(doc, win) {
  const section = doc.getElementById('board-edit');
  if (!section) return;
  const id = section.dataset.board;
  if (!loadBoardKey(win, id)) return; // not made here: editing stays hidden
  const del = doc.getElementById('board-delete');
  const status = doc.getElementById('edit-status');
  const say = (msg, isError) => { status.textContent = msg; status.classList.toggle('error', Boolean(isError)); };
  const title = doc.getElementById('edit-title');
  const description = doc.getElementById('edit-description');
  const add = doc.getElementById('add-briefs');
  title.value = section.dataset.title ?? '';
  description.value = section.dataset.description ?? '';

  // One request to this site. The key is read at the moment of use and goes in the body only.
  async function send(action, payload) {
    const key = loadBoardKey(win, id);
    if (!key) return { ok: false, data: { error: "This device no longer has the key for this board, so it can't be changed from here." } };
    try {
      const res = await win.fetch(`/api/boards/${encodeURIComponent(id)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, ...payload }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      let data = {};
      try { data = await res.json(); } catch { /* handled by the caller */ }
      if (res.status === 410) removeBoard(win, id); // already removed, so the key is no use any more
      return { ok: res.ok, status: res.status, data };
    } catch {
      return { ok: false, data: { error: 'Could not reach the server. Nothing was changed. Check your connection and try again.' } };
    }
  }
  const reload = () => win.location.assign(win.location.pathname);
  const fail = (r) => say(typeof r.data.error === 'string' ? r.data.error : 'The change could not be saved. Please try again.', true);

  doc.getElementById('edit-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    say('Saving…');
    const r = await send('edit', { title: title.value, description: description.value });
    if (!r.ok) return fail(r);
    const key = loadBoardKey(win, id);
    if (key) saveBoard(win, id, key, title.value.trim()); // keeps "Your boards on this device" in step
    reload();
  });
  doc.getElementById('add-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    say('Adding…');
    const r = await send('edit', { add: add.value.split(/\r\n|\r|\n/) });
    if (!r.ok) return fail(r);
    reload();
  });

  // A Remove button on every row, with a second click to confirm.
  for (const row of doc.querySelectorAll('.board-row')) {
    const briefId = row.dataset.brief;
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'btn alt board-remove';
    const rest = 'Remove from board';
    button.textContent = rest;
    button.setAttribute('aria-label', `${rest}: ${clean(row.dataset.title) || 'this brief'}`);
    button.addEventListener('blur', () => { button.textContent = rest; });
    button.addEventListener('click', async () => {
      if (button.textContent === rest) { button.textContent = 'Click again to remove'; return; }
      button.disabled = true;
      say('Removing…');
      const r = await send('edit', { remove: [briefId] });
      button.disabled = false;
      button.textContent = rest;
      if (!r.ok) return fail(r);
      reload();
    });
    row.appendChild(button);
  }

  // Deleting the board: confirmation first, separate from sharing. On success the key leaves this device.
  const open = doc.getElementById('board-delete-open');
  const panel = doc.getElementById('board-delete-confirm');
  const yes = doc.getElementById('board-delete-yes');
  const cancel = doc.getElementById('board-delete-cancel');
  const delStatus = doc.getElementById('board-delete-status');
  open.addEventListener('click', () => { panel.hidden = false; open.hidden = true; delStatus.textContent = ''; if (yes.focus) yes.focus(); });
  cancel.addEventListener('click', () => { panel.hidden = true; open.hidden = false; delStatus.textContent = ''; if (open.focus) open.focus(); });
  yes.addEventListener('click', async () => {
    yes.disabled = true; cancel.disabled = true;
    delStatus.textContent = 'Deleting…';
    const r = await send('delete', {});
    yes.disabled = false; cancel.disabled = false;
    if (r.ok || r.status === 410) {
      removeBoard(win, id);
      delStatus.textContent = 'This board was removed.';
      win.location.replace(win.location.pathname); // the address now shows the "removed" page
      return;
    }
    delStatus.textContent = typeof r.data.error === 'string' ? r.data.error : 'The board could not be deleted. Please try again.';
  });

  section.hidden = false;
  del.hidden = false;
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  for (const mount of [mountBoardShare, mountNotice, (d) => markPassed(d), mountBoardEdit, mountSaveAll]) {
    try { mount(document, window); } catch (err) { console.error(err); }
  }
}
