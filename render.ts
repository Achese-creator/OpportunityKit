// Server-side HTML for brief pages. Every pasted or AI-produced string goes through esc(),
// so it is only ever shown as plain text.
import { FIELD_KEYS, UNSTATED_KEYS, checkLink, type Analysis, type FieldKey, type RuleStatus, type Status, type StoredFields, type StoredRule, type Unstated } from './extract';
import { checkSignals, organiserQuestions, type Question, type Signal } from './signals';

export const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const LABELS: Record<FieldKey, string> = {
  title: 'Title',
  organisation: 'Organisation',
  type: 'Type',
  deadline: 'Deadline',
  application_link: 'Application link',
};

const STATUSES: readonly Status[] = ['verified', 'unverified', 'not_stated'];

export type BriefRow = { id: string; original_text: string; fields_json: string; analysis_json: string | null; format_version: number; created_at: string };
export type LegacyRow = { id: string; title: unknown; deadline: unknown; deadline_quote: unknown; created_at: unknown };

const asString = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Read stored fields defensively: anything missing or malformed shows as "Not stated". */
export function loadFields(json: string): StoredFields {
  let raw: any = {};
  try { raw = JSON.parse(json) ?? {}; } catch { /* treated as empty */ }
  const out = {} as StoredFields;
  for (const key of FIELD_KEYS) {
    const f = raw?.[key];
    const value = asString(f?.value);
    const quote = asString(f?.quote);
    const status: Status = value === null ? 'not_stated' : STATUSES.includes(f?.status) ? f.status : 'unverified';
    out[key] = { value, quote, status };
  }
  return out;
}

const asBool = (v: unknown): boolean => v === true;
const rs = (v: unknown): RuleStatus => (v === 'verified' ? 'verified' : 'unverified'); // anything unexpected is not trusted

/** Read stored eligibility data defensively. Malformed entries are skipped; unknown "unstated" flags are not claimed. */
export function loadAnalysis(json: string): Analysis {
  let raw: any = {};
  try { raw = JSON.parse(json) ?? {}; } catch { /* treated as empty */ }
  const rules: StoredRule[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(raw.rules) ? raw.rules : []) {
    const id = asString(r?.id);
    const requirement = asString(r?.requirement);
    const question = asString(r?.question);
    if (!id || seen.has(id) || !requirement || !question || (r.passing_answer !== 'yes' && r.passing_answer !== 'no')) continue;
    seen.add(id);
    rules.push({
      id, requirement, question, quote: asString(r.quote) ?? '', mandatory: asBool(r.mandatory), ambiguous: asBool(r.ambiguous),
      passing_answer: r.passing_answer, any_group: asString(r.any_group), status: rs(r.status),
    });
  }
  const documents = (Array.isArray(raw.documents) ? raw.documents : [])
    .filter((d: any) => asString(d?.name))
    .map((d: any) => ({ name: d.name as string, quote: asString(d.quote) ?? '', status: rs(d.status) }));
  const fv = asString(raw.fees?.value);
  const fees = fv === null
    ? { value: null, quote: null, status: 'not_stated' as const }
    : { value: fv, quote: asString(raw.fees?.quote), status: rs(raw.fees?.status) };
  const unstated = {} as Unstated;
  for (const k of UNSTATED_KEYS) unstated[k] = raw.unstated?.[k] === true;
  return { rules, documents, fees, unstated };
}

// The one header navigation, the same on every page (the static pages repeat this markup). `active` marks the page itself
// (aria-current="page") or the part of the site a page belongs to (aria-current="true"); a brief belongs to none of them.
export type NavKey = 'home' | 'workspace' | 'boards' | 'library';
export type NavActive = { key: NavKey; current: 'page' | 'true' } | null;
const NAV: [NavKey, string, string][] = [['home', '/', 'Home'], ['workspace', '/workspace', 'Create a brief'], ['boards', '/boards/new', 'Boards'], ['library', '/library', 'My library']];
export const siteNav = (active: NavActive): string =>
  NAV.map(([key, href, text]) => `<a class="nav-link" href="${href}"${active?.key === key ? ` aria-current="${active.current}"` : ''}>${text}</a>`).join('\n');

