// The WhatsApp image card, drawn in the browser from the brief's public data only: no server, no AI, no stored data.
// The layout is a pure function that takes the text measuring as an argument, so the tests can run it without a canvas.
// Nothing is written into the page as HTML; the picture is a canvas, and every word is drawn as text.
import { dayNumber, readDate, todayParts } from './dates.js';

export const CARD_WIDTH = 1080;
export const CARD_HEIGHT = 1350;
const MARGIN = 96;
const TEXT_WIDTH = CARD_WIDTH - 2 * MARGIN;
const FAMILY = '"Segoe UI", system-ui, -apple-system, Roboto, Helvetica, Arial, sans-serif';
// The site's own colours (style.css :root).
export const CARD_COLORS = { ink: '#111c2d', inkSoft: '#26364b', muted: '#566073', paper: '#f5f2ea', lime: '#d5f36a', amber: '#9b5c13', red: '#b42335' };

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const fontOf = (size, weight = 400) => `${weight} ${size}px ${FAMILY}`;

/** Breaks text into lines that fit the width. A word too wide for a line of its own is split between characters. */
export function wrapLines(text, width, font, measure) {
  const lines = [];
  let line = '';
  for (const word of clean(text).split(' ').filter(Boolean)) {
    const candidate = line ? `${line} ${word}` : word;
    if (measure(candidate, font) <= width) { line = candidate; continue; }
    if (line) { lines.push(line); line = ''; }
    let piece = '';
    for (const ch of Array.from(word)) {
      if (piece && measure(piece + ch, font) > width) { lines.push(piece); piece = ''; }
      piece += ch;
    }
    line = piece;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

/** One line cut to the width, ending in "...". Used only as a last resort, for text that is allowed to be cut. */
export function truncateLine(text, width, font, measure) {
  if (measure(text, font) <= width) return text;
  const chars = Array.from(text);
  while (chars.length && measure(`${chars.join('').trimEnd()}...`, font) > width) chars.pop();
  return `${chars.join('').trimEnd()}...`;
}

/**
 * The largest size, from the list, at which the text fits in maxLines. If none does, the smallest size is used.
 * With truncate, the last line ends in "..."; without it (the deadline) every line is kept, so nothing is cut.
 */
export function fitText(text, { sizes, weight = 400, maxLines, truncate }, measure) {
  for (const size of sizes) {
    const font = fontOf(size, weight);
    const lines = wrapLines(text, TEXT_WIDTH, font, measure);
    if (lines.length <= maxLines) return { size, font, lines, lineHeight: Math.round(size * 1.22) };
  }
  const size = sizes[sizes.length - 1];
  const font = fontOf(size, weight);
  let lines = wrapLines(text, TEXT_WIDTH, font, measure);
  if (truncate && lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    lines[maxLines - 1] = truncateLine(wrapLines(text, TEXT_WIDTH, font, measure).slice(maxLines - 1).join(' '), TEXT_WIDTH, font, measure);
  }
  return { size, font, lines, lineHeight: Math.round(size * 1.22) };
}

/** True when the deadline is a single exact date that is before today. Anything less exact is never called passed. */
export function deadlinePassed(deadline, today) {
  if (!deadline) return false;
  const read = readDate(deadline);
  return read.ok && dayNumber(read.date) < dayNumber(today);
}

/**
 * Lays the card out, top to bottom, with the address anchored at the bottom. Returns the items to draw
 * ({ text, x, y, font, color }), the address lines, and whether everything fits without overlapping.
 * card: the data the server put on the Share section (no answers or results). today: { y, m, d }.
 */
export function layoutCard(card, measure, today) {
  const items = [];
  const passed = deadlinePassed(card.deadline, today);
  const put = (fit, color, x = MARGIN) => {
    for (const line of fit.lines) { items.push({ text: line, x, y, font: fit.font, color }); y += fit.lineHeight; }
  };
  let y = MARGIN;

  put(fitText(card.title || 'Opportunity brief', { sizes: [84, 72, 62, 52, 44], weight: 700, maxLines: 4, truncate: true }, measure), CARD_COLORS.ink);
  y += 44;
  put(fitText(card.organisation || 'Organisation not stated', { sizes: [46, 40, 34, 30], maxLines: 2, truncate: true }, measure), CARD_COLORS.inkSoft);
  y += 36;
  put(fitText(card.type ? `Type: ${card.type}` : 'Type not stated', { sizes: [34, 30, 26], maxLines: 1, truncate: true }, measure), CARD_COLORS.muted);
  y += 48;

  if (card.deadline) {
    const label = passed ? 'Deadline passed' : 'Deadline';
    const labelFont = fontOf(30, 700);
    items.push({ text: label, x: MARGIN, y, font: labelFont, color: passed ? CARD_COLORS.red : CARD_COLORS.muted });
    if (card.deadlineStatus !== 'verified') {
      // "Unverified" sits beside the deadline's label, so it is never missed.
      items.push({ text: 'Unverified', x: MARGIN + measure(label, labelFont) + 24, y, font: labelFont, color: CARD_COLORS.amber });
    }
    y += 40;
    put(fitText(card.deadline, { sizes: [60, 50, 42, 34, 28], weight: 700, maxLines: 3, truncate: false }, measure), CARD_COLORS.ink);
  } else {
    items.push({ text: 'Deadline not stated', x: MARGIN, y, font: fontOf(30, 700), color: CARD_COLORS.muted });
    y += 40;
  }
  y += 40;

  if (card.requirements) {
    items.push({ text: 'Who can apply', x: MARGIN, y, font: fontOf(30, 700), color: CARD_COLORS.muted });
    y += 46;
    if (card.requirements.length === 0) {
      put(fitText('See the brief for the requirements.', { sizes: [32, 28], maxLines: 2, truncate: true }, measure), CARD_COLORS.inkSoft);
    }
    for (const requirement of card.requirements) {
      put(fitText(`• ${requirement}`, { sizes: [34, 30, 26], maxLines: 2, truncate: true }, measure), CARD_COLORS.inkSoft);
      y += 14;
    }
    if (card.moreRequirements > 0) {
      put(fitText(`and ${card.moreRequirements} more`, { sizes: [32, 28], maxLines: 1, truncate: true }, measure), CARD_COLORS.muted);
    }
  }

  // The address and product name sit at the bottom. The address is never cut: it breaks between characters if it must.
  const brand = fitText('OpportunityKit', { sizes: [34], weight: 700, maxLines: 1, truncate: true }, measure);
  const address = card.url ? fitText(card.url, { sizes: [30, 26, 22], maxLines: 3, truncate: false }, measure) : null;
  const blockHeight = brand.lineHeight + 16 + (address ? address.lines.length * address.lineHeight : 0);
  const top = CARD_HEIGHT - MARGIN - blockHeight;
  const fits = y + 40 <= top;
  const bottom = [];
  let by = top;
  for (const line of brand.lines) { bottom.push({ text: line, x: MARGIN, y: by, font: brand.font, color: CARD_COLORS.ink }); by += brand.lineHeight; }
  by += 16;
  if (address) for (const line of address.lines) { bottom.push({ text: line, x: MARGIN, y: by, font: address.font, color: CARD_COLORS.inkSoft }); by += address.lineHeight; }

  return {
    items: [...items, ...bottom],
    fits,
    addressLines: address ? address.lines : [],
    passed,
  };
}

/** The text a screen reader hears for the picture: the same facts the card shows. */
export function describeCard(card, passed) {
  const parts = [`WhatsApp card for ${clean(card.title) || 'this opportunity'}.`, card.organisation ? clean(card.organisation) : 'Organisation not stated.'];
  if (card.deadline) parts.push(`${passed ? 'Deadline passed' : 'Deadline'}: ${clean(card.deadline)}${card.deadlineStatus !== 'verified' ? ' (unverified)' : ''}.`);
  else parts.push('Deadline not stated.');
  if (card.url) parts.push(`Address: ${card.url}`);
  return parts.join(' ');
}

const SAFE_NAME = (id) => String(id ?? 'brief').replace(/[^A-Za-z0-9_-]/g, '') || 'brief';

/** Wires the "Make a card for WhatsApp" button and the share and download buttons. The card is drawn only when asked for. */
export function mountCard(doc, win) {
  const share = doc.querySelector('.share');
  if (!share || !share.dataset.card) return;
  let card;
  try { card = JSON.parse(share.dataset.card); } catch { return; }
  const make = doc.getElementById('card-make');
  const out = doc.getElementById('card-out');
  const canvas = doc.getElementById('card-canvas');
  const status = doc.getElementById('card-status');
  const say = (text) => { status.textContent = text; };
  let blob = null;

  const measure = (text, font) => {
    const ctx = canvas.getContext('2d');
    ctx.font = font;
    return ctx.measureText(text).width;
  };

  make.addEventListener('click', () => {
    const layout = layoutCard(card, measure, todayParts(new Date()));
    if (!layout.fits) {
      out.hidden = true;
      say('This brief has too much text for one card. Share the link instead.');
      return;
    }
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = CARD_COLORS.paper;
    ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
    ctx.fillStyle = CARD_COLORS.lime;
    ctx.fillRect(0, 0, CARD_WIDTH, 24);
    ctx.textBaseline = 'top';
    for (const item of layout.items) {
      ctx.font = item.font;
      ctx.fillStyle = item.color;
      ctx.fillText(item.text, item.x, item.y);
    }
    canvas.setAttribute('aria-label', describeCard(card, layout.passed));
    out.hidden = false;
    blob = null;
    say('Card ready. Share it or download it.');
  });

  const picture = () => new Promise((resolve, reject) => {
    if (blob) return resolve(blob);
    canvas.toBlob((made) => (made ? resolve((blob = made)) : reject(new Error('no image'))), 'image/png');
  });

  doc.getElementById('card-download').addEventListener('click', async () => {
    try {
      if (!win.URL || typeof win.URL.createObjectURL !== 'function' || !('download' in doc.createElement('a'))) {
        return say("Downloading images isn't supported in this browser.");
      }
      const url = win.URL.createObjectURL(await picture());
      const link = doc.createElement('a');
      link.href = url;
      link.download = `opportunitykit-${SAFE_NAME(card.briefId)}.png`;
      doc.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => win.URL.revokeObjectURL(url), 1000);
      say('Image downloaded.');
    } catch {
      say('Could not make the image here. Try another browser.');
    }
  });

  doc.getElementById('card-share').addEventListener('click', async () => {
    try {
      const file = new win.File([await picture()], `opportunitykit-${SAFE_NAME(card.briefId)}.png`, { type: 'image/png' });
      const nav = win.navigator;
      if (!nav || typeof nav.canShare !== 'function' || !nav.canShare({ files: [file] })) {
        return say("Sharing images isn't supported in this browser. Use Download image instead.");
      }
      await nav.share({ files: [file], title: clean(card.title) || 'Opportunity brief' });
      say('Shared.');
    } catch (err) {
      if (err && err.name === 'AbortError') return; // the person closed the share sheet
      say("Sharing images isn't supported in this browser. Use Download image instead.");
    }
  });
}
