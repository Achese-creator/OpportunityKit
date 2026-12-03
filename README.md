# OpportunityKit

Opportunity announcements are long, and a group of people often needs to answer the same question about them: does this apply to me? OpportunityKit turns a pasted announcement into a short brief that can be shared as a link, and lets each person check their own eligibility privately.

> OpportunityKit extracts information from announcements and checks whether supporting quotations appear in the supplied text. A matching quotation does not prove that the AI interpreted the requirement correctly. Requirements may be misread or omitted. Briefs are publicly accessible and have not been independently verified with the organiser.

## How it works: Paste, Share, Check eligibility

1. **Paste** an announcement (up to 15,000 characters) on `/workspace`. While it is read, the page says "Reading the announcement. This can take up to a minute."
2. **Brief and Share.** An AI reads the text once and the server saves a brief: title, organisation, type, deadline, application link, eligibility requirements, documents and any fee. The brief opens at its own link, which can be shared by WhatsApp or by copying it. Anyone with the link can open it.
3. **Evidence.** Every extracted item comes with a quotation, and the server checks that the quotation appears in the pasted text (see "Source quotes" below). The full original announcement is on the brief too.
4. **Check eligibility.** Each person answers a few Yes / No / Not sure questions on their own device and gets one of three results: meets the stated requirements, need to confirm, or not eligible. The result is worked out in the browser and labelled "Based on AI-read requirements. Check the original announcement." Answers are never sent to the server and never stored.

A brief also has a document checklist (ticks stay on the device), a suggested preparation timeline and an "Add to calendar" file. The timeline and calendar appear only when the deadline is one exact, unambiguous date that is also in its quote.

## Check before you apply (signals)

A brief lists warning signs found in the announcement's own wording: a payment requested to apply, sensitive details requested (such as bank or login details), pressure to act quickly, a promise that applying will succeed, contact only through a chat app or a personal e-mail, a shortened or unusual application link, and no organiser named. They are found by fixed wording rules in the code, not by the AI, and at most six are shown. Each one quotes the sentence it was found in, except "No organiser named", which is explained instead. The page says plainly that these are signals, not proof that anything is wrong, and that some real opportunities have them.

## Ask the organiser

For each thing the announcement does not state (age, location, education, experience, deadline, fee, documents, organiser, where to apply), the brief suggests one question for the organiser. "Copy questions" copies them as one short message; if copying is not possible, the text is shown ready to select. Nothing is sent anywhere. Briefs made before eligibility data existed have no questions.

## WhatsApp card

"Make a card for WhatsApp" draws a 1080 × 1350 picture of the brief in the browser: title, organisation, deadline (marked "Unverified" when its quote was not found, or "Deadline passed"), who can apply, and the brief's link. It can be downloaded or, where the browser supports it, shared. The picture is drawn from the brief's public data only; it is not sent to the server or stored.

## Pages

- `/`: the public landing page. It explains the product. It runs no script, calls no AI and creates nothing.
- `/workspace`: where announcements are pasted and briefs are created. (`/app`, its earlier address, redirects here permanently.)
- `/r/:id`: a public brief. Existing links keep working.
- `/boards/new`: make a board, a single page that collects 1 to 20 existing briefs so one link can be shared instead of many. It also lists the boards made on this device.
- `/b/:id`: a public board. Readable without JavaScript.
- `/library`: your personal library of saved opportunities. It is a static page; everything on it comes from this device's browser storage.

Every page has the same header with four links (Home, Create a brief, Boards, My library); the link for the current page is underlined.

## Design

