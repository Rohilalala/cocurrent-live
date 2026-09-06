# FND-01-13 — D1 correction plus the runnable local demo runtime

From: aditya · branch `agent/aditya/w0` · original worktree · foundation `460da925`
Status: **READY_FOR_REVIEW.**

**Final SHA `f6f1a2eda09b76634e87b9b99365125443a60314`.** Everything below is on that commit and
pushed to `Rohilalala/cocurrent-live`, `refs/heads/agent/aditya/w0`. `main` untouched at `c525557`.

| Commit | Contents |
|---|---|
| `c0c8882f98d87a5525e8dbdb38ea07ff00f99600` | **D1 fix** — single-snapshot current read |
| `5eb9005d85deb4c1c256ba73c74136ed2a1d67da` | D1 documentation precision |
| `8163e0adda5d484dde0fd162de197356ab601593` | D1 report FND-01-12 |
| `04162c8cc26a56b3bbbb4cfcfab2b1d94c535272` | **Demo runtime, loopback server, entrypoint, migration 0004** |
| `31868c8206c3d2de8459ff367c4d14605a9e159d` | Revert of unintended doc reformatting |
| `de1edbf460c6bb49342cb3bf6d00551afd4d4409` | Blob byte verification + real-DB transition tests |
| `f6f1a2eda09b76634e87b9b99365125443a60314` | `DEMO-API.md` for C1/C2 wiring |

D1 was finished as part of this path, not left dangling and not reported alone.

---

## The working path, run live

I started the real entrypoint against a real PostgreSQL database and drove the loopback. Not a
document, not a plan:

```
demo server listening on http://127.0.0.1:4319
credential written to …/state/token (mode 0600, do not print it)
capabilities: runner=SETUP_REQUIRED context=CAPABILITY_MISSING projection=absent

no credential            -> 401
wrong credential         -> 401
GET /demo/status         -> 200  state=awaiting_participants, PARTICIPANTS_INCOMPLETE
POST /demo/context       -> 501  CAPABILITY_MISSING ("none will be invented")
external interface bind  -> refused (loopback only)
```

Then the full sequence through the runtime with the HTTP surface reading it back:

```
1. status before any capture: awaiting_participants
   admitted session.api seq=1 manifest=4f3b45b2f3ee…
   admitted session.ui  seq=1 manifest=24b235419419…
2. prepared: true  ordinal: 1  attempt: att.249c52f0692c…
3. status after prepare: pending | candidate: 9f3a67aa18a5… | stale: false
4. run without a wired runner: ["SETUP_REQUIRED"]
5. after NEW capture, previous candidate stale: true | state: stale_pending
6. new candidate ordinal: 2  supersedes: true
7. SSE events observed: ["hello","snapshot","snapshot","candidate","snapshot","snapshot","candidate"]
```

Step 4 is the honest state, not a gap in the wiring: **no runner is stubbed anywhere.** Until C2
supplies `runDemoCandidate`, execution refuses with `SETUP_REQUIRED`.

## Exact callable API

Published in full at `coordination/reports/aditya/DEMO-API.md` — constructor, the three injected
callback signatures, every method with its refusal codes, routes, launch command and config shape.
Summary:

```ts
createDemoRuntime({ pool, projectId, epochId, baseCommit, specRevision, bindings, approved,
                    runDemoCandidate?, resolveDemoContext?, projectDemoStatus? })

runtime.nextSequence(sessionId)            // server-owned monotonic counter
runtime.ingestSnapshot({ manifest, blobsDir })
runtime.latestSelection() / sourcePosition() / buildJob()
runtime.prepareCurrent()                   // -> { attemptId, ordinal, replayed }
runtime.runCurrent()                       // one job at a time
runtime.recordResult(result)               // -> { historical }
runtime.readStatus(sessionId?) / readContext(sessionId, taskId)
runtime.events                             // snapshot | candidate | running | result

startDemoServer({ runtime, tokenFile, port })   // 127.0.0.1 + Bearer from a 0600 file
```

