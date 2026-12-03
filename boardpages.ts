// Server-side HTML for boards. Every board title, description and brief field goes through esc(), so it is only ever plain text:
// the escaping happens here, at the point the HTML is written, not in the input checks. Descriptions are never turned into links.
import { clip, esc, page } from './render';
import { MAX_BOARD_ITEMS, MAX_DESCRIPTION_CHARS, MAX_TITLE_CHARS, MIN_TITLE_CHARS, type Board, type BoardRow } from './boards';
import { formatDate } from './public/dates.js';

// Board pages belong to the "Boards" part of the site; only the create page is that link's own page.
const BOARDS_SECTION = { key: 'boards', current: 'true' } as const;

export const BOARD_CAVEAT = 'Boards are public. Each brief is made from user-pasted text and is not verified with the organiser.';
const DAY_MS = 86400000;

export const opportunities = (n: number): string => `${n} ${n === 1 ? 'opportunity' : 'opportunities'}`;

const stateLabel = (status: string): string =>
  status === 'verified' ? '<span class="badge ok">Quote found</span>' : status === 'unverified' ? '<span class="badge warn">Unverified</span>' : '<span class="badge neutral">Not stated</span>';

function rowHtml(r: BoardRow): string {
  if (r.removed) {
    return `<li class="board-row board-gone" data-brief="${esc(r.briefId)}"><p class="value">This brief was removed</p></li>`;
  }
  const title = r.title === null ? '<span class="empty">Title not stated</span>' : esc(r.title);
  const deadline = r.deadline === null ? '<span class="empty">Not stated</span>' : esc(r.deadline);
  const stated = (v: string | null) => (v === null ? '<span class="empty">Not stated</span>' : esc(v));
  // The date attribute exists only for a deadline that passes the strict date rules. The browser compares it with its own date.
  return `<li class="board-row" data-brief="${esc(r.briefId)}" data-title="${esc(r.title ?? '')}" data-organisation="${esc(r.organisation ?? '')}" data-deadline="${esc(r.deadline ?? '')}" data-deadline-status="${r.deadline === null ? 'not_stated' : esc(r.deadlineStatus)}"${r.documents === null ? '' : ` data-documents="${r.documents}"`}${r.dateAttr ? ` data-deadline-date="${r.dateAttr}"` : ''}>
<h2 class="board-title">${title}</h2>
<dl class="board-facts">
<div><dt class="label">Organisation</dt><dd>${stated(r.organisation)}</dd></div>
<div><dt class="label">Type</dt><dd>${stated(r.type)}</dd></div>
<div><dt class="label">Deadline</dt><dd class="board-deadline">${deadline} ${stateLabel(r.deadline === null ? 'not_stated' : r.deadlineStatus)}</dd></div>
</dl>
${r.fee ? '<p class="board-flags"><span class="badge warn">Fee found</span> The announcement mentions a fee. Check the brief before you pay anything.</p>' : ''}
<a class="btn alt" href="/r/${esc(r.briefId)}">Open the brief<span class="sr-only">: ${r.title === null ? 'title not stated' : esc(r.title)}</span></a>
</li>`;
}

/** The soonest dated deadline that is today or later (today is the server's UTC day). Used only for the link preview, never for the rows. */
function nextDeadline(rows: BoardRow[], todayDay: number): string | null {
  let best: { day: number; text: string } | null = null;
  for (const r of rows) {
    if (r.removed || r.day === null || r.day < todayDay) continue;
    if (best === null || r.day < best.day) best = { day: r.day, text: formatDate({ y: +r.dateAttr!.slice(0, 4), m: +r.dateAttr!.slice(5, 7), d: +r.dateAttr!.slice(8, 10) }) };
  }
  return best?.text ?? null;
}

// Hidden until library.js has wired the button, so no button is ever dead. The rows carry the data it saves (escaped data attributes).
function librarySaveAll(): string {
  return `<section class="field" id="library-all" aria-labelledby="f-library-all" hidden>
<h2 class="label" id="f-library-all">My library</h2>
<p class="caption">Keep these opportunities in a list on this device and track your progress. Nothing is sent to the server.</p>
<button type="button" class="btn alt" id="library-all-button">Save all to my library</button>
<a class="btn alt" id="library-link" href="/library" hidden>Open my library</a>
<p id="library-warning" class="note" hidden></p>
<p id="library-status" class="caption" role="status" aria-live="polite"></p>
</section>`;
}

