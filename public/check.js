// "Can I apply?" on the brief page. Everything happens in this tab:
//  - answers live only in the `answers` variable below. They are never sent anywhere, never logged, and never
//    written to a URL, cookie, localStorage or sessionStorage. This file makes no network requests at all.
//  - the Yes / No / Not sure buttons are created here, after load, so the browser has no form state to restore.
//  - all text is set with textContent, never as HTML.
import { evaluate } from './eligibility.js';
import { shareOffer } from './share.js'; // builds the "Share this opportunity" link; it is never given the answers or the result

const panel = document.getElementById('check-panel');
const opener = document.getElementById('open-check');
const resultBox = document.getElementById('result');
const progress = document.getElementById('progress'); // "2 of 3 answered", a polite live region (absent in older markup)
const items = [...document.querySelectorAll('.q')];

// Rebuild the rules from the page. The quote status was worked out on the server; the rest is the stored rule.
const rules = items.map((li) => ({
  id: li.dataset.id,
  mandatory: li.dataset.mandatory === '1',
  ambiguous: li.dataset.ambiguous === '1',
  passing_answer: li.dataset.passing,
  any_group: li.dataset.group === '' ? null : li.dataset.group,
  status: li.dataset.status,
}));
const byId = new Map(items.map((li) => [li.dataset.id, li]));

let answers = new Map(); // ruleId -> 'yes' | 'no' | 'unsure', in memory only (a Map, so any rule id is a safe key)

const ANSWER_LABELS = { yes: 'Yes', no: 'No', unsure: 'Not sure' };
const REASONS = {
  unanswered: "You haven't answered this question.",
  not_sure: 'You answered "Not sure".',
  ambiguous: "The announcement's wording here is vague or complicated, so it can't be decided for you.",
  unverified: "The quote for this requirement wasn't found in the announcement, so it can't be relied on.",
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clearResult() {
  resultBox.replaceChildren();
}

// Presentation only: how many questions have an answer. Nothing is required, and focus is never moved from here.
function updateProgress() {
  if (progress && items.length > 0) progress.textContent = `${answers.size} of ${items.length} answered`;
}

// Radio buttons are made here so each question's answer is a plain in-memory choice.
items.forEach((li, index) => {
  const holder = li.querySelector('.answers');
  holder.setAttribute('role', 'radiogroup');
  holder.setAttribute('aria-label', li.querySelector('.q-text').textContent);
  for (const value of ['yes', 'no', 'unsure']) {
    const label = el('label', 'choice');
    const input = el('input');
    input.type = 'radio';
    input.name = `q${index}`;
    input.value = value;
    input.autocomplete = 'off';
    input.addEventListener('change', () => {
      answers.set(li.dataset.id, value);
      clearResult(); // a result for older answers would be stale
      updateProgress();
    });
    label.append(input, el('span', undefined, ANSWER_LABELS[value]));
    holder.append(label);
  }
});

function startOver() {
  answers = new Map();
  for (const input of document.querySelectorAll('.answers input')) input.checked = false;
  clearResult();
  updateProgress();
}
updateProgress();

function evidenceNode(li) {
  const box = el('div', 'evidence');
  const quote = li.dataset.quote;
  const verified = li.dataset.status === 'verified' && quote !== '';
  if (quote !== '') {
    // Only a quote that was found gets the highlighter (<mark>); an unverified one keeps the warning style.
    const block = el('blockquote', verified ? '' : 'doubt');
    block.append(verified ? el('mark', undefined, quote) : el('span', undefined, quote));
    box.append(block);
  }
  const caption = el('p', 'caption');
  caption.append(el('span', verified ? 'badge ok' : 'badge warn', verified ? 'Quote found' : 'Unverified'));
  box.append(caption);
  return box;
}

function ruleNode(id, result, showReasons) {
  const li = byId.get(id);
  const node = el('li', 'decider');
  node.append(el('p', 'value', li.dataset.requirement));
  // Show the question the person actually answered: for a "no" requirement, the requirement text alone would read backwards.
  const question = li.querySelector('.q-text').textContent;
  node.append(el('p', 'caption', `${question} — Your answer: ${ANSWER_LABELS[answers.get(id)] ?? 'Not answered'}`));
  if (showReasons) {
    const ul = el('ul', 'reasons');
    for (const reason of result.rules[id].reasons) ul.append(el('li', undefined, REASONS[reason]));
    node.append(ul);
  }
  node.append(evidenceNode(li));
  return node;
}

function showResult() {
  const result = evaluate(rules, answers);
  clearResult();
  resultBox.append(el('h3', `result-label ${result.overall}`, result.label));

  if (result.groups.length === 0) {
    resultBox.append(el('p', undefined, 'No mandatory requirements were found in the announcement, so nothing can be confirmed here. Check the original announcement.'));
  } else {
    const intro = {
      not_eligible: 'These requirements decided it:',
      need_to_confirm: 'These requirements still need confirming:',
      meets: 'These requirements decided it:',
    }[result.overall];
    resultBox.append(el('p', undefined, intro));
    const wanted = new Set(result.deciding);
    const list = el('ul', 'deciders');
    for (const group of result.groups) {
      const ids = group.ruleIds.filter((id) => wanted.has(id));
      if (ids.length === 0) continue;
      for (const id of ids) list.append(ruleNode(id, result, result.overall === 'need_to_confirm'));
      if (group.ruleIds.length > 1) {
        list.lastChild.append(el('p', 'caption', 'One of several alternatives: meeting any one of them is enough.'));
      }
    }
    resultBox.append(list);
  }
  if (rules.some((r) => !r.mandatory)) resultBox.append(el('p', 'caption', "Preferred criteria don't affect this result."));
  const shareBox = shareOffer(document, window); // the brief only: title, deadline and link
  if (shareBox) resultBox.append(shareBox);
  resultBox.focus();
}

document.getElementById('see-result').addEventListener('click', showResult);
document.getElementById('start-over').addEventListener('click', startOver);

// The panel starts closed. Without JavaScript it simply stays open (the buttons just aren't there).
function setOpen(open) {
  panel.hidden = !open;
  opener.setAttribute('aria-expanded', String(open));
}
opener.addEventListener('click', () => setOpen(panel.hidden));
setOpen(false);

// Back/forward can bring this page back from the browser's page cache with our memory intact: start clean.
window.addEventListener('pageshow', (event) => { if (event.persisted) startOver(); });
