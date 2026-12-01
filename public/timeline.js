// The suggested preparation timeline and the "Add to calendar" button. Plain code, worked out in the browser
// from today's date. Nothing is sent anywhere and nothing is stored. All text is set with textContent.
import { dayNumber, addDays, findZone, formatDate, fromDayNumber, readDate, sameDay, todayParts } from './dates.js';
import { buildIcs } from './calendar.js';
import { pageUrl } from './share.js';

export const STEPS = ['Check eligibility', 'Prepare documents', 'Review', 'Submit'];

/**
 * Decides whether the deadline is exact enough to build a timeline from.
 * deadline: { value, quote, status } as stored. Returns { ok: true, date, zone } or { ok: false, reason }.
 * Every condition must hold, and none of it is guessed: the quote was found in the announcement, the deadline
 * and its quote each hold exactly one acceptable date, and the two dates are the same day.
 */
export function assessDeadline({ value, quote, status }) {
  if (!value) return { ok: false, reason: 'No deadline was stated in the announcement.' };
  if (status !== 'verified' || !quote) return { ok: false, reason: "The deadline's quote was not found in the announcement, so it can't be relied on for a timeline." };
  const fromValue = readDate(value);
  if (!fromValue.ok) return { ok: false, reason: `The stated deadline ${fromValue.why}.` };
  const fromQuote = readDate(quote);
  if (!fromQuote.ok) return { ok: false, reason: `The deadline's quote ${fromQuote.why}.` };
  if (!sameDay(fromValue.date, fromQuote.date)) return { ok: false, reason: 'The deadline and its quote show different dates.' };
  return { ok: true, date: fromValue.date, zone: findZone(`${value} ${quote}`) };
}

/**
 * Suggested dates for the four steps. today and deadline are calendar days { y, m, d }.
 *  - deadline before today: 'passed', no steps.
 *  - 0 to 2 days away: 'close', all four steps today.
 *  - more than 2 days away: 'upcoming', spread in order from today to 2 days before the deadline
 *    (in a short window some steps share a date).
 */
export function buildTimeline(deadline, today) {
  const daysLeft = dayNumber(deadline) - dayNumber(today);
  if (daysLeft < 0) return { state: 'passed', daysLeft, steps: [] };
  if (daysLeft <= 2) return { state: 'close', daysLeft, steps: STEPS.map((label) => ({ label, date: today })) };
  const span = daysLeft - 2;
  const steps = STEPS.map((label, i) => ({ label, date: fromDayNumber(dayNumber(today) + Math.round((i * span) / (STEPS.length - 1))) }));
  return { state: 'upcoming', daysLeft, steps };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Fills #timeline-body on the brief page. `now` is a Date (tests pass a fixed one). win supplies location, URL and Blob. */
export function mountTimeline(doc, win, now = new Date()) {
  const section = doc.getElementById('timeline');
  const body = doc.getElementById('timeline-body');
  const status = doc.getElementById('timeline-status');
  if (!section || !body) return;
  const data = section.dataset;
  const assessed = assessDeadline({ value: data.deadline, quote: data.quote, status: data.deadlineStatus });
  const nodes = [];

  if (!assessed.ok) {
    nodes.push(el(doc, 'p', 'note', `No timeline: ${assessed.reason}`), el(doc, 'p', 'caption', 'Check the original announcement for the deadline.'));
    body.replaceChildren(...nodes);
    return;
  }

  const today = todayParts(now);
  const plan = buildTimeline(assessed.date, today);
  const deadlineText = formatDate(assessed.date);

  if (plan.state === 'passed') {
    nodes.push(el(doc, 'p', 'note warn-note', `This deadline (${deadlineText}) appears to have passed. No timeline is shown.`));
  } else {
    const when = plan.daysLeft === 0 ? 'The deadline is today.' : `${plural(plan.daysLeft, 'day')} until the deadline (${deadlineText}).`;
    nodes.push(el(doc, 'p', 'value', plan.state === 'close' ? `This deadline is very close. ${when}` : when));
    if (plan.state === 'close') nodes.push(el(doc, 'p', 'caption', 'All four steps are suggested for today.'));
    const list = el(doc, 'ol', 'steps-list');
    for (const step of plan.steps) {
      const item = el(doc, 'li', 'step');
      item.append(el(doc, 'span', 'badge neutral', 'Suggested'), el(doc, 'span', 'step-text', ` ${step.label}`), el(doc, 'span', 'step-date', ` · ${formatDate(step.date)}`));
      list.append(item);
    }
    nodes.push(list);
  }

  nodes.push(el(doc, 'p', 'caption', assessed.zone
    ? `The announcement mentions a time zone (${assessed.zone}). Times are not converted: check the original for the exact time.`
    : 'No time zone stated. Submit early and check the original.'));

  if (plan.state !== 'passed') {
    const button = el(doc, 'button', 'btn alt', 'Add to calendar');
    button.type = 'button';
    button.addEventListener('click', () => {
      try {
        const ics = buildIcs({ title: data.title, date: assessed.date, url: pageUrl(data, win.location), briefId: data.brief, now: new Date() });
        const href = win.URL.createObjectURL(new win.Blob([ics], { type: 'text/calendar;charset=utf-8' }));
        const link = el(doc, 'a');
        link.href = href;
        link.download = 'deadline.ics'; // a fixed name, never taken from the announcement
        doc.body.append(link);
        link.click();
        link.remove();
        win.URL.revokeObjectURL(href);
        if (status) status.textContent = 'Calendar file created. Open it to add the deadline to your calendar.';
      } catch {
        if (status) status.textContent = "Couldn't create the calendar file on this device.";
      }
    });
    nodes.push(button);
  }
  body.replaceChildren(...nodes);
}
