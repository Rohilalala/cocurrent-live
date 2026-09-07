# Connector integration evidence (Aditya 3)

Run on 2026-09-07 against Aditya 1's implemented pilot slice at `1f8f823`
(`21f1d9c` is the implementation commit), Node 24.20.0, on an isolated
PostgreSQL 16 container.

**Integration tested** below means: exercised against the real backend over HTTP
with a real device credential. **Human-Claude verified** means a person drove it
in a real `claude` session — that is still empty and is tracked separately at
the end of this file.

## Runtime used

| thing | value |
|---|---|
| database | `postgresql://pilot:pilot@127.0.0.1:15453/pilot` (container `cc-aditya3-pilot-pg`) |
| server origin | `http://127.0.0.1:14320` |
| pilot data dir | `~/cocurrent-a3-pilot-data` |
| project | `Checkout` — `46b57beb-a982-453d-bf6f-4f7093b09c4f` |
| PM member | `a3dev`, authority `pm`, taskRole `backend`, device `a3-laptop` |
| plain member | `a3front`, authority `member`, taskRole `frontend`, device `a3-laptop-frontend` |
| backend workspace | `~/cocurrent-a3-workspace` |
| frontend workspace | `~/cocurrent-a3-workspace-frontend` |

Nothing here touched the existing Mac demo setup: the `14317` SSH tunnel, the
remote `4317` service, `~/.config/cocurrent/mac-api/` and Aditya 1's own
database on `15451` were all left alone. No password appears in this file, any
log, or shell history; the two account passwords were generated into 0600
scratch files and used only through `--data-binary @<(...)`.

## Blocker 1 — the shipped CLI never mounts `/pilot/v1`

`docs/demo-platform/RUNBOOK.md` §5 says to start the service with
`COCURRENT_PILOT_ENABLED=1 node apps/server/dist/demo-cli.js`. Doing exactly
that produces a server where every pilot route is **404**.

Reproduction:

```
COCURRENT_DATABASE_URL=postgresql://pilot:pilot@127.0.0.1:15453/pilot \
COCURRENT_DEMO_CONFIG=<config>.json \
COCURRENT_PILOT_ENABLED=1 \
COCURRENT_PILOT_DATA_DIR=$HOME/cocurrent-a3-pilot-data \
  node apps/server/dist/demo-cli.js

curl -s http://127.0.0.1:14320/pilot/v1/device/me
# {"message":"Route GET:/pilot/v1/device/me not found","statusCode":404}
```

Cause: `apps/server/src/demo-cli.ts` contains no reference to pilot at all. It
calls `startDemoServer({ runtime, tokenFile, port })` and never builds
`PilotDeps`, so `demo-server.ts:227` (`if (options.pilot !== undefined)`) is
never entered. `loadPilotConfig` in `apps/server/src/pilot/config.ts` is the
only reader of `COCURRENT_PILOT_ENABLED`, and nothing calls it.

Aditya 1's own integration test does not hit this because it wires `pilot`
directly into `buildDemoServer` (`apps/server/test/pilot.integration.ts:83`).

Fix belongs to Aditya 1: have `demo-cli.ts` call `loadPilotConfig(process.env)`
and pass `{ pool, config }` as `pilot` when enabled.

Worked around for this run only with a scaffolding launcher that wires
`buildDemoServer` the same way the integration test does. It is not committed as
a product entry point.

## Blocker 2 — proposal routes do not exist

Contract §12.2 rows 15–19 promise proposals. Server-side they are absent:

```
GET  /pilot/v1/projects/<id>/proposals   -> 404
POST /pilot/v1/projects/<id>/proposals   -> 404
```

`grep -c proposals apps/server/src/pilot/project-routes.ts` returns `0`.

Consequence: `/co-current propose` cannot work, and it is the fallback the
skill offers a plain member when publication is denied. Until this lands, a
member has no working write path.

## Integration results

