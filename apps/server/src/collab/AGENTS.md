# Purpose
Durable primitives for shared work sessions ("rooms"): the room lock, the ordered event log with its page algorithm, and the request ledger. Pure server-side modules over PostgreSQL; no HTTP route exposes them yet (routes arrive in M3 with participants).

# Run / test
From the repository root, with a disposable database:
`COCURRENT_TEST_DATABASE_URL=… corepack pnpm --filter @cocurrent/server exec vitest run --project integration test/collab-primitives.integration.ts`

# Debug
Design and invariants: docs/mcp-collaboration/PLAN.md §7.1 (lock order), §7.2 (ledger), §7.5 (events and pages). Scenario A61 in ACCEPTANCE.md.

# Landmines
- Every room mutation runs inside `withRoomLock`. `appendEvent` outside it would still serialize on the row update, but only a transaction that holds the row until commit keeps sequences gap-free and commit-ordered.
- `readEventPage` is ONE statement on purpose: the head and the page must come from one snapshot, or an event committed between two statements is skipped when the cursor moves to the head.
- A full page sets `nextCursor` to the last returned event, never to the head; `headSequence` is display only.
- `runLedgered` must run under the room lock, and it takes its own transaction-scoped advisory lock on the ledger key (namespace `0x0c0d`, beside ownership's `0x0c0c`) right after it. The room lock alone is NOT enough: the key's scope is the device, so the same key can arrive in two rooms under two room locks; without the key lock both passed the lookup and the loser leaked a raw `23505` (regression tests in `collab-primitives.integration.ts`). Do not "fix" this by adding `room_id` to the primary key. A reused key in another room is `REQUEST_ID_REUSED`; the primary key remains the backstop and its violation is mapped to the same error.
- BIGINT columns come back as strings from node-postgres; parse with `Number.isSafeInteger` checks (see `toSeq`).
- Rooms in tests are labelled fixtures: who may create, configure or join a room is HD-B.

# Last updated
2026-09-18
