import { whatsappHref } from './share.js';

const share = document.querySelector('.share');
const status = document.getElementById('copy-status');
// Query string and hash are dropped so the shared link is always the plain brief URL.
const url = location.origin + location.pathname;

document.getElementById('whatsapp').href = whatsappHref(share.dataset.title, share.dataset.deadline, url);

async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    // Older browsers and non-secure pages: select a temporary field and copy from it.
    const field = document.createElement('textarea');
    field.value = value;
    field.setAttribute('readonly', '');
    field.className = 'offscreen';
    document.body.appendChild(field);
    field.select();
    const ok = document.execCommand('copy');
    field.remove();
    return ok;
  }
}

document.getElementById('copy').addEventListener('click', async () => {
  status.textContent = (await copy(url)) ? 'Link copied.' : 'Could not copy. Copy the address from your browser bar instead.';
});
