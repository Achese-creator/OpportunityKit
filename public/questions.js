// "Ask the organiser": copies the questions as one short message. Plain code. The message is built from the questions shown on
// the page, so the copied text and the list always match. Nothing is sent anywhere.
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** One line naming the opportunity, then the questions as a numbered list. */
export function questionsMessage(title, questions) {
  const name = clean(title);
  const heading = name ? `Questions about ${name}:` : 'Questions about this opportunity:';
  return [heading, ...questions.map((q, i) => `${i + 1}. ${clean(q)}`)].join('\n');
}

/** Wires the Copy questions button. If the clipboard is not available, the message is shown in a box that can be selected. */
export function mountQuestions(doc, win) {
  const section = doc.getElementById('organiser');
  if (!section) return;
  const button = doc.getElementById('organiser-copy');
  const status = doc.getElementById('organiser-status');
  const box = doc.getElementById('organiser-text');
  const questions = [...doc.querySelectorAll('#organiser-list li')].map((li) => li.textContent);
  const message = questionsMessage(section.dataset.title, questions);
  box.value = message;
  button.addEventListener('click', async () => {
    try {
      const clipboard = win.navigator && win.navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('no clipboard');
      await clipboard.writeText(message);
      box.hidden = true;
      status.textContent = 'Copied. Paste the questions into a message to the organiser.';
    } catch {
      box.hidden = false;
      box.focus();
      box.select();
      status.textContent = 'Could not copy here. The questions are shown below, ready to select and copy.';
    }
  });
}
