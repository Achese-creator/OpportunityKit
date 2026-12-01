// Shared by the brief page (browser) and the tests (server), so there is one copy of the message format.
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

export function whatsappMessage(title, deadline, url) {
  return `${clean(title) || 'Opportunity brief'}\nDeadline: ${clean(deadline) || 'Not stated'}\nCheck if you can apply: ${url}`;
}

export function whatsappHref(title, deadline, url) {
  return 'https://wa.me/?text=' + encodeURIComponent(whatsappMessage(title, deadline, url));
}
