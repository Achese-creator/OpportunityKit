// Sharing. Shared by the brief page (browser) and the tests, so there is one copy of the message format.
// What is shared is only the brief: its title, its deadline as stated, and its link. Never eligibility answers or results.
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// deadlineStatus defaults to 'verified' only so older callers that pass three arguments keep their old output;
// the brief page always passes the real status.
export function whatsappMessage(title, deadline, url, deadlineStatus = 'verified') {
  const stated = clean(deadline);
  const mark = stated && deadlineStatus !== 'verified' ? ' (unverified)' : '';
  return `${clean(title) || 'Opportunity brief'}\nDeadline: ${stated || 'Not stated'}${mark}\nCheck if you can apply: ${url}`;
}

export function whatsappHref(title, deadline, url, deadlineStatus) {
  return 'https://wa.me/?text=' + encodeURIComponent(whatsappMessage(title, deadline, url, deadlineStatus));
}

/** The plain brief address from the browser's own location: query string and hash are dropped. Only the fallback, see pageUrl. */
export const briefUrl = (loc) => loc.origin + loc.pathname;

/**
 * The public address of this brief. The server writes the configured public address into data-url, and that is used
 * whenever it is a plain http(s) address. The browser's own location is only the fallback for a server with none configured.
 */
export function pageUrl(data, loc) {
  try {
    const u = new URL(String(data.url ?? ''));
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.origin + u.pathname;
  } catch { /* no usable configured address */ }
  return briefUrl(loc);
}

/** What to share, from the .share element's data attributes. */
export function shareTargets(data, loc) {
  const url = pageUrl(data, loc);
  const message = whatsappMessage(data.title, data.deadline, url, data.deadlineStatus);
  return { url, message, href: whatsappHref(data.title, data.deadline, url, data.deadlineStatus), title: clean(data.title) || 'Opportunity brief' };
}

export async function copy(doc, win, value) {
  try {
    await win.navigator.clipboard.writeText(value);
    return true;
  } catch {
    // Older browsers and non-secure pages: select a temporary field and copy from it.
    try {
      const field = doc.createElement('textarea');
      field.value = value;
      field.setAttribute('readonly', '');
      field.className = 'offscreen';
      doc.body.appendChild(field);
      field.select();
      const ok = doc.execCommand('copy');
      field.remove();
      return ok;
    } catch { return false; }
  }
}

/**
 * The "Share this opportunity" link shown under a "Can I apply?" result. It is built only from the page's share data
 * (title, deadline, link), so it cannot include anyone's answers or result.
 */
export function shareOffer(doc, win) {
  const source = doc.querySelector('.share');
  if (!source) return null;
  const target = shareTargets(source.dataset, win.location);
  const box = doc.createElement('div');
  box.className = 'result-share';
  const link = doc.createElement('a');
  link.className = 'btn alt';
  link.textContent = 'Share this opportunity';
  link.href = target.href;
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener noreferrer');
  link.addEventListener('click', (event) => {
    const nav = win.navigator;
    if (nav && typeof nav.share === 'function') { // phones: the system share sheet
      event.preventDefault();
      Promise.resolve(nav.share({ title: target.title, text: target.message })).catch(() => {}); // cancelling is not an error
    }
  });
  const note = doc.createElement('p');
  note.className = 'caption';
  note.textContent = 'Shares only the opportunity (title, deadline and link). Your answers and result are not included.';
  box.append(link, note);
  return box;
}

/** Wires the Copy link and WhatsApp buttons. The section is hidden in the HTML and shown here, so no button is ever dead. */
export function mountShare(doc, win) {
  const share = doc.querySelector('.share');
  if (!share) return;
  const status = doc.getElementById('copy-status');
  const target = shareTargets(share.dataset, win.location);
  doc.getElementById('whatsapp').href = target.href;
  doc.getElementById('copy').addEventListener('click', async () => {
    status.textContent = (await copy(doc, win, target.url)) ? 'Link copied.' : 'Could not copy. Copy the address from your browser bar instead.';
  });
  share.hidden = false;
}
