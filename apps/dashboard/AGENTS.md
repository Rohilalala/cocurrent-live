# apps/dashboard

## Purpose
The company dashboard of docs/company-dashboard/SPEC.md: a hand-built React app (no component library) that reads and acts only through `/pilot/v1`. It is built to `dist/` and served by the pilot server's static handler.

## Run / test
```sh
corepack pnpm --filter @cocurrent/dashboard test        # router, api client
corepack pnpm --filter @cocurrent/dashboard typecheck
corepack pnpm --filter @cocurrent/dashboard build       # -> apps/dashboard/dist
# serve it: COCURRENT_COLLAB_VERIFICATION=off COCURRENT_PILOT_WEB_DIR=$PWD/apps/dashboard/dist node apps/server/dist/pilot-serve-cli.js
```

## Debug
- Blank page with CSP errors in the console: something was inlined. The server CSP allows `'self'` only; no `style={}` attributes, no inline scripts, fonts as files (`assetsInlineLimit: 0`).
- Every fetch 401: the session cookie is HttpOnly and same-origin; the page must be served by the pilot server, not opened from disk.

## Landmines
- No credential or content is kept client-side (a test scans for storage APIs). Every screen re-reads the server; state is keyed by project so switching company never shows another company's data.
- Server messages are not UI copy; map error codes in `ui/States.tsx`.
- Out-of-scope reads are NOT_FOUND by design: never tell a user a project exists that they cannot read.
- Fonts: Geist, Geist Mono, Lexend Giga (wordmark only). Icons: Hugeicons, `strokeWidth` 1.5.
- Colours are tokens in `styles/tokens.css`, with a dark set under `data-theme` and `prefers-color-scheme`. A literal colour in a stylesheet breaks the dark theme; only the brand mark and avatar keep literals.
- The stylesheets are hand-compacted. Never run prettier on `src/styles/`: it rewrites every line.
- Siblings need distinct keys even when they are different components. Two siblings both keyed by a revision number left stale copies of a form after a save.
- `Dialog` gives focus back to its opener when it closes or unmounts; most dialogs here are unmounted, not closed, so keep that in the component.
- Muted and label greys are the lightest that pass 4.5:1 on the hover surface. Measure before lightening any text token.
- `useApi(null)` reads nothing. Use it when a page must not ask the server, for example a join list that an admin does not need.
- A page that shows a verdict or presence reads with `useApi(path, { live: true })` and shows it as current only while the ready load's `current` is true (`verdict()` in `pages/Room.tsx`, `staleness`/`Freshness` in `ui/States.tsx`). A read-once page keeps an old green on screen forever (CR-03). The timing lives in `startRead` (useApi.ts): currency ends 30 s after the read was SENT, by both clocks, re-checked every `CHECK_MS`; a tick never aborts or doubles a read, and a live read unanswered for 30 s is given up and asked again. `unconfirmed` is the latest cause known. Keep one polite status region per page.
- A late reply must not change who is signed in: identity changes go through `sessionControl` (session.tsx), which drops any `/me` answer that is not the latest turn; `startSession` re-reads `/me` every `ME_MS`. Actions go through `actionControl`: a run belongs to the page it started on (path and sign-in, `currentSession()` in api.ts; sign-in and sign-out both call `newSession`), not to the dialog that started it, so closing a dialog mid-request still hands the result to the page, and leaving the page or a sign-in change returns undefined. On the page every success reaches its caller except one older than a success already returned, and every failure is shown, so callers act only on a defined result. Side effects of an action (a theme, a navigation) go in the caller, behind that guard, not in the action itself. A theme read sent before a local `applyTheme` is dropped.
- A draft write sends the version it started from: an editor the one it opened on (`useBase` in pages/Draft.tsx), retire and submit the one on screen. A `DRAFT_CHANGED` refusal keeps the form's text and offers the current version; any other CONFLICT (submitted elsewhere) re-reads the page and keeps the text under the server's reason. The page shows the `newest` answer by version, never the latest to arrive. `elements` in test/mount.ts walks every prop of a tree, so a page called as a function inside a probe that returns null can be pressed (test/draft-version.test.ts).
- There is no DOM test library (adding one is a dependency change). Test the plain controllers (`startRead`, `actionControl`, `sessionControl`) with a held `fetch` and fake timers, and pages with `renderToStaticMarkup` and a `vi.mock`ed `useApi` (a page's own state through a `vi.mock`ed `useState`, as in `test/review.test.ts`). Hooks and dialogs (with `Dialog` mocked to render null) mount in real React through `test/mount.ts`, which needs no DOM because nothing is inserted.
- Focus is kept in one place (`ui/focus.ts`, started by App): a busy button or a removed row needs nothing of its own. A new page's `h1` is focused, so every page needs one (`Empty heading` for a whole-page state). `test/a11y.test.ts` and docs/ACCESSIBILITY.md hold the rest.
- `pages/PairDevice.tsx` grants a device the person's access: the code is typed, never read from the address or prefilled, and approval is its own click after the preview.
- Green is a pass or an approval (`ui/Marks.tsx`); "working" is blue.
- Every request names the account the tab shows (`setAccount` in api.ts, set by `sessionControl` before that account's pages mount, never cleared). On `ACCOUNT_CHANGED`, or a `/me` with another id (`anyone: true`), the whole tree unmounts through "loading" and starts at `/`. Keep `show` synchronous (`flushSync`).
- A device's name is someone else's text: `<bdi>` in markup, `isolate()` in a plain string.

## Last updated
2026-12-25
