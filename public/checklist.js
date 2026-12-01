// The document checklist. The only thing ever stored is which documents are ticked, as a list of positions
// (0 = first document in the stored list), under a key made from the brief's id. If storage is unavailable,
// blocked, full or holds garbage, the checklist still works for this visit in memory.
//
// This file never touches eligibility answers or results, and eligibility never touches this storage.

const KEY_PREFIX = 'opportunitykit:checklist:';
export const storageKey = (briefId) => `${KEY_PREFIX}${briefId}`;

/** localStorage, or null. Even reading the property can throw (blocked cookies, some private modes). */
export function getStorage(win) {
  try { return win.localStorage ?? null; } catch { return null; }
}

/** Ticked positions from storage. Anything unreadable or malformed counts as nothing ticked. */
export function readTicks(storage, briefId, count) {
  const ticks = new Set();
  try {
    const parsed = JSON.parse(storage.getItem(storageKey(briefId)));
    if (Array.isArray(parsed)) for (const n of parsed) if (Number.isInteger(n) && n >= 0 && n < count) ticks.add(n);
  } catch { /* nothing usable */ }
  return ticks;
}

/** Saves the ticked positions. Returns false when the browser would not store them. */
export function writeTicks(storage, briefId, ticks) {
  try {
    const list = [...ticks].sort((a, b) => a - b);
    if (list.length === 0) storage.removeItem(storageKey(briefId));
    else storage.setItem(storageKey(briefId), JSON.stringify(list));
    return true;
  } catch { return false; }
}

/** Adds the tick boxes. They are created here, after load, so the browser has no form state of its own to restore. */
export function mountChecklist(doc, win) {
  const root = doc.getElementById('checklist');
  if (!root) return;
  const briefId = root.dataset.brief;
  const items = [...root.querySelectorAll('.doc')];
  const status = doc.getElementById('checklist-status');
  const storage = getStorage(win);
  const ticks = storage ? readTicks(storage, briefId, items.length) : new Set(); // the live state is this set, in memory
  const say = (msg) => { if (status) status.textContent = msg; };
  const NOT_SAVED = "Ticks can't be saved on this device. They work on this page but will be lost when you leave it.";
  if (!storage) say(NOT_SAVED);

  items.forEach((li, index) => {
    const label = li.querySelector('.doc-line');
    const box = doc.createElement('input');
    box.type = 'checkbox';
    box.autocomplete = 'off';
    box.checked = ticks.has(index);
    box.addEventListener('change', () => {
      if (box.checked) ticks.add(index); else ticks.delete(index);
      const saved = storage ? writeTicks(storage, briefId, ticks) : false;
      say(saved ? '' : NOT_SAVED);
    });
    label.prepend(box);
  });
}