| # | Behaviour | Result |
|---|---|---|
| 1 | Device pairing end to end, human approving in browser session | **PASS** — code `TFHM-8KGZ`, credential issued once, never printed |
| 2 | Credential stored 0600 outside the repo, permission check enforced | **PASS** |
| 3 | `install` into a real workspace | **PASS** — hooks, `.mcp.json`, `/co-current` skill |
| 4 | `smoke` against the real backend | **PASS** — full delivery 630 chars, repeat with hash `unchanged=true`, hook stdout valid JSON |
| 5 | `identity` via `GET /device/me` | **PASS** — user, org, project, authority `pm`, role `backend` |
| 6 | Note publication | **PASS** — note id returned, actor `a3dev (pm)`, `contextRevision 2` |
| 7 | Note byte fidelity | **PASS** — 75 bytes in, 75 out, SHA-256 equal, read back from the API (quotes, em dash, `✓`, `&`, `<tagged>` all intact) |
| 8 | File upload (raw bytes, private) | **PASS** — `contextRevision` unchanged, as the contract says a private upload moves nothing |
| 9 | File share to `backend` | **PASS** — audience `{"kind":"roles","roleKeys":["backend"]}`, sharer recorded with authority |
| 10 | Oversize upload refused before sending | **PASS** — 300000 bytes rejected locally |
| 11 | Graph draft validation with the shared validator | **PASS** — `VALID (3 nodes, 1 edges)` |
| 12 | Import preview without `--replace` | **PASS** — impact shown, nothing sent |
| 13 | Graph import with `--replace` | **PASS** — knowledge revision 1, `contextRevision 5` |
| 14 | Replacement preview showing removals | **PASS** — `removed 1: requirement req-refund` |
| 15 | Stale `--expect-knowledge-revision` refused locally | **PASS** — nothing sent |
| 16 | Server `CONFLICT` on a stale import | **PASS** — verified directly; server refuses and does not overwrite |
| 17 | Role-scoped inclusion | **PASS** — `req-refund` included for `backend` with `{"rule":"role_match"}` |
| 18 | Wrong-audience content absent | **PASS** — frontend device sees 5 items, backend 7; `req-refund` and the backend-shared file absent for frontend |
| 19 | Member denied publication accurately | **PASS** — "only a PM or Product Admin may publish here" |
| 20 | SessionStart delivers full context | **PASS** — 2042 chars, contains the published note and the backend-only requirement |
| 21 | Same session, second prompt | **PASS** — compact receipt, 399 chars |
| 22 | Second fresh session | **PASS** — full 2042 chars again |
| 23 | Prompt text and transcript path never leave the machine | **PASS** — full `pg_dump` grep for the prompt string and transcript path returns **0** |
| 24 | Session activity recorded | **PASS** — `preparedRevision 5`, `preparedRole backend`, `contextStale false`, labelled device-level |
| 25 | Role change reflected on the next prompt, no restart | **PASS** — `taskRole: frontend`, backend-only requirement gone |
| 26 | `changes` reports a role move at the same revision | **PASS** — `revision 5 -> 5`, `task role changed: backend -> frontend`, removals described generically with no titles or bodies |
| 27 | Revoked device blocks the next prompt | **PASS** — exit 2, **empty stdout**, recovery on stderr, no credential in the message |
| 28 | `logout` then re-pair | **PASS** — new credential, `smoke` PASS |
| 29 | `propose` | **FAIL — blocked**, route 404 (Blocker 2) |

## Bug this run found in my own client

`mediaTypeForFilename` defaulted every unmapped extension to `text/plain`, so
`upload a.png` **succeeded**, declaring a media type the author never chose. The
loopback fake never caught it because the fake accepted whatever it was sent.

Fixed: unmappable extensions now return `null` and are refused
("only .txt, .md and .json are supported"). Re-verified live, and covered by a
regression test.

## Human-Claude verification: NOT DONE

No `claude` session was started by me. Everything above is the connector's own
executables and `curl`. The rehearsal in `CLIENT-CONNECTOR.md` is what turns
this into human-Claude verification.

## Teardown

```
docker rm -f cc-aditya3-pilot-pg
rm -rf ~/cocurrent-a3-pilot-data ~/cocurrent-a3-workspace ~/cocurrent-a3-workspace-frontend
~/.config/cocurrent/pilot   # bindings + credentials for the two test devices
```

## Last updated

2026-09-07
