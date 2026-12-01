// Home page behaviour. The server enforces every rule again; this only gives early, friendly feedback.
import { saveDeleteKey } from './deletekey.js';
const MAX = 15000;
const form = document.getElementById('form');
const text = document.getElementById('text');
const counter = document.getElementById('counter');
const submit = document.getElementById('submit');
const message = document.getElementById('message');
const exampleButton = document.getElementById('example');
const fmt = (n) => n.toLocaleString('en-US');
const LABEL = submit.textContent;

function say(msg, isError) {
  message.textContent = msg; // textContent only: never HTML
  message.classList.toggle('error', Boolean(isError));
}

function updateCounter() {
  const n = text.value.length;
  counter.textContent = `${fmt(n)} / ${fmt(MAX)}`;
  const over = n > MAX;
  counter.classList.toggle('over', over);
  if (over) {
    say(`Too long by ${fmt(n - MAX)} characters. Shorten it to ${fmt(MAX)} or fewer.`, true);
    message.dataset.kind = 'length';
  } else if (message.dataset.kind === 'length') {
    // Clear only our own length warning, never a server error.
    say('');
    message.dataset.kind = '';
  }
}
text.addEventListener('input', updateCounter);

// A fictional announcement for trying the app. It only fills the box: nothing is sent until the person presses Create.
const EXAMPLE = `Lantern Hackathon (fictional)
Open to current university students or people who graduated in 2026.
Applicants must be at least 18. Design experience is preferred but not required.
Submit a CV and a project idea.
There is a $10 application fee. Submit by 12 December 2026.
Apply at https://example.org/lantern`;
exampleButton.addEventListener('click', () => {
  // Never silently replace something the person pasted.
  if (text.value.trim() !== '' && text.value !== EXAMPLE && !window.confirm('Replace the text in the box with the example?')) return;
  text.value = EXAMPLE;
  updateCounter();
  say('Example added. Press "Create opportunity brief" to try it.');
  message.dataset.kind = '';
});

function setBusy(busy) {
  submit.disabled = busy;
  exampleButton.disabled = busy; // the example must not replace the text while it is being read
  submit.textContent = busy ? 'Creating brief…' : LABEL;
  form.setAttribute('aria-busy', String(busy));
}
// Coming back with the back button must not leave the form stuck in the loading state.
window.addEventListener('pageshow', () => setBusy(false));

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const value = text.value;
  if (value.trim() === '') { say('Paste an announcement first.', true); text.focus(); return; }
  if (value.length > MAX) { updateCounter(); text.focus(); return; }

  setBusy(true);
  say('Reading the announcement. This can take up to a minute.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const res = await fetch('/api/briefs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: value }),
      signal: controller.signal,
    });
    let data = {};
    try { data = await res.json(); } catch { /* handled below */ }
    if (res.ok && typeof data.url === 'string' && data.url.startsWith('/r/')) {
      // Only a brand-new brief comes with a delete key. It goes straight to this device's storage and nowhere else.
      if (!data.duplicate && typeof data.delete_token === 'string' && !saveDeleteKey(window, data.id, data.delete_token)) {
        // Don't leave silently: the warning stays on screen next to the link, so it is seen before the brief opens.
        say("Your brief was created, but this device can't save the key needed to delete it. If you leave or reload, you may not be able to delete this brief later. ", true);
        const link = document.createElement('a');
        link.href = data.url;
        link.className = 'link';
        link.textContent = 'Open your brief';
        message.appendChild(link);
        return;
      }
      say(data.duplicate ? 'This announcement already has a brief. Opening it…' : 'Brief ready. Opening it…');
      location.assign(data.url);
      return;
    }
    say(data.error || 'Something went wrong. Please try again.', true);
  } catch (err) {
    say(err && err.name === 'AbortError'
      ? 'This took too long. Your text is still here, so you can try again.'
      : 'Could not reach the server. Check your connection and try again.', true);
  } finally {
    clearTimeout(timer);
    setBusy(false);
  }
});

updateCounter();