- One stylesheet, `public/style.css`. Every colour, type size, space, radius and shadow is a token defined once in `:root`; rules use the tokens.
- Colour has one meaning everywhere: success for verified evidence and "meets", warning for "Unverified", "Need to confirm" and fees, danger for "Not eligible", deletion and errors, info for notes about how the product works. The pale highlight is only for verified quotes.
- The page is flat paper; one raised white level marks the main sheet of a page (the brief summary, the paste form, a board's list). Quoted announcement text is always serif.
- System fonts only. Body text is at least 16px; nothing is under 12px.
- While a brief is being made, an outline of the brief (aria-hidden) shows under the status message. It shimmers only when reduced motion is not requested.
- `tests/browser-check.mjs` measures every page at 360px, 768px and 1440px in a real browser (run by hand; see the top of the file). With `PW_SHOTS` set it saves a picture of each page.

## Boards

A board collects 1 to 20 existing briefs (given as links from this site or brief ids) under a title of 3 to 80 characters and an optional description of up to 280. There are no accounts, no directory and no search. Boards are public, and each brief on one is still made from user-pasted text and is not verified with the organiser. No AI is used for boards.

- Rows with a deadline that passes the same strict date rules as the timeline are sorted soonest first. All other rows (unverified, unstated, unreadable) follow in the order added. "Deadline passed" is marked in the browser, from the browser's date.
- A board has an edit key, made once when the board is created. Only its SHA-256 hash is stored, and it is compared in constant time. The key is kept in this device's `localStorage` (its own entry, a map of board id to key and title), so only this device sees "Edit board" and "Delete this board". If the device cannot save it, the board still opens with a warning.
- Changing or deleting a board needs the key in the request body, the configured Origin, and a same-origin `Sec-Fetch-Site` when that header is sent. Deleting a board keeps only its id and removal time; the id is never reused. The briefs on it are not touched.
- New boards are capped at 100 a day (UTC, `MAX_BOARDS_PER_DAY`). This is separate from the AI limit, failed attempts do not count, and deleting a board does not give allowance back.

## My library (this device only)

A person can save opportunities and track their own progress (Saved, Preparing documents, Applied, Not applying), with no account. It is a personal organiser, not a chatbot, and no AI is used. "Save to my library" is on every brief and "Save all to my library" is on every board.

- **Stored on the device only.** The library is one `localStorage` entry (`opportunitykit:library`), separate from checklist ticks, delete keys and board keys. Nothing in it is sent to the server, put in a URL, logged or reported. There is no sync, import, reminder or notification.
- **What is kept**, for each saved brief: its id, title, organisation, the deadline text as stated, its verification label, the number of documents listed, its address (`/r/<id>`), the status, and when it was saved and last changed. This is public brief data already on the page. The announcement, eligibility answers and results, personal notes and document contents are never stored.
- **A strict allowlist is applied when saving and when reading.** Unknown fields are dropped, every field is validated, and an entry that fails is ignored while the others are kept. At most 200 briefs are kept; titles are clipped to 120 characters.
- **Deadlines.** A date is stored only when the deadline passes the same strict date rules as the timeline and has a verified quote. Any other deadline stays as stated text: it is not sorted as a date and never shown as expired. Whether a date has passed is decided by the browser's date only.
- **The checklist is read-only here.** "N of M documents ready" is read from the checklist's existing entry. The library never creates, repairs, migrates, clears or updates it, and leaves the indicator out when the entry is missing or unreadable.
- **If storage is blocked or full**, the library works in memory for that page only and shows a warning that changes will not survive leaving or refreshing it, and that other pages will not see them. If storage comes back, nothing is written by itself: the person's next action saves, and they are told.
- **Clearing browser data removes the library.** "Copy my list" copies titles, deadlines as stated, statuses and brief links as plain text.

## Source quotes and "Not stated"

For every item it extracts, the AI must give a quotation from the announcement. The server then checks that the quotation really appears in the pasted text:

- **Quote found**: the text appears in the announcement. This does not prove the AI understood it correctly, and the server does not check that the extracted value matches the quotation.
- **Unverified**: the quote was missing or does not appear in the announcement. The item is shown with a warning.
- **Not stated**: the announcement does not say. Nothing is guessed to fill the gap.

All pasted and AI-written text is shown as plain text. Only links that appear in the original announcement are clickable.

## Privacy

- Briefs are public to anyone with the link. Do not paste private information.
- The pasted text is stored on the server so that the brief can be opened. Pasting the same text again opens the existing brief.
- Eligibility answers stay in the page and are never sent or saved.

**Stored on the server** (one SQLite database), and nothing else:

- For each brief: its id, the pasted text, a SHA-256 hash of the normalised text (to find repeats), the extracted fields and eligibility data, the character count, the AI model's name, the prompt version and the creation time. In a separate table, the SHA-256 hash of its delete key.
- For a deleted brief: its id and when it was removed.
- For each board: its id, title, description, the SHA-256 hash of its edit key, when it was created and last changed, and the ids of the briefs on it with their order and when each was added. For a deleted board: its id and when it was removed.
- Two daily counters (new-brief attempts and new boards, per UTC day), and a short-lived lock while one announcement is being read.
- Older briefs and early records, kept as they were.

There are no accounts or cookies, and the server stores no IP addresses, eligibility answers, ticks, library entries, cards or plain keys. The app writes no request log. Server error messages go to the server log; when an AI reply cannot be read, that message can include a fragment of the reply. The hosting platform's own logs are outside the app.

**Stored on the device** (`localStorage`, each under its own key; none of it is sent to the server):

- which checklist items are ticked (per brief);
- on the device that created a brief, its delete key;
- on the device that created a board, its edit key and title;
- the personal library (the saved briefs described above, as a snapshot of public brief data and a status).
- **Deleting a brief.** The device that created a brief can delete it. The server keeps only a hash of the delete key. Deleting removes the brief, the pasted text, the extracted data and the key hash. Only the brief's ID and the time it was removed remain, so the old link says "This brief was removed." Briefs created before this feature existed have no delete option. A delete key lives only on the creating device: if browser storage is blocked or cleared, that brief can no longer be deleted from the app.

## Limitations

- The AI can misread or omit requirements, so always check the original announcement.
- A found quotation does not prove the reading is right.
- Briefs are public and have not been verified with the organiser.
- At most 50 new briefs can be made per UTC day, shared by everyone using the app. Failed attempts count; reusing an existing brief does not. Deleting a brief does not give allowance back. Boards have their own limit of 100 a day.
- Signals come from fixed wording rules. They can miss a warning sign that is worded differently, and they can flag a genuine opportunity.
- There are no accounts. The delete key, board keys, ticks and library are tied to one browser on one device, and clearing browser data removes them.
- The timeline reads only a few clear date formats and is skipped when the deadline is vague, a range, or missing a year.

## Running it

Requires [Bun](https://bun.sh).

```
bun install
bun run start      # serves on PORT (default 3000)
bun test           # runs the tests with a stubbed AI and a temporary database
```

Every automated test builds its own app with a stubbed AI and a temporary database; none calls the real AI or opens `./data/app.db`. Two real-browser checks are run by hand (they need a Chromium and playwright-core; see the top of each file):

- `tests/browser-check.mjs`: measures every page at 360px, 768px and 1440px.
- `tests/e2e-flows.mjs`: runs the end-to-end flows (create, read, eligibility, checklist, copy, card, library, boards, deleting) at 360px and 1440px against a local instance (`tests/e2e-server.ts`) with a stubbed AI and a temporary database.

Configuration:

- `PORT`: port to listen on (default 3000).
- `DATABASE_URL`: path of the SQLite file (default `./data/app.db`). The app creates the file if it is missing.
- `DAILY_AI_LIMIT`: can lower the daily limit of new briefs. It cannot raise it above the built-in maximum of 50; a higher value stops the app from starting.
- `SANTAI_AI_BASE_URL` and `SANTAI_AI_TOKEN`: Santai's AI service, through which AI calls go. Provided by the platform.
- `ANTHROPIC_API_KEY`: used only if the app is switched to the author's own key.
- The public address of the app is set in `index.ts` (`PUBLIC_BASE_URL`). It is used for canonical and share links and for checking where delete and board requests come from. It is never read from request headers.
- The app contains no API keys.

## Files

- `index.ts`: live entry point (real database, real AI).
- `ai.ts`: the AI client (Santai's AI service, or the author's own key).
- `app.ts`: server logic, built by `createApp(deps)` so tests can pass a stubbed AI.
- `extract.ts`: the AI prompt, parsing and quote checking.
- `signals.ts`: the "Check before you apply" signals and the "Ask the organiser" questions.
- `render.ts`: server-rendered brief pages.
- `boards.ts` and `boardpages.ts`: board storage, validation and limits, and the board pages.
- `public/`: the landing page (`index.html`), the workspace (`workspace.html`, `library.html`), browser scripts and the stylesheet.
- `tests/`: tests, which never call the real AI.
- `screenshots/prompt-10/`: pictures of every page from the browser check, for review. Not served by the app.
- `screenshots/prompt-11/`: pictures of the key pages from the end-to-end flows, for review. Not served by the app.
