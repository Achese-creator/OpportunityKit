// Entry script for brief pages. Each part is separate, so if one fails the others still work.
import { mountShare } from './share.js';
import { mountChecklist } from './checklist.js';
import { mountTimeline } from './timeline.js';
import { mountDelete } from './deletion.js';
import { mountQuestions } from './questions.js';
import { mountCard } from './card.js';
import { mountSaveButton } from './library.js';

for (const mount of [mountShare, mountCard, mountQuestions, mountChecklist, mountTimeline, mountDelete, mountSaveButton]) {
  try { mount(document, window); } catch (err) { console.error(err); }
}