export function page(title: string, description: string, body: string, script = '', canonicalUrl: string | null = null, ogTitle: string = title, active: NavActive = null): string {
  // canonical and og:url exist only when a public address is configured, and then always with that address.
  const canonical = canonicalUrl ? `\n<link rel="canonical" href="${esc(canonicalUrl)}">\n<meta property="og:url" content="${esc(canonicalUrl)}">` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta property="og:title" content="${esc(ogTitle)}">
<meta property="og:description" content="${esc(description)}">${canonical}
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header class="site-head">
<div class="inner bar">
<a class="brand" href="/">OpportunityKit</a>
<nav class="nav" aria-label="Main navigation">
${siteNav(active)}
</nav>
</div>
</header>
<main class="inner narrow wrap" id="main">
${body}
</main>
<footer class="site-foot">
<div class="inner narrow">
<p><a class="foot-link" href="/workspace">Got another opportunity? Create a brief.</a></p>
</div>
</footer>
${script}
</body>
</html>`;
}

function evidence(status: Status, quote: string | null): string {
  if (status === 'not_stated') return '';
  if (status === 'verified' && quote) {
    return `<figure class="evidence"><blockquote><mark>${esc(quote)}</mark></blockquote><figcaption><span class="badge ok">Quote found</span> in the announcement</figcaption></figure>`;
  }
  const shown = quote ? `<blockquote class="doubt">${esc(quote)}</blockquote>` : '';
  const why = quote ? 'This quote was not found in the announcement text.' : 'No supporting quote was given.';
  return `<figure class="evidence">${shown}<figcaption><span class="badge warn">Unverified</span> ${why}</figcaption></figure>`;
}

function linkBody(value: string | null, original: string): string {
  const check = checkLink(value, original);
  if (value === null) return '<p class="value empty">Not stated</p>';
  if (!check.ok) {
    return `<p class="value">${esc(value)}</p><p class="note">Not clickable. ${esc(check.reason)}</p>`;
  }
  return `<p class="value"><a class="link" href="${esc(check.href)}" target="_blank" rel="noopener noreferrer nofollow">${esc(value)}</a></p>
<p class="note">Domain: <strong>${esc(check.host)}</strong>. This link was found in the announcement. It has not been verified as trustworthy.</p>`;
}

const UNSTATED_LABELS: Record<(typeof UNSTATED_KEYS)[number], string> = {
  age: 'Age', location_nationality: 'Location or nationality', education: 'Education', experience: 'Experience',
};
const NO_ELIGIBILITY = '<p class="note" id="no-eligibility">Eligibility check isn\'t available for this older brief.</p>';

// The "Can I apply?" panel. The questions are plain text here; check.js adds the Yes / No / Not sure buttons in
// the browser (so they can never be restored by form restore) and works the result out locally.
function checkPanel(rules: StoredRule[], unstated: Unstated): string {
  const questions = rules.length === 0
    ? '<p class="note">No eligibility requirements were found in the announcement. Check the original.</p>'
    : `<ol class="questions">${rules.map((r) => `
<li class="q" data-id="${esc(r.id)}" data-mandatory="${r.mandatory ? '1' : '0'}" data-ambiguous="${r.ambiguous ? '1' : '0'}" data-passing="${r.passing_answer}" data-group="${esc(r.any_group ?? '')}" data-status="${r.status}" data-requirement="${esc(r.requirement)}" data-quote="${esc(r.quote)}">
<p class="q-text">${esc(r.question)}</p>
${r.mandatory ? '' : '<p class="tag">Preferred, doesn\'t affect your result</p>'}
${r.ambiguous ? '<p class="note">The wording here is vague or complicated, so it can\'t settle your result on its own.</p>' : ''}
<details class="q-quote"><summary>Show quote</summary>${evidence(r.status, r.quote || null)}</details>
<div class="answers"></div>
</li>`).join('')}</ol>`;
  const missing = UNSTATED_KEYS.filter((k) => unstated[k]);
  const notStated = missing.length === 0 ? '' : `<div class="unstated"><h3 class="label">Not mentioned</h3><ul>${missing.map((k) => `<li>${UNSTATED_LABELS[k]}: Not stated in the announcement</li>`).join('')}</ul></div>`;
  return `<section class="check" aria-labelledby="f-check">
<h2 class="label" id="f-check">Eligibility check</h2>
<button type="button" class="btn cta" id="open-check" aria-expanded="false" aria-controls="check-panel">Can I apply?</button>
<div class="check-panel" id="check-panel">
<p class="note">Answer these questions about yourself. Your answers stay on this page: they are not sent anywhere or saved, and reloading clears them. You don't have to answer every question.</p>
<p class="progress" id="progress" role="status" aria-live="polite"></p>
${questions}
<div class="check-actions">
<button type="button" class="btn" id="see-result">See my result</button>
<button type="button" class="btn alt" id="start-over">Start over</button>
</div>
<div id="result" class="result" role="status" aria-live="polite" tabindex="-1"></div>
${notStated}
<p class="disclaimer">Based on AI-read requirements. Check the original announcement.</p>
</div>
</section>`;
}

// The document checklist. The tick boxes are added in the browser by checklist.js (not written here), so the browser has
// no form state to restore. The server only lists the documents; a document's position in this stored list is its key.
function documentsSection(analysis: Analysis, briefId: string): string {
  const items = analysis.documents.length === 0
    ? '<p class="value empty">None found. Check the original.</p>'
    : `<ul class="docs">${analysis.documents.map((d, i) => `<li class="doc" data-index="${i}">
<label class="doc-line"><span class="doc-name">${esc(d.name)}</span></label>
${d.status === 'verified' ? '' : '<p class="caption"><span class="badge warn">Unverified</span> The quote was not found in the announcement.</p>'}
<details class="q-quote"><summary>Show quote</summary>${evidence(d.status, d.quote || null)}</details>
</li>`).join('')}</ul>
<p id="checklist-status" class="caption" role="status" aria-live="polite"></p>`;
  return `<section class="field" aria-labelledby="f-documents"><h2 class="label" id="f-documents">Document checklist</h2>
<div id="checklist" data-brief="${esc(briefId)}">
${analysis.documents.length === 0 ? '' : '<p class="caption">Tick off each document as you get it ready. Ticks are kept on this device only.</p>'}
${items}
</div></section>`;
}

/** A short status line that is always visible. The full quote sits under "Source evidence". */
function statusLine(status: Status): string {
  if (status === 'verified') return '<p class="caption"><span class="badge ok">Quote found</span> in the announcement. See Source evidence.</p>';
  if (status === 'unverified') return '<p class="caption"><span class="badge warn">Unverified</span> The quote was not found in the announcement.</p>';
  return ''; // "Not stated" is shown as the value itself
}

function feeSection(fees: Analysis['fees']): string {
  if (fees.value === null) return '';
  return `<section class="field warning" aria-labelledby="f-fees">
<h2 class="label" id="f-fees">Warning: a fee was found</h2>
<p class="value">${esc(fees.value)}</p>
${evidence(fees.status, fees.quote)}
<p class="note">Check the original announcement before you pay anything.</p>
</section>`;
}

// Title, organisation and type are one description list: each is a term with its value and status. A stated title is the page's
// h1, and its term stays in the page for screen readers only, because the heading already says what it is.
function metaItem(key: 'title' | 'organisation' | 'type', fields: StoredFields): string {
  const f = fields[key];
  const value = f.value === null
    ? '<p class="value empty">Not stated</p>'
    : key === 'title' ? `<h1 class="value big">${esc(f.value)}</h1>` : `<p class="value">${esc(f.value)}</p>`;
  const labelClass = key === 'title' && f.value !== null ? 'label sr-only' : 'label';
  return `<div class="field meta-item" data-meta="${key}"><dt class="${labelClass}" id="f-${key}">${LABELS[key]}</dt><dd>${value}
${statusLine(f.status)}</dd></div>`;
}

// full: the quote is shown under the value (the deadline). Otherwise only the status shows here, and the quote is in Source evidence.
function fieldSection(key: FieldKey, fields: StoredFields, original: string, full = false): string {
  const f = fields[key];
  const value = f.value === null
    ? '<p class="value empty">Not stated</p>'
    : key === 'application_link' ? '' : `<p class="value${key === 'title' ? ' big' : ''}">${esc(f.value)}</p>`;
  const body = key === 'application_link' ? linkBody(f.value, original) : value;
  return `<section class="field" aria-labelledby="f-${key}">
<h2 class="label" id="f-${key}">${LABELS[key]}</h2>
${body}
${full ? evidence(f.status, f.quote) : statusLine(f.status)}
</section>`;
}

// The configured public address of this brief, for the copied link, WhatsApp text and calendar file. Absent when none is configured.
const urlAttr = (url: string | null): string => (url ? ` data-url="${esc(url)}"` : '');

// "Delete this brief". Hidden until deletion.js finds a delete key on this device, so nobody else ever sees the button.
// The key itself is never in the page: it lives only in this device's storage.
function deleteSection(briefId: string): string {
  return `<section class="delete" id="delete" aria-labelledby="f-delete" data-brief="${esc(briefId)}" hidden>
<h2 class="label" id="f-delete">Delete this brief</h2>
<p class="caption">You created this brief on this device, so you can remove it.</p>
<button type="button" class="btn danger" id="delete-open">Delete this brief</button>
<div id="delete-confirm" class="delete-confirm" hidden>
<p class="note">This permanently removes the brief and the announcement text for everyone who has the link. It cannot be undone, and the link will say the brief was removed.</p>
<button type="button" class="btn danger" id="delete-yes">Yes, delete this brief</button>
<button type="button" class="btn alt" id="delete-cancel">Cancel</button>
</div>
<p id="delete-status" class="caption" role="status" aria-live="polite"></p>
</section>`;
}

// Where the timeline is worked out. The browser does it (timeline.js) from the stored deadline, its quote and its status.
function timelineSection(f: StoredFields['deadline'], title: string | null, briefId: string, url: string | null): string {
  return `<section class="field timeline" id="timeline" aria-labelledby="f-timeline"${urlAttr(url)} data-deadline="${esc(f.value ?? '')}" data-quote="${esc(f.quote ?? '')}" data-deadline-status="${f.status}" data-title="${esc(title ?? '')}" data-brief="${esc(briefId)}">
<h2 class="label" id="f-timeline">Preparation timeline</h2>
<div id="timeline-body"><p class="note">The timeline is worked out in your browser, so it needs JavaScript.</p></div>
<p id="timeline-status" class="caption" role="status" aria-live="polite"></p>
</section>`;
}

// What the WhatsApp card may show: public brief data only. Eligibility answers and results never leave the browser,
// and only verified requirements are listed, so the card never repeats a requirement the announcement does not support.
export type CardData = {
  briefId: string; title: string | null; organisation: string | null; type: string | null;
  deadline: string | null; deadlineStatus: Status; requirements: string[] | null; moreRequirements: number; url: string | null;
};
export const CARD_REQUIREMENTS = 3;

export function cardData(fields: StoredFields, analysis: Analysis | null, briefId: string, url: string | null): CardData {
  const mandatory = analysis ? analysis.rules.filter((r) => r.mandatory && r.status === 'verified').map((r) => r.requirement) : null;
  return {
    briefId,
    title: fields.title.value,
    organisation: fields.organisation.value,
    type: fields.type.value,
    deadline: fields.deadline.value,
    deadlineStatus: fields.deadline.status,
    requirements: mandatory === null ? null : mandatory.slice(0, CARD_REQUIREMENTS),
    moreRequirements: mandatory === null ? 0 : Math.max(0, mandatory.length - CARD_REQUIREMENTS),
    url,
  };
}

// Hidden until brief.js has wired the buttons, so no button is ever shown dead. The card's data goes in one attribute,
// which the browser turns into the picture (card.js). The card button and its picture are only shown once it is drawn.
function shareSection(title: string | null, f: StoredFields['deadline'], url: string | null, card: CardData): string {
  return `<section class="share" aria-labelledby="f-share"${urlAttr(url)} data-title="${esc(title ?? '')}" data-deadline="${esc(f.value ?? '')}" data-deadline-status="${f.status}" data-brief="${esc(card.briefId)}" data-card="${esc(JSON.stringify(card))}" hidden>
<h2 class="label" id="f-share">Share this brief</h2>
<button type="button" class="btn alt" id="copy">Copy link</button>
<a class="btn" id="whatsapp" href="https://wa.me/" target="_blank" rel="noopener noreferrer">Share on WhatsApp</a>
<a class="btn alt" id="add-to-board" href="/boards/new?brief=${esc(card.briefId)}">Add to a board</a>
<p id="copy-status" role="status" aria-live="polite"></p>
<div class="card-tool" id="card-tool">
<p class="caption">A picture with the title, deadline and address, made in your browser. Nothing is sent anywhere.</p>
<button type="button" class="btn alt" id="card-make" aria-controls="card-out">Make a card for WhatsApp</button>
<div id="card-out" class="card-out" hidden>
<canvas id="card-canvas" class="card-canvas" width="1080" height="1350" role="img" aria-label="WhatsApp card for this brief"></canvas>
<div class="card-actions">
<button type="button" class="btn" id="card-share">Share image</button>
<button type="button" class="btn alt" id="card-download">Download image</button>
</div>
</div>
<p id="card-status" class="caption" role="status" aria-live="polite"></p>
</div>
</section>`;
}

// "Check before you apply": plain-code signals. Each quotation is an exact sentence from the announcement and is labelled as one.
// The one signal with no quotation (no organiser named) shows an explanation instead, in its own style.
function signalsSection(signals: Signal[]): string {
  if (signals.length === 0) return '';
  const items = signals.map((s) => `<li class="signal" data-signal="${esc(s.id)}">
<p class="signal-title">${esc(s.title)}</p>
<p class="signal-check">${esc(s.check)}</p>
${s.quote === undefined ? `<p class="signal-note">${esc(s.note ?? '')}</p>` : `<p class="signal-source">From the announcement</p>\n<blockquote class="signal-quote">${esc(s.quote)}</blockquote>`}
</li>`).join('');
  return `<section class="field signals" id="signals" aria-labelledby="f-signals">
<h2 class="label" id="f-signals">Check before you apply</h2>
<p class="caption">These are signals found in the announcement. They are not proof that anything is wrong, and some real opportunities have them. Check the original source.</p>
<ul class="signal-list">${items}</ul>
</section>`;
}

// "Ask the organiser": the browser (questions.js) builds the copied message from these items, so the copy and the list always match.
function askSection(questions: Question[], title: string | null): string {
  if (questions.length === 0) return '';
  return `<section class="field organiser" id="organiser" aria-labelledby="f-ask" data-title="${esc(title ?? '')}">
<h2 class="label" id="f-ask">Ask the organiser</h2>
<p class="caption">Things the announcement does not say. Copy them into a message to the organiser.</p>
<ol class="organiser-list" id="organiser-list">${questions.map((q) => `<li>${esc(q.text)}</li>`).join('')}</ol>
<button type="button" class="btn alt" id="organiser-copy">Copy questions</button>
<p id="organiser-status" class="caption" role="status" aria-live="polite"></p>
<textarea id="organiser-text" class="copy-text" rows="8" readonly hidden aria-label="Questions to copy"></textarea>
</section>`;
}

// Every quote and its status in one collapsed place. (The page also shows the status next to each item.)
function sourceEvidence(fields: StoredFields, analysis: Analysis | null): string {
  const item = (label: string, value: string | null, status: Status, quote: string | null) =>
    `<li class="ev"><p class="label">${esc(label)}</p>${value === null ? '<p class="value empty">Not stated</p>' : `<p class="value small">${esc(value)}</p>`}${evidence(status, quote)}</li>`;
  const rows = [
    ...FIELD_KEYS.map((k) => item(LABELS[k], fields[k].value, fields[k].status, fields[k].quote)),
    ...(analysis ? [
      ...analysis.rules.map((r) => item(`Requirement${r.mandatory ? '' : ' (preferred)'}`, r.requirement, r.status, r.quote || null)),
      ...analysis.documents.map((d) => item('Document', d.name, d.status, d.quote || null)),
      ...(analysis.fees.value === null ? [] : [item('Fee', analysis.fees.value, analysis.fees.status, analysis.fees.quote)]),
    ] : []),
  ];
  return `<details class="original" id="source-evidence">
<summary>Source evidence</summary>
<ul class="ev-list">${rows.join('\n')}</ul>
</details>`;
}

// "Save to my library". Hidden until library.js has wired the button. It carries only the public brief data the library keeps
// (escaped data attributes); the browser's own storage does the rest, and nothing is sent anywhere.
function librarySection(fields: StoredFields, briefId: string, documents: number | null): string {
  const d = fields.deadline;
  return `<section class="field" id="library-save" aria-labelledby="f-library" data-brief="${esc(briefId)}" data-title="${esc(fields.title.value ?? '')}" data-organisation="${esc(fields.organisation.value ?? '')}" data-deadline="${esc(d.value ?? '')}" data-quote="${esc(d.quote ?? '')}" data-deadline-status="${d.value === null ? 'not_stated' : d.status}"${documents === null ? '' : ` data-documents="${documents}"`} hidden>
<h2 class="label" id="f-library">My library</h2>
<p class="caption">Keep this opportunity in a list on this device and track your progress. Nothing is sent to the server.</p>
<button type="button" class="btn alt" id="library-toggle" aria-pressed="false">Save to my library</button>
<a class="btn alt" id="library-link" href="/library" hidden>Open my library</a>
<p id="library-warning" class="note" hidden></p>
<p id="library-status" class="caption" role="status" aria-live="polite"></p>
</section>`;
}

const day = (iso: string): string => (typeof iso === 'string' ? iso.slice(0, 10) : '');
/** Shorten text for link previews without cutting a character in half. */
export const clip = (s: string, max: number): string => { const chars = Array.from(s.replace(/\s+/g, ' ').trim()); return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join(''); };

export function renderBrief(row: BriefRow, baseUrl: string | null = null): string {
  const publicUrl = baseUrl ? `${baseUrl}/r/${row.id}` : null;
  const fields = loadFields(row.fields_json);
  const title = fields.title.value;
  const deadline = fields.deadline.value;
  // Only briefs with eligibility data (format version 2) can be checked; older ones say so.
  const analysis = row.analysis_json === null ? null : loadAnalysis(row.analysis_json);
  // Order: title, organisation, type, deadline (with its quote), "Can I apply?", application link with any fee warning,
  // "Check before you apply", "Ask the organiser", document checklist, timeline, sharing, source evidence and the original,
  // then the disclaimer. Older briefs have no eligibility, fee or document data, so those parts are left out rather than shown empty.
  // The page always has exactly one h1: the title when there is one, otherwise a plain "Opportunity brief" heading.
  const body = `${title === null ? '<h1 class="sr-only">Opportunity brief</h1>\n' : ''}<div class="summary">
<dl class="brief-head">
${metaItem('title', fields)}
${metaItem('organisation', fields)}
${metaItem('type', fields)}
</dl>
${fieldSection('deadline', fields, row.original_text, true)}
<p class="caption caveat">A found quote only shows that the words appear in the announcement. It does not prove they were read correctly, so read the quote yourself.</p>
</div>
${analysis ? checkPanel(analysis.rules, analysis.unstated) : NO_ELIGIBILITY}
${fieldSection('application_link', fields, row.original_text)}
${analysis ? feeSection(analysis.fees) : ''}
${analysis ? signalsSection(checkSignals(row.original_text, fields)) : ''}
${analysis ? askSection(organiserQuestions(analysis, fields), title) : ''}
${analysis ? documentsSection(analysis, row.id) : ''}
${timelineSection(fields.deadline, title, row.id, publicUrl)}
${shareSection(title, fields.deadline, publicUrl, cardData(fields, analysis, row.id, publicUrl))}
${librarySection(fields, row.id, analysis ? analysis.documents.length : null)}
${sourceEvidence(fields, analysis)}
<details class="original">
<summary>Full original announcement</summary>
<pre>${esc(row.original_text)}</pre>
</details>
<p class="disclaimer">Made from user-pasted text. Not verified with the organiser.</p>
<p class="meta">Created ${esc(day(row.created_at))} (UTC)</p>
${analysis ? deleteSection(row.id) : ''}`;
  // The preview tags below are in the first HTML the server sends, so link previews work without any JavaScript.
  // canonical and og:url use the configured public address only (never the Host or forwarded headers); without one they are left out.
  const mark = deadline !== null && fields.deadline.status !== 'verified' ? ' (unverified)' : '';
  const description = `Deadline: ${clip(deadline ?? 'Not stated', 120)}${mark}. Check if you can apply. Made from user-pasted text. Not verified with the organiser.`;
  return page(title ? `${clip(title, 160)} · OpportunityKit` : 'Opportunity brief · OpportunityKit', description, body, '<script type="module" src="/brief.js"></script>' + (analysis ? '\n<script type="module" src="/check.js"></script>' : ''), publicUrl);
}

/** Records made by the early validation app. Shown as they are; never converted or re-extracted. */
export function renderLegacy(row: LegacyRow): string {
  const title = asString(row.title);
  const deadline = asString(row.deadline);
  const quote = asString(row.deadline_quote);
  const val = (v: string | null, big = false) => (v === null ? '<p class="value empty">Not stated</p>' : `<p class="value${big ? ' big' : ''}">${esc(v)}</p>`);
  const body = `<h1 class="kicker">Early validation record</h1>
${NO_ELIGIBILITY}
<section class="field" aria-labelledby="f-title"><h2 class="label" id="f-title">Title</h2>${val(title, true)}</section>
<section class="field" aria-labelledby="f-deadline"><h2 class="label" id="f-deadline">Deadline</h2>${val(deadline)}
${quote ? `<figure class="evidence"><blockquote class="doubt">${esc(quote)}</blockquote><figcaption><span class="badge warn">Unverified</span> Saved before quote checking existed.</figcaption></figure>` : ''}</section>
<p class="disclaimer">This record was made by an early test version, before briefs had source evidence. It has not been checked against the original text or with the organiser.</p>
<p class="meta">Created ${esc(day(String(row.created_at ?? '')))} (UTC)</p>`;
  return page(title ? `${title} · OpportunityKit` : 'Early validation record · OpportunityKit', 'An early validation record.', body);
}

export function renderRemoved(): string {
  return page('Brief removed · OpportunityKit', 'This brief was removed.', '<section class="state"><h1>Brief removed</h1><p class="value">This brief was removed.</p><p class="caption">The announcement text was deleted, so this link no longer opens a brief.</p><a class="btn" href="/workspace">Create a new brief</a></section>');
}

export function renderNotFound(): string {
  return page('Brief not found · OpportunityKit', 'Brief not found.', '<section class="state"><h1>Brief not found</h1><p class="value">This link does not match a brief. Check that the whole link was copied.</p><a class="btn" href="/workspace">Create a new brief</a></section>');
}
