# FND-01-14 — demo execution path repairs (D1-follow-on, items 1–6)

From: aditya · branch `agent/aditya/w0` · original worktree
Status: **READY_FOR_REVIEW.**

**Exact SHA `5dea7151f61220bc7e60b4049926d67cbb9c0f4c`**, pushed to
`Rohilalala/cocurrent-live` `refs/heads/agent/aditya/w0`. `main` untouched at `c525557`.
D1 not repeated, no docs reformatted, scope is `apps/server/**` plus this report.

All four failures you reproduced were real and are fixed. Each has a regression that **fails on
the old behaviour** — verified by reverting each fix in turn, below.

---

## 1. Concurrent runners

`runCurrent` awaited `this.running`, then every waiter started its own `runCurrentOnce`. Three
callers around a deferred first run plus one repeat gave **calls=4, peak=2** for one attempt.

Replaced with a single-worker chain — all callers serialize on one gate — plus a **terminal-attempt
check**: an attempt that already has a stored result returns it instead of executing again. Only
the current dispatch is ever read, so obsolete intermediates never run and the newest pending
candidate is what executes.

Regression: three concurrent callers + one repeat → `peak=1`, `calls=1`, one stored row. Plus a
test that a superseded candidate is never executed.

## 2. Substituted bytes under an old identity

The runner got `latestSelection()`, so a sequence-2 save was handed to a sequence-1 job.

Snapshots now come from the **dispatched job's own participants**, matched on
`(sessionId, sequence, manifestHash)`. Missing → `DISPATCHED_SNAPSHOT_UNAVAILABLE`; a stored hash
that disagrees → `DISPATCHED_SNAPSHOT_MISMATCH`. Execution refuses rather than proceeding. A newer
save may supersede a job; it can never re-body one.

Regression: prepare at seq 1/1, admit api seq 2, run → runner sees `[1,1]`. Plus unavailable,
mismatched, and a rapid-save race during preparation.

## 3. Wrong projector inputs

`sourcePosition` came from the latest admitted source and `currentIdentity` was the finished
attempt itself — both wrong for a result that finished late.

- The result's `sourcePosition` now comes from **its own dispatched job**.
- `currentIdentity` is the **actual current attempt**, extended to
  `{candidateDigest, attemptId, ordinal, sourcePosition}`, using the **latest** admitted source,
  and is `null` when unresolved rather than fabricated.
- `historical` is computed from **both** attempt mismatch and source mismatch, so a save alone
  makes an old result noncurrent before any replacement attempt exists.
- `readStatus` no longer exposes a stale projection as current — it moves to
  `supersededProjection` and `projection` becomes `null`.

Regression: old attempt finishes after an api-2 save and a new attempt; projector receives
`sourcePosition {api:1, ui:1}` and `currentIdentity` = the **new** attempt with ordinal 2 and
`{api:2, ui:2}`. Plus save-alone historical, stale-projection gating, and `currentIdentity: null`.

## 4. Contradictory duplicate results

`ON CONFLICT DO NOTHING` kept the stored failure while the method returned `ok:true` and emitted
the unpersisted **passing** result.

An exact replay is now idempotent and **silent**. A contradictory payload is refused with
`RESULT_ALREADY_RECORDED`. Only the persisted authoritative result is emitted.

Regression: failure stored, then a pass for the same attempt → refused, **exactly one** SSE event
and it says `failed`, stored row still `failed`. Plus exact-replay idempotency with no second event.

## 5. Result feed

The event now carries `attemptId`, `candidateDigest`, `ordinal`, `status`, the actual `checks`, the
result's own `sourcePosition`, `affectedIds` from **its own** projection, and `historical`. Nothing
is fetched from another current attempt and relabelled. No token, no unbounded log.

Regression includes **one real HTTP SSE connection** surviving snapshot + candidate + result events
and releasing its listeners on disconnect (`listenerCount === 0` after abort).

## 6. Loopback and credential

