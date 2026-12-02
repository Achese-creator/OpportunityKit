# OpportunityKit

Opportunity announcements are long, and a group of people often needs to answer the same question about them: does this apply to me? OpportunityKit turns a pasted announcement into a short brief that can be shared as a link, and lets each person check their own eligibility privately.

> OpportunityKit extracts information from announcements and checks whether supporting quotations appear in the supplied text. A matching quotation does not prove that the AI interpreted the requirement correctly. Requirements may be misread or omitted. Briefs are publicly accessible and have not been independently verified with the organiser.

## How it works: Paste, Share, Check eligibility

1. **Paste** an announcement (up to 15,000 characters). An AI reads it once and produces a brief: title, organisation, type, deadline, application link, eligibility requirements, documents and any fee.
2. **Share** the brief's link, by WhatsApp or by copying it. Anyone with the link can open it.
3. **Check eligibility.** Each person answers a few yes/no questions on their own device. The result is worked out in the browser. Answers are never sent to the server and never stored.

A brief also has a document checklist (ticks stay on the device), a suggested preparation timeline and an "Add to calendar" file. The timeline and calendar appear only when the deadline is one exact, unambiguous date that is also in its quote.

## Pages

- `/`: the public landing page. It explains the product and shows a static, fictional example. It runs no script, calls no AI and creates nothing.
- `/workspace`: where announcements are pasted and briefs are created. (`/app`, its earlier address, redirects here permanently.)
- `/r/:id`: a public brief. Existing links keep working.

## Source quotes and "Not stated"

For every item it extracts, the AI must give a quotation from the announcement. The server then checks that the quotation really appears in the pasted text:

- **Quote found**: the text appears in the announcement. This does not prove the AI understood it correctly.
- **Unverified**: the quote was missing or does not appear in the announcement. The item is shown with a warning.
- **Not stated**: the announcement does not say. Nothing is guessed to fill the gap.

All pasted and AI-written text is shown as plain text. Only links that appear in the original announcement are clickable.

## Privacy

- Briefs are public to anyone with the link. Do not paste private information.
- The pasted text is stored on the server so that the brief can be opened. Pasting the same text again opens the existing brief.
- Eligibility answers stay in the page and are never sent or saved.
- The browser keeps two things in `localStorage` on the device: which checklist items are ticked, and, on the device that created a brief, a delete key. These are kept under separate keys.
- **Deleting a brief.** The device that created a brief can delete it. The server keeps only a hash of the delete key. Deleting removes the brief, the pasted text, the extracted data and the key hash. Only the brief's ID and the time it was removed remain, so the old link says "This brief was removed." Briefs created before this feature existed have no delete option. A delete key lives only on the creating device: if browser storage is blocked or cleared, that brief can no longer be deleted from the app.

## Limitations

- The AI can misread or omit requirements, so always check the original announcement.
- A found quotation does not prove the reading is right.
- Briefs are public and have not been verified with the organiser.
- The number of new briefs per day is limited. The count is per UTC day and failed attempts count; reusing an existing brief does not. Deleting a brief does not give allowance back.
- There are no accounts. The delete key and ticks are tied to one browser on one device.
- The timeline reads only a few clear date formats and is skipped when the deadline is vague, a range, or missing a year.

## Running it

Requires [Bun](https://bun.sh).

```
bun install
bun run start      # serves on PORT (default 3000)
bun test           # runs the tests with a stubbed AI and a temporary database
```

Configuration:

- `PORT`: port to listen on.
- `DATABASE_URL`: path of the SQLite file (default `./data/app.db`).
- `DAILY_AI_LIMIT`: can lower the daily limit of new briefs. It cannot raise it above the built-in maximum of 50; a higher value stops the app from starting.
- The public address of the app is set in `index.ts` (`PUBLIC_BASE_URL`). It is used for canonical and share links and for checking where delete requests come from. It is never read from request headers.
- AI calls go through Santai's AI service. The app contains no API keys.

## Files

- `index.ts`: live entry point (real database, real AI).
- `app.ts`: server logic, built by `createApp(deps)` so tests can pass a stubbed AI.
- `extract.ts`: the AI prompt, parsing and quote checking.
- `render.ts`: server-rendered brief pages.
- `public/`: the landing page (`index.html`), the workspace (`workspace.html`), browser scripts and the stylesheet.
- `tests/`: tests, which never call the real AI.
