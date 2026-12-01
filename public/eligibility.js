// The "Can I apply?" result logic. One pure function, imported by the brief page in the browser
// and by the tests, so both run exactly the same code. No I/O, no storage, no network.
//
// rules:   [{ id, mandatory, ambiguous, passing_answer: 'yes'|'no', any_group: string|null, status: 'verified'|'unverified' }]
// answers: a Map of ruleId -> 'yes' | 'no' | 'unsure' (a plain object also works); a missing id means unanswered.
//          Rule ids come from the AI, so they are only ever looked up as own keys, never through the prototype.

export const PASS = 'PASS';
export const FAIL = 'FAIL';
export const UNKNOWN = 'UNKNOWN';

export const RESULT_LABELS = {
  not_eligible: 'Not eligible',
  need_to_confirm: 'Need to confirm',
  meets: 'You meet the stated requirements', // never the bare word "Eligible"
};

/** State of one rule, plus every reason it cannot be decided. */
export function ruleState(rule, answer) {
  const reasons = [];
  if (answer !== 'yes' && answer !== 'no' && answer !== 'unsure') reasons.push('unanswered');
  if (answer === 'unsure') reasons.push('not_sure');
  if (rule.ambiguous === true) reasons.push('ambiguous');
  if (rule.status !== 'verified') reasons.push('unverified'); // anything but a confirmed quote is untrusted
  if (reasons.length > 0) return { state: UNKNOWN, reasons };
  return { state: answer === rule.passing_answer ? PASS : FAIL, reasons };
}

/**
 * Returns { overall, label, rules, groups, deciding }.
 *  overall:  'not_eligible' | 'need_to_confirm' | 'meets'
 *  rules:    { [id]: { state, reasons } } for every rule (preferred ones are shown but never counted)
 *  groups:   mandatory rules only: [{ key, ruleIds, state }]
 *  deciding: ids of the rules that decided the overall result
 */
export function evaluate(rules, answers = new Map()) {
  const answerFor = (id) => (answers instanceof Map ? answers.get(id) : Object.hasOwn(answers, id) ? answers[id] : undefined);
  const states = Object.create(null); // no prototype, so an id like "constructor" or "__proto__" is an ordinary key
  for (const rule of rules) states[rule.id] = ruleState(rule, answerFor(rule.id));

  // Mandatory rules sharing an any_group are alternatives and form one group. A mandatory rule
  // without a group is a group of its own. Non-mandatory rules are ignored from here on.
  const byKey = new Map();
  for (const rule of rules) {
    if (rule.mandatory !== true) continue;
    const key = typeof rule.any_group === 'string' && rule.any_group !== '' ? `group:${rule.any_group}` : `rule:${rule.id}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(rule.id);
  }

  const groups = [...byKey].map(([key, ruleIds]) => {
    const own = ruleIds.map((id) => states[id].state);
    // Any pass wins, even if another alternative is ambiguous or unknown. Only all-fail fails.
    const state = own.includes(PASS) ? PASS : own.every((s) => s === FAIL) ? FAIL : UNKNOWN;
    return { key, ruleIds, state };
  });

  const ids = (wanted) => groups.filter((g) => g.state === wanted).flatMap((g) => g.ruleIds);
  let overall;
  let deciding;
  if (groups.length === 0) {
    overall = 'need_to_confirm'; // nothing mandatory was found, so nothing can be confirmed
    deciding = [];
  } else if (groups.some((g) => g.state === FAIL)) {
    overall = 'not_eligible';
    deciding = ids(FAIL);
  } else if (groups.some((g) => g.state === UNKNOWN)) {
    overall = 'need_to_confirm';
    deciding = ids(UNKNOWN);
  } else {
    overall = 'meets';
    deciding = groups.flatMap((g) => g.ruleIds.filter((id) => states[id].state === PASS));
  }
  return { overall, label: RESULT_LABELS[overall], rules: states, groups, deciding };
}