/** The public board. Readable without JavaScript; the script only adds sharing, "Deadline passed" marks and (on the creating device) editing. */
export function renderBoard(board: Board, rows: BoardRow[], baseUrl: string | null, now: number): string {
  const url = baseUrl ? `${baseUrl}/b/${board.id}` : null;
  const live = rows.filter((r) => !r.removed).length;
  const count = opportunities(live);
  const next = nextDeadline(rows, Math.floor(now / DAY_MS));
  const description = `${clip(board.title, 80)}: ${count}.${next ? ` Next deadline: ${next}.` : ''} Not verified with the organiser.`;
  const body = `<section class="field board-head" aria-labelledby="board-title">
<h1 class="value big" id="board-title">${esc(board.title)}</h1>
${board.description === '' ? '' : `<p class="value board-description">${esc(board.description)}</p>`}
<p class="caption" id="board-count">${count}</p>
</section>
<p class="board-caveat">${BOARD_CAVEAT}</p>
<section class="board-notice field warning" id="board-notice" aria-labelledby="f-board-notice" hidden>
<h2 class="label" id="f-board-notice">This device could not save the edit key</h2>
<p class="value">The board was created, but this device could not keep the key needed to edit or delete it. If you leave or reload this page, editing may not be possible later.</p>
</section>
<ol class="board-list" id="board-list">
${rows.map(rowHtml).join('\n')}
</ol>
${librarySaveAll()}
<section class="share" aria-labelledby="f-share"${url ? ` data-url="${esc(url)}"` : ''} data-title="${esc(board.title)}" data-count="${live}" hidden>
<h2 class="label" id="f-share">Share this board</h2>
<button type="button" class="btn alt" id="copy">Copy link</button>
<a class="btn" id="whatsapp" href="https://wa.me/" target="_blank" rel="noopener noreferrer">Share on WhatsApp</a>
<p id="copy-status" role="status" aria-live="polite"></p>
</section>
<section class="field board-edit" id="board-edit" aria-labelledby="f-edit" data-board="${esc(board.id)}" data-title="${esc(board.title)}" data-description="${esc(board.description)}" hidden>
<h2 class="label" id="f-edit">Edit board</h2>
<p class="caption">You made this board on this device, so you can change it. Each row above has a Remove button.</p>
<form class="board-form" id="edit-form" novalidate>
<label class="label" for="edit-title">Title</label>
<input type="text" id="edit-title" maxlength="${MAX_TITLE_CHARS}" autocomplete="off">
<label class="label" for="edit-description">Description (optional)</label>
<input type="text" id="edit-description" maxlength="${MAX_DESCRIPTION_CHARS}" autocomplete="off">
<button type="submit" class="btn" id="edit-save">Save title and description</button>
</form>
<form class="board-form" id="add-form" novalidate>
<label class="label" for="add-briefs">Add briefs (one link per line, up to ${MAX_BOARD_ITEMS} on the board)</label>
<textarea id="add-briefs" rows="4" autocomplete="off"></textarea>
<button type="submit" class="btn alt" id="add-save">Add briefs</button>
</form>
<p id="edit-status" class="board-message" role="status" aria-live="polite"></p>
</section>
<section class="delete" id="board-delete" aria-labelledby="f-board-delete" data-board="${esc(board.id)}" hidden>
<h2 class="label" id="f-board-delete">Delete this board</h2>
<button type="button" class="btn danger" id="board-delete-open">Delete this board</button>
<div id="board-delete-confirm" class="delete-confirm" hidden>
<p class="note">This permanently removes the board for everyone who has the link. The briefs on it are not deleted. It cannot be undone, and the link will say the board was removed.</p>
<button type="button" class="btn danger" id="board-delete-yes">Yes, delete this board</button>
<button type="button" class="btn alt" id="board-delete-cancel">Cancel</button>
</div>
<p id="board-delete-status" class="caption" role="status" aria-live="polite"></p>
</section>`;
  // The preview tags are in the first HTML the server sends. canonical and og:url use the configured address only.
  return page(`${clip(board.title, 160)} · OpportunityKit`, description, body, '<script type="module" src="/board.js"></script>', url, clip(board.title, 160), BOARDS_SECTION);
}

/** The "Create a board" page. `prefill` is one line for the links box (a brief picked with "Add to a board"). */
export function renderNewBoard(prefill: string): string {
  const body = `<h1 class="value big">Create a board</h1>
<p class="lede">Collect up to ${MAX_BOARD_ITEMS} briefs on one page and share a single link instead of many. No account is needed.</p>
<form class="board-form" id="board-form" novalidate>
<label class="label" for="board-title-input">Title</label>
<input type="text" id="board-title-input" maxlength="${MAX_TITLE_CHARS}" autocomplete="off" aria-describedby="board-help">
<label class="label" for="board-description-input">Description (optional)</label>
<input type="text" id="board-description-input" maxlength="${MAX_DESCRIPTION_CHARS}" autocomplete="off" aria-describedby="board-help">
<label class="label" for="board-briefs-input">Brief links, one per line</label>
<textarea id="board-briefs-input" rows="8" autocomplete="off" aria-describedby="board-help" placeholder="Paste the link of each brief on its own line">${esc(prefill)}</textarea>
<p id="board-help" class="note">The title is ${MIN_TITLE_CHARS} to ${MAX_TITLE_CHARS} characters. A board holds 1 to ${MAX_BOARD_ITEMS} existing briefs, given as links from this site or brief ids. Boards are public to anyone with the link. Do not add private information.</p>
<p id="board-message" class="board-message" role="status" aria-live="polite"></p>
<button type="submit" class="btn cta" id="board-submit">Create board</button>
</form>
<section class="field" id="my-boards" aria-labelledby="f-my-boards">
<h2 class="label" id="f-my-boards">Your boards on this device</h2>
<ul class="board-mine" id="my-boards-list"></ul>
<p class="note" id="my-boards-empty">No boards were made on this device yet.</p>
</section>`;
  return page('Create a board · OpportunityKit', 'Collect existing briefs on one shareable board.', body, '<script type="module" src="/boards.js"></script>', null, undefined, { key: 'boards', current: 'page' });
}

export function renderBoardRemoved(): string {
  return page('Board removed · OpportunityKit', 'This board was removed.', '<section class="state"><h1>Board removed</h1><p class="value">This board was removed.</p><p class="caption">This link no longer opens a board. The briefs that were on it still work.</p><a class="btn" href="/boards/new">Create a board</a></section>', '', null, undefined, BOARDS_SECTION);
}

export function renderBoardNotFound(): string {
  return page('Board not found · OpportunityKit', 'Board not found.', '<section class="state"><h1>Board not found</h1><p class="value">This link does not match a board. Check that the whole link was copied.</p><a class="btn" href="/boards/new">Create a board</a></section>', '', null, undefined, BOARDS_SECTION);
}
