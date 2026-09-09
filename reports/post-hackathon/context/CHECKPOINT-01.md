# Checkpoint 01 — reproduced gaps, chosen mechanism, file list

Branch `codex/live-context-sync`, base and head `a31d8bbc865fdb57d34341c8b99eb11c62fa08b2` at the time
of this checkpoint (no commit yet). Worktree `.cocurrent-local/live-context-sync`, clean before this work.
Node 24.20.0, pnpm 10.11.0, dependencies installed in this worktree only. Isolated database:
Compose project `cc-context-sync`, PostgreSQL 17.6-alpine on `127.0.0.1:55432` (probed free first).

## Baseline gates, before any change

| Command | Exit |
|---|---|
| `pnpm build` | 0 |
| `pnpm typecheck` | 0 |
| `pnpm lint` | 0 |
| `pnpm test` | 0 |
| `pnpm test:contracts` | 0 |
| `pnpm test:integration` (isolated database) | 0 — 7 files, 157 tests |
| `python3 scripts/validate_pack.py` | 1 — `Missing top-level guide website` (pre-existing, out of scope) |
| `git diff --check` | 0 |

## What is actually connected to /pilot/v1

Traced before writing anything. The pilot has projects, memberships with a `task_role`, device pairing
and per-device credentials, published knowledge revisions, notes, shared files, `pilot_context_deliveries`
(delivery provenance) and `pilot_session_activity` (observed sessions). `buildContextBundle` is a pure
deterministic builder. `bumpRevision` advances `pilot_projects.context_revision` inside the writer's
transaction.

There is NO task, intent, claim or lease anywhere in the pilot slice. The approved primitive that would
consume one already exists but is unused by the pilot: `decideCanStart` in `@cocurrent/contracts`
(`packages/contracts/src/boundaries.ts`) takes `scopeEligibility: "granted" | "no_lease" | "conflict"`
and a `scopeConflicts` array, and nothing in `/pilot/v1` produces either. `SCOPE_CONFLICT` and
`STALE_CONTEXT` already exist as error codes in `apps/server/src/errors.ts` (both 409).

## Gap 1 — a context read has no atomic consistency point (REPRODUCED)

`loadContextSources` (`apps/server/src/pilot/project-routes.ts:253`) issues four separate `pool.query`
calls with no transaction: the project's `context_revision`, then knowledge, then notes, then shared
files. Each may run on a different pooled connection, and each sees whatever is committed at its own
instant. A note publication commits `INSERT pilot_notes` and `bumpRevision` together
(`project-routes.ts:1219`), so a publication landing between the reader's first and third query is
visible in the content while the reader still reports the older revision.

Reproduced deterministically against real PostgreSQL, not raced:
`apps/server/test/pilot-context-consistency.integration.ts` wraps the pool so the revision read parks
until the publication has COMMITTED, then releases it.

Observed on unmodified source:

    AssertionError: expected 1 to be 2
    receipt.contextRevision = 1
    published note (revision 2) present in bundle.renderedContext

The delivered bundle carried revision 2's note while the receipt, the bundle and the
`pilot_context_deliveries` provenance row all recorded revision 1. Consequences: a false provenance row,
a `context.prepared` event resolved against a revision that never contained that content, and
`contextStale` comparisons in `readSessionActivity` computed from a state that never existed.

## Gap 2 — a delayed response rolls local session state backwards (REPRODUCED)

`writeSessionState` (`packages/adapters/src/pilot-client.ts:429`) is atomic against a TORN file — temp
file plus rename — but performs no compare-and-set. Each hook process reads state at start, fetches, and
writes at the end. Two hooks for one session that overlap therefore resolve last-writer-wins, and the
last writer can be the older answer.

Reproduced end to end with the real built CLI and two real hook processes,
`packages/adapters/test/pilot-connector.test.ts` → "session state recovery". One `user-prompt-submit`
is parked at revision 3 with its payload already fixed; the project moves to revision 4; a second
`user-prompt-submit` completes at revision 4; the parked one is then released.

