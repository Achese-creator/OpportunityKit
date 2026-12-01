// "Delete this brief" on a brief page. The button only appears on the device that created the brief (the one holding
// its delete key). Deleting asks for confirmation, sends the key in the request body to this site only, and on success
// removes this brief's key and checklist ticks from the device.
import { clearDeleteKey, loadDeleteKey } from './deletekey.js';
import { getStorage, storageKey } from './checklist.js';

export function mountDelete(doc, win) {
  const section = doc.getElementById('delete');
  if (!section) return;
  const briefId = section.dataset.brief;
  if (!loadDeleteKey(win, briefId)) return; // not created here: the section stays hidden

  const open = doc.getElementById('delete-open');
  const panel = doc.getElementById('delete-confirm');
  const yes = doc.getElementById('delete-yes');
  const cancel = doc.getElementById('delete-cancel');
  const status = doc.getElementById('delete-status');
  const say = (msg) => { status.textContent = msg; }; // textContent only

  open.addEventListener('click', () => { panel.hidden = false; open.hidden = true; say(''); if (yes.focus) yes.focus(); });
  cancel.addEventListener('click', () => { panel.hidden = true; open.hidden = false; say(''); if (open.focus) open.focus(); });
  yes.addEventListener('click', async () => {
    const key = loadDeleteKey(win, briefId);
    if (!key) { say("This device no longer has the key for this brief, so it can't be deleted from here."); return; }
    yes.disabled = true;
    cancel.disabled = true;
    say('Deleting…');
    try {
      const res = await fetch(`/api/briefs/${encodeURIComponent(briefId)}/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: key }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      let data = {};
      try { data = await res.json(); } catch { /* handled below */ }
      if (res.ok || res.status === 410) { // 410: already removed, so the key is no use any more either
        clearDeleteKey(win, briefId);
        try { getStorage(win)?.removeItem(storageKey(briefId)); } catch { /* ticks are only a convenience */ }
        say('This brief was removed.');
        win.location.replace(win.location.pathname); // the address now shows the "removed" page
        return;
      }
      say(typeof data.error === 'string' ? data.error : 'The brief could not be deleted. Please try again.');
    } catch {
      say('Could not reach the server. The brief was not deleted. Check your connection and try again.');
    } finally {
      yes.disabled = false;
      cancel.disabled = false;
    }
  });
  section.hidden = false;
}
