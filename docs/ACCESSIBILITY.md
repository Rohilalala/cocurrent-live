# Dashboard accessibility and responsive review (CC-031)

Reviewed 2026-12-25 on `uat` 832d0a7. This is not a conformance claim: **no screen reader was run**.

## How it was checked

- The pilot routes and built dashboard on 127.0.0.1, against a seeded local database: two companies, several roles, drafts, a proposal, rooms (passing, failing, incomplete, blocked participant, not set up), devices, threads and long names. Room results came from a labelled fake runner, not a container.
- Headless Chromium: axe-core 4.14.1 on each page (1280px light and dark, 320px) and on dialogs; keyboard walks; Chromium's accessibility tree for the room and review pages; screenshots.
- Widths 320, 375, 640 (200% zoom of 1280), 768 and 1280px; 320x256 for dialogs; forced colours.
- axe-core is not in the test suite: the dashboard's tests have no DOM. `apps/dashboard/test/a11y.test.ts` holds the regression tests; layout was checked in the browser only.

## Repaired

- Focus fell to the page body after a save, a removed row or a page change. It now returns to the control or its part of the page, and a new page focuses its heading.
- A session ended by the server dropped the person on the sign-in form without a word.
- Sign-in and approval password errors were not tied to their fields.
- A verdict that changed on the Overview was not announced. "Nothing matches" in the palette and filters was not announced.
- The palette's chosen result scrolled out of sight.
- Rows of identical Edit, Manage, Approve and Decline buttons did not say whose.
- Full-page "Nothing here" and session errors had no heading; the change table had no name.
- Narrow and zoomed views: sideways scrolling (devices, review), rows squeezed to one word a line, long paths, names and reasons cut off, a team dialog wider than the screen.
- Targets under 24px (breadcrumbs, quiet links, team move buttons, checkbox rows).
- Forced colours hid the current page and the chosen palette result.
- The light focus ring was under 3:1.
- A failed sign-out on the project picker and operator console said nothing.

## Repaired afterwards

- A record's address with a dot (`/p/<project>/r/req.email`) returned a raw 404 on reload.
- The Overview showed every room as "Checks not set up"; it now shows each room's own verdict, and never "all passed" while open rooms are left off its list (it lists 20).
- The room list marked "people working" green beside failing rooms; so did a plan step a session called done. Both are now other colours.
- Pairing a device had no page. `/devices/pair` now exists, checked at 320 and 1280px in both themes with the real connector: typed code, preview, separate approval, focus on what appears, errors beside the control that was refused.

- When another tab signs the browser in as someone else, this tab starts again at the project list, focuses its heading and says why.

## Still open

| Problem | Where the fix belongs |
| --- | --- |
| Input borders are about 1.3:1 against the page (WCAG 1.4.11 asks 3:1). | Design decision |
| Approved context, approved proposals and records added in a draft are marked green, which elsewhere means a passing check. Their words say which. | Design decision |
| What was typed into a form is lost when the session ends. | Later feature |
| Server refusals of a draft field are announced but not tied to the field. | Needs field names from the server |
| The devices table scrolls sideways inside its card on a phone (it is focusable and labelled). Collection summaries are cut short at desktop width; the record page has the full text. | Accepted |

## Only a person can check

1. **VoiceOver on macOS, Safari** (Cmd+F5): sign in with a wrong password; open a failing and an incomplete room and listen to the verdict; leave a room open while its verdict changes (once, not every 15s); submit and approve a draft; let the session end.
2. **NVDA with Firefox or Chrome on Windows**: the same, plus the command palette, the team tree and pairing a device (is the warning read before Approve?).
3. A real phone, iOS and Android: the on-screen keyboard over dialogs, and drag versus "Move to".
4. Real Windows High Contrast, browser zoom and text-only zoom.
