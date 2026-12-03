// "Create a board": sends the form to this site, keeps the edit key on this device only, and lists the boards made here.
// Everything the server sends back is shown with textContent, never as HTML.
import { listBoards, saveBoard } from './boardkeys.js';

const NOT_KEPT = "The board was created, but this device couldn't save the key needed to edit or delete it. If you leave or reload, editing may not be possible later.";

/** "Your boards on this device": links only. The keys never leave storage. */
export function renderMine(doc, win) {
  const list = doc.getElementById('my-boards-list');
  const empty = doc.getElementById('my-boards-empty');
  if (!list || !empty) return;
  const boards = listBoards(win);
  list.replaceChildren();
  for (const b of boards) {
    const li = doc.createElement('li');
    const a = doc.createElement('a');
    a.className = 'link';
    a.href = `/b/${encodeURIComponent(b.id)}`;
    a.textContent = b.title || 'Untitled board';
    li.appendChild(a);
    list.appendChild(li);
  }
  empty.hidden = boards.length > 0;
}

export function mountNewBoard(doc, win) {
  const form = doc.getElementById('board-form');
  if (!form) return;
  const title = doc.getElementById('board-title-input');
  const description = doc.getElementById('board-description-input');
  const briefs = doc.getElementById('board-briefs-input');
  const submit = doc.getElementById('board-submit');
  const message = doc.getElementById('board-message');
  const label = submit.textContent;
  const say = (msg, isError) => { message.textContent = msg; message.classList.toggle('error', Boolean(isError)); };
  const busy = (on) => { submit.disabled = on; submit.textContent = on ? 'Creating board…' : label; form.setAttribute('aria-busy', String(on)); };
  win.addEventListener('pageshow', () => busy(false)); // coming back with the back button must not leave the form stuck
  renderMine(doc, win);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    busy(true);
    say('Creating the board…');
    try {
      const res = await win.fetch('/api/boards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.value, description: description.value, briefs: briefs.value.split(/\r\n|\r|\n/) }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      let data = {};
      try { data = await res.json(); } catch { /* handled below */ }
      if (res.ok && typeof data.id === 'string' && typeof data.url === 'string' && data.url.startsWith('/b/') && typeof data.key === 'string') {
        // The key goes straight to this device's storage. If that fails the board still opens, with a warning shown there.
        const kept = saveBoard(win, data.id, data.key, title.value.trim());
        say(kept ? 'Board ready. Opening it…' : NOT_KEPT);
        win.location.assign(kept ? data.url : `${data.url}?saved=0`);
        return;
      }
      // The form is not cleared on an error, so what was typed is still there (the limit message says so too).
      say(typeof data.error === 'string' ? data.error : 'Something went wrong. Please try again.', true);
    } catch {
      say('Could not reach the server. Check your connection and try again. What you typed is still here.', true);
    } finally {
      busy(false);
    }
  });
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  try { mountNewBoard(document, window); } catch (err) { console.error(err); }
}