`startDemoServer` enforces literal `127.0.0.1` and **refuses** a conflicting host override; port
must be an integer 1–65535. Token creation refuses a symlink (lstat **and** `O_NOFOLLOW`), refuses
a non-regular file or one not owned by this user, and **resets** the mode to `0600` rather than
inheriting a permissive one — so rotating your prepared regular 0600 file is supported. Contents
are never returned.

---

## Integration alignment

**Context bridge.** The envelope is unwrapped, not spread — spreading it would have published
`ok`/`code`/`reasons` as bundle fields and turned a refusal into a successful-looking context.
`{ok:true, taskId, bundle}` publishes **only the bundle** under the server's own identity;
`{ok:false, code, reasons}` becomes a typed refusal carrying your code; a malformed envelope, or
one answering for another task, is refused. `canStart` is not taken from the bridge.

**Projector input**, now exactly:

```ts
{ job, attemptId, ordinal,
  sourcePosition,                                   // the RESULT's dispatched job
  result,
  currentIdentity: { candidateDigest, attemptId, ordinal, sourcePosition } | null,
  approvedGraph,   // options.approved.graph, passed through untouched
  profile,         // options.approved.profile
  snapshots,       // the exact DISPATCHED snapshots; omitted if unresolvable
  scopes }         // new optional DemoRuntimeOptions.scopes, passed through
```

`sourcePosition` is `{specRevision, sequences:{[sessionId]:number}}`. `approvedGraph`, `profile`
and `scopes` are whatever your wrapper binds — I do not synthesize them, and a field you do not
supply is **omitted rather than fabricated**.

**Runner input** is unchanged and wrappable: `{job, attemptId, snapshots, profile}`. Absent
capability stays `SETUP_REQUIRED`.

**New option:** `DemoRuntimeOptions.scopes?: unknown` and `intentRevision?: number` (when set, a
capture declaring a different intent revision is refused).

**Launcher bug fixed:** `demo-cli` compared `import.meta.url` to `` `file://${argv[1]}` ``, wrong
for any path needing percent-encoding — and this project's path has spaces, so the entrypoint never
self-invoked. Now `pathToFileURL`. I did not build a competing launcher or watcher.

---

## Evidence

| Gate | Result |
|---|---|
| `pnpm install --frozen-lockfile` / `build` / `typecheck` / `lint` / `format:check` | 0 |
| `pnpm test` (offline) | **445** — 364 contracts unchanged + 81 server |
| `pnpm test:integration` (new disposable PostgreSQL) | **127**, up from 102 |
| `git diff --check` | 0 |
| Live relaunch after the repairs | 401 without credential · status 200 `awaiting_participants` · context 501 · token `-rw-------` |

**Mutation checks** — each fix reverted in turn, all caught:

| Reverted to old behaviour | Failures |
|---|---|
| Skip the terminal-attempt check | 1 (the concurrency regression) |
| Snapshots from `latestSelection` | 3 |
| Result position from latest source | 1 |
| Accept a contradictory duplicate | 1 |

One pre-existing test of mine was updated, not deleted: the older context test used the
pre-envelope bundle shape and now uses the envelope. I also made `affectedIds` sort in both
branches so feed ordering does not depend on which projection shape was emitted.

Snapshot schema, canonical form, re-derived manifest hash, staged-blob existence/size/digest, and
now the bound intent revision all remain mandatory before admission. No placeholder success.

---

## Remaining gap

**One, and it is the demo blocker:** no peer capability is wired, so the honest state is
`runner=SETUP_REQUIRED context=CAPABILITY_MISSING projection=absent`. I need module paths for
`runDemoCandidate` (+ resolved image digest), `resolveDemoContext`, `projectDemoStatus`, and from
you the baseline `B`, approved digests and the two worktrees.

Corrupted-bytes admission gate, stated exactly: admission refuses a manifest whose staged blobs are
missing, wrong-sized, or hash to something other than their declared `sha256`, so corrupt bytes
cannot reach execution. What admission does **not** do is verify provenance — a well-formed
manifest describing files nobody authored is still accepted. Beyond that: no general auth or
session model, no apply transaction, no `Finding` mutation, no retention for the four new tables.