Observed on unmodified source:

    AssertionError: expected 3 to be 4
    session state after the delayed refresh: current.contextRevision = 3

The session's delivered revision, its `lastBundleHash` and its delta baseline all moved backwards. The
next `changes` call would then report a fabricated delta, and the connector would re-request a bundle it
already had.

## Chosen minimal mechanism

1. **One transactional snapshot for a context read.** Take a single pooled client and run the four reads
   inside `BEGIN ISOLATION LEVEL REPEATABLE READ` … `COMMIT`. PostgreSQL then serves all four from one
   transaction snapshot, which is the platform's own consistency point rather than an application-level
   revision re-check loop. No new table, no new column, no retry loop, no cache. File reads for shared
   file excerpts move outside the transaction only for the bytes; the row set is fixed by the snapshot.
2. **A monotonic delivered revision on session state.** Persist the revision a response was applied at
   and refuse, inside `writeSessionState`, to replace state whose delivered revision is newer, when the
   stored state carries the same binding identity. The guard belongs in `writeSessionState` because every
   caller routes through it; a check in each hook would leave any later caller unguarded.
3. **Declared work intent as a lease over the existing primitives.** An append-only migration adds
   intents and their scope claims; the pilot computes `scopeEligibility` and `scopeConflicts` and feeds
   the EXISTING `decideCanStart` rather than inventing a second rule. Bound to the authenticated device,
   its membership and the context revision it was declared against. Idempotent by request id; leases
   expire by time and are shown as stale rather than assumed stopped.

Transport stays bounded conditional polling and reconciliation on the existing revision/hash primitives.
No durable event system, no SSE, no new model service: nothing measured so far needs replay or retention.

## Exact file list

Slice A — consistency and state monotonicity (in progress, this checkpoint):

- `apps/server/src/pilot/project-routes.ts` — `loadContextSources` reads inside one REPEATABLE READ
  transaction.
- `packages/adapters/src/pilot-client.ts` — `PilotSessionState.deliveredRevision`; `writeSessionState`
  refuses a backwards move under a matching identity.
- `packages/adapters/src/pilot-cli.ts` — hook callers record the delivered revision.
- `apps/server/test/pilot-context-consistency.integration.ts` — NEW, the interleaving reproduction.
- `packages/adapters/test/pilot-connector.test.ts` — one-shot response hold plus the "session state
  recovery" case.
- `reports/post-hackathon/context/**` — this checkpoint, the directory guide, MEMORY/STATUS/JOURNAL.

Slice B — declared work intent and conflict warning (next):

- `apps/server/migrations/0007_pilot_work_intents.sql` — NEW, append-only; 0001–0006 untouched.
- `apps/server/src/pilot/intents.ts` — NEW, scope overlap and shared-symbol comparison, pure.
- `apps/server/src/pilot/project-routes.ts` — declare / update / pause / finish / list routes.
- `packages/contracts/src/pilot.ts` — PROPOSED wire types, explicitly unapproved.
- `packages/adapters/src/pilot-cli.ts`, `pilot-mcp-server.ts` — the declare/status commands.
- `docs/demo-platform/API-CONTRACT.md` — PROPOSED operations, marked as a review proposal.

Slice C — freshness surfacing and a supported checkpoint (after B):

- `packages/adapters/src/pilot-hooks.ts` and the checkpoint hook wiring, only after the installed
  Claude Code 2.1.263 behaviour is verified against the official hook documentation.
- `apps/web` context/freshness/active-work surfaces, only as far as the acceptance criteria need.

## Not claimed

No commit, no push, no PR yet. No native two-session delivery evidence has been collected; the
distinct-note demonstration is NOT_RUN. No contract is frozen and no proposal is human-approved. The
`validate_pack` failure above is the pre-existing baseline and is deliberately not fixed here.