Launch: `COCURRENT_DEMO_CONFIG=… COCURRENT_DATABASE_URL=… node apps/server/dist/demo-cli.js`.
Peer capabilities are ESM module paths in that config and are `import()`ed, so **no peer source is
edited and no peer branch is written**.

## Migration 0004 (append-only; 0001–0003 untouched)

- `session_snapshots` — every admitted manifest keyed by `(project, session, sequence)`, with the
  manifest and its staged `blobsDir`. Source position is read from these rows; **no clock anywhere**.
- `attempt_results` — the actual runner outcome per attempt, stored for superseded attempts too.
  Priyanshu's projection is stored **beside** the raw result, never instead of it. The composite key
  from 0003 makes "a result belongs to its dispatched attempt" a database guarantee.

## D1, corrected

`readCurrentDispatch` split its answer across two queries, so a dispatch consumed between them came
back as current with its pending row gone. I reproduced it with your controlled-query method before
changing anything (2 queries, `current: true`, `pending` absent), then made it one joined statement
carrying both conditions. `PreparedDispatch` now surfaces `pending` from that same row.
Historical reads keep working with accurate currentness. Four mutants caught, including one that
restores the split read. Full detail in FND-01-12.

## Evidence

| Gate | Result |
|---|---|
| `pnpm build` / `typecheck` / `lint` / `format:check` | 0 |
| `pnpm test` (offline) | **445** — 364 contracts unchanged + 81 server |
| `pnpm test:integration` (real PostgreSQL) | **102**, up from 82 |
| Live server + endpoints | above |
| `git diff --check` | 0 |

Real-DB demo coverage: both participants required before a candidate exists; non-monotonic
sequence, foreign session/epoch/baseline/project all refused; server-owned `nextSequence`;
`SETUP_REQUIRED` with no runner; **fail → new snapshot → pass** with the failure retained
historically; **a deliberately delayed result for a superseded attempt stored historically and
never current**; result/candidate mismatch refused; unchanged source replays; context refuses
`CAPABILITY_MISSING` and routes to the real helper when injected. The runner is faked *in tests
only* and never in the demonstration.

Snapshot admission also verifies bytes: every upsert must have its blob staged at
`blobsDir/<sha256>`, at the declared size, hashing to that name. Streamed, so a large blob is not
held in memory.

## Two corrections of my own this round

1. My `prettier --write` glob included `docs/**/*.md` and reformatted 24 documents I do not own.
   Reverted in `31868c8`; the changed set is now only my four files plus tests and my own reports.
2. A test asserted that re-capturing identical content at a higher sequence would be refused as an
   already-admitted manifest. Wrong: `sequence` is inside the manifest pre-image, so the same files
   at a new sequence hash differently. The unique index on `(project, session, manifest_hash)`
   therefore cannot fire through `ingestSnapshot` at all — the monotonic check shadows it. The test
   now asserts the real behaviour and says why, rather than asserting something unreachable.

## Remaining blockers

**Blocking the demo, owned by others:**
1. **C2 runner** — `runDemoCandidate` module path + export, and the resolved per-platform image
   digest. Until then execution is `SETUP_REQUIRED`.
2. **C2 companion** — must call `runtime.nextSequence()` then `runtime.ingestSnapshot()` with bytes
   already staged.
3. **Aayush** — `resolveDemoContext` module path + export; context is `501` until then.
4. **Priyanshu** — `projectDemoStatus` module path + export; without it the raw result is still
   stored and served, with `projection: null`.
5. **C1** — baseline `B`, the approved digests for the config block, and the two worktrees.

**Not blocking the demo, still absent:** general authentication and session model (the file
credential is a trusted-bootstrap shortcut, not auth); provenance beyond the trusted bootstrap;
the apply transaction; evidence ingestion into `Finding`s; retention for the four new tables. No
legacy route was enabled, no public schema or enum changed, no dependency added, no worker
framework introduced.
