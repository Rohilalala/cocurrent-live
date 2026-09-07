# Aditya 2 — supported entry point verified at 8169a34

`node apps/server/dist/pilot-serve-cli.js`, my isolated runtime only: container
`cc-aditya2-pilot-pg` on 127.0.0.1:15461, service on 127.0.0.1:4362, Node
v24.20.0. No other agent's port, container or process touched; nothing deployed.

The 33 checks in DASH-03 stand as recorded against 1f8f823 and were not repeated.
This is the single load-and-sign-in confirmation through the supported path.

```
COCURRENT_DATABASE_URL=postgresql://…  COCURRENT_PILOT_ENABLED=1 \
COCURRENT_PILOT_DATA_DIR=/abs/private/dir \
COCURRENT_PILOT_WEB_DIR=/abs/path/apps/web \
COCURRENT_PILOT_PORT=4362 \
node apps/server/dist/pilot-serve-cli.js
# pilot API on http://127.0.0.1:4362/pilot/v1
# dashboard on http://127.0.0.1:4362/
```

| check | result |
|---|---|
| Dashboard entry document | `/` → 200 |
| Stylesheet | `/styles/app.css` → 200 |
| ES module MIME type | `/src/main.js` → 200, `text/javascript; charset=utf-8` |
| SPA fallback on a client route | `/devices/pair` → 200 |
| Pilot surface mounted | `/pilot/v1/auth/me` → the contract envelope, `UNAUTHENTICATED` |
| Reserved prefixes not shadowed by the fallback | `/demo/status` 404, `/v1/x` 404, `/readyz` 404, `/healthz` 200 — none served the dashboard |
| Browser load | dashboard renders; no CSP violation, no module error |
| Login failure | "the username or password is incorrect", `UNAUTHENTICATED`, requestId shown |
| Login success | signs in as the PM; real hierarchy renders (organization, project at context revision 6, two memberships) |
| Session cookie | `document.cookie` empty while signed in — HttpOnly holds |
| Non-pilot 404 wording | Proposals screen reads "Endpoint unavailable on this server", stating that the cause cannot be told from the response |

`/demo/*` and `/v1/*` answering 404 here is correct and documented: this process
carries no verification runtime, which is exactly why it is separate from
`demo-cli.js`. See DASH-03 finding 1.

## Still unverified — unchanged from DASH-03

* **Proposals end to end** — routes still absent at 8169a34. When they land I
  will test only pending → accepted → published, rejection with a recorded
  reason, and the stale-review block followed by an explicit re-review.
* **Mixed credentials** (cookie plus `Authorization`) — my device credential was
  already revoked when I tried, so that result proves revocation, not
  mixed-credential rejection.
* **Server-side 413/415** — the dashboard refuses oversize and unsupported
  uploads before sending, so the server's own limits were not exercised through
  the browser.
* **`CONTEXT_TOO_LARGE`** — no project reached the 8000-character budget.
* **Multi-project identity grouping** in the hierarchy — one project only.
* **Concurrent browser sessions** — polling was only observed with one
  signed-in user at a time.
