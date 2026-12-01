// Home page behaviour. The server enforces every rule again; this only gives early, friendly feedback.
const MAX = 15000;
const form = document.getElementById('form');
const text = document.getElementById('text');
const counter = document.getElementById('counter');
const submit = document.getElementById('submit');
const message = document.getElementById('message');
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

function setBusy(busy) {
  submit.disabled = busy;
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
  say('Reading the announcement. This can take a minute or two.');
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
