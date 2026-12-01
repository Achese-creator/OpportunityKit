// Entry script for brief pages. Each part is separate, so if one fails the others still work.
import { mountShare } from './share.js';
import { mountChecklist } from './checklist.js';
import { mountTimeline } from './timeline.js';
import { mountDelete } from './deletion.js';

for (const mount of [mountShare, mountChecklist, mountTimeline, mountDelete]) {
  try { mount(document, window); } catch (err) { console.error(err); }
}
