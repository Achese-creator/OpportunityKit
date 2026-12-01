// Server-side HTML for brief pages. Every pasted or AI-produced string goes through esc(),
// so it is only ever shown as plain text.
import { FIELD_KEYS, UNSTATED_KEYS, checkLink, type Analysis, type FieldKey, type RuleStatus, type Status, type StoredFields, type StoredRule, type Unstated } from './extract';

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

export function page(title: string, description: string, body: string, script = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<link rel="stylesheet" href="/style.css">
</head>
<body>
<main class="wrap">
<header><a class="brand" href="/">OpportunityKit</a></header>
${body}
<footer class="foot"><a href="/">Got another opportunity? Create a brief.</a></footer>
</main>
${script}
</body>
</html>`;
}

function evidence(status: Status, quote: string | null): string {
  if (status === 'not_stated') return '';
  if (status === 'verified' && quote) {
    return `<figure class="evidence"><blockquote>${esc(quote)}</blockquote><figcaption><span class="badge ok">Quote found</span> in the announcement</figcaption></figure>`;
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
  return `<section class="check" aria-label="Can I apply?">
<button type="button" class="btn cta" id="open-check" aria-expanded="false" aria-controls="check-panel">Can I apply?</button>
<div class="check-panel" id="check-panel">
<p class="note">Answer these questions about yourself. Your answers stay on this page: they are not sent anywhere or saved, and reloading clears them.</p>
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

function documentsSection(analysis: Analysis): string {
  const items = analysis.documents.length === 0
    ? '<p class="value empty">None found. Check the original.</p>'
    : `<ul class="docs">${analysis.documents.map((d) => `<li><p class="value">${esc(d.name)}</p>${evidence(d.status, d.quote || null)}</li>`).join('')}</ul>`;
  return `<section class="field" aria-labelledby="f-documents"><h2 class="label" id="f-documents">Documents to submit</h2>${items}</section>`;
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

function fieldSection(key: FieldKey, fields: StoredFields, original: string): string {
  const f = fields[key];
  const value = f.value === null
    ? '<p class="value empty">Not stated</p>'
    : key === 'application_link' ? '' : `<p class="value${key === 'title' ? ' big' : ''}">${esc(f.value)}</p>`;
  const body = key === 'application_link' ? linkBody(f.value, original) : value;
  return `<section class="field" aria-labelledby="f-${key}">
<h2 class="label" id="f-${key}">${LABELS[key]}</h2>
${body}
${evidence(f.status, f.quote)}
</section>`;
}

const day = (iso: string): string => (typeof iso === 'string' ? iso.slice(0, 10) : '');

export function renderBrief(row: BriefRow): string {
  const fields = loadFields(row.fields_json);
  const title = fields.title.value;
  const deadline = fields.deadline.value;
  // Only briefs with eligibility data (format version 2) can be checked; older ones say so.
  const analysis = row.analysis_json === null ? null : loadAnalysis(row.analysis_json);
  const body = `<h1 class="eyebrow">Opportunity brief</h1>
${analysis ? checkPanel(analysis.rules, analysis.unstated) : NO_ELIGIBILITY}
${FIELD_KEYS.map((k) => fieldSection(k, fields, row.original_text)).join('\n')}
${analysis ? feeSection(analysis.fees) + '\n' + documentsSection(analysis) : ''}
<details class="original">
<summary>Full original announcement</summary>
<pre>${esc(row.original_text)}</pre>
</details>
<p class="disclaimer">Made from user-pasted text. Not verified with the organiser.</p>
<p class="meta">Created ${esc(day(row.created_at))} (UTC)</p>
<section class="share" aria-label="Share this brief" data-title="${esc(title ?? '')}" data-deadline="${esc(deadline ?? '')}">
<button type="button" class="btn" id="copy">Copy link</button>
<a class="btn alt" id="whatsapp" href="https://wa.me/" target="_blank" rel="noopener noreferrer">Share on WhatsApp</a>
<p id="copy-status" role="status" aria-live="polite"></p>
</section>`;
  const description = `Deadline: ${deadline ?? 'Not stated'}. Made from user-pasted text. Not verified with the organiser.`;
  return page(title ? `${title} · OpportunityKit` : 'Opportunity brief · OpportunityKit', description, body, '<script type="module" src="/brief.js"></script>' + (analysis ? '\n<script type="module" src="/check.js"></script>' : ''));
}

/** Records made by the early validation app. Shown as they are; never converted or re-extracted. */
export function renderLegacy(row: LegacyRow): string {
  const title = asString(row.title);
  const deadline = asString(row.deadline);
  const quote = asString(row.deadline_quote);
  const val = (v: string | null, big = false) => (v === null ? '<p class="value empty">Not stated</p>' : `<p class="value${big ? ' big' : ''}">${esc(v)}</p>`);
  const body = `<h1 class="eyebrow">Early validation record</h1>
${NO_ELIGIBILITY}
<section class="field" aria-labelledby="f-title"><h2 class="label" id="f-title">Title</h2>${val(title, true)}</section>
<section class="field" aria-labelledby="f-deadline"><h2 class="label" id="f-deadline">Deadline</h2>${val(deadline)}
${quote ? `<figure class="evidence"><blockquote class="doubt">${esc(quote)}</blockquote><figcaption><span class="badge warn">Unverified</span> Saved before quote checking existed.</figcaption></figure>` : ''}</section>
<p class="disclaimer">This record was made by an early test version, before briefs had source evidence. It has not been checked against the original text or with the organiser.</p>
<p class="meta">Created ${esc(day(String(row.created_at ?? '')))} (UTC)</p>`;
  return page(title ? `${title} · OpportunityKit` : 'Early validation record · OpportunityKit', 'An early validation record.', body);
}

export function renderNotFound(): string {
  return page('Brief not found · OpportunityKit', 'Brief not found.', '<h1 class="eyebrow">Brief not found</h1><p class="value">This link does not match a brief. Check that the whole link was copied.</p>');
}
